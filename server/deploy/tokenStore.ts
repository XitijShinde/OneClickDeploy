import fs from "node:fs";
import path from "node:path";
import { decryptString, encryptString, parseEncryptionKey } from "./crypto.js";

export type UserTokens = {
  accessToken: string;
  installationId: string | null;
  teamId: string | null;
  expiresAt: number | null; // epoch milliseconds, or null if non-expiring
};

type StoredEncryptedTokens = {
  accessTokenEnc: string;
  installationId: string | null;
  teamId: string | null;
  expiresAt: number | null;
};

export interface TokenStore {
  set(key: string, tokens: UserTokens): void | Promise<void>;
  get(key: string): UserTokens | undefined | Promise<UserTokens | undefined>;
  delete(key: string): void | Promise<void>;
  withRefreshLock<T>(key: string, fn: () => Promise<T>): Promise<T>;
}

/**
 * In-memory token store that encrypts access tokens with AES-256-GCM
 * and serializes token refreshes per installation.
 */
export class EncryptedTokenStore implements TokenStore {
  protected readonly records = new Map<string, StoredEncryptedTokens>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly getKey: () => Buffer;

  constructor(keyOrProvider?: Buffer | (() => Buffer)) {
    if (keyOrProvider instanceof Buffer) {
      this.getKey = () => keyOrProvider;
    } else if (typeof keyOrProvider === "function") {
      this.getKey = keyOrProvider;
    } else {
      this.getKey = () => parseEncryptionKey(process.env.TOKEN_ENCRYPTION_KEY);
    }
  }

  set(key: string, tokens: UserTokens): void {
    const encKey = this.getKey();
    this.records.set(key, {
      accessTokenEnc: encryptString(tokens.accessToken, encKey),
      installationId: tokens.installationId,
      teamId: tokens.teamId,
      expiresAt: tokens.expiresAt,
    });
  }

  get(key: string): UserTokens | undefined {
    const record = this.records.get(key);
    if (!record) return undefined;
    const encKey = this.getKey();
    return {
      accessToken: decryptString(record.accessTokenEnc, encKey),
      installationId: record.installationId,
      teamId: record.teamId,
      expiresAt: record.expiresAt,
    };
  }

  delete(key: string): void {
    this.records.delete(key);
  }

  async withRefreshLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const next = prev.then(
      () => fn(),
      () => fn(),
    );
    this.locks.set(key, next);
    try {
      return await next;
    } finally {
      if (this.locks.get(key) === next) {
        this.locks.delete(key);
      }
    }
  }
}

/**
 * File-backed encrypted token store that persists AES-256-GCM ciphertexts across restarts.
 */
export class FileEncryptedTokenStore extends EncryptedTokenStore {
  private readonly filePath: string;

  constructor(filePath: string, keyOrProvider?: Buffer | (() => Buffer)) {
    super(keyOrProvider);
    this.filePath = filePath;
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!fs.existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Record<
        string,
        StoredEncryptedTokens
      >;
      if (raw && typeof raw === "object") {
        for (const [key, entry] of Object.entries(raw)) {
          if (entry?.accessTokenEnc) this.records.set(key, entry);
        }
      }
    } catch {
      // Ignore corrupt/empty file and start with empty map.
    }
  }

  private persist(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    const obj = Object.fromEntries(this.records.entries());
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }

  override set(key: string, tokens: UserTokens): void {
    super.set(key, tokens);
    this.persist();
  }

  override delete(key: string): void {
    const existed = this.records.has(key);
    super.delete(key);
    if (existed) this.persist();
  }
}
