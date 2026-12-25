import express, { Router } from "express";
import { deletionCoordinator, type UserDeletionCoordinator } from "../auth/deletionLock.js";
import { createRequireAuth, type AuthMiddlewareOptions } from "../auth/middleware.js";
import {
  createSupabaseHostingAccountsRepository,
  type HostingAccountsRepository,
  type HostingProvider,
} from "../db/hostingAccounts.js";
import { readIntegrationConfigFromEnv, type IntegrationConfig } from "../deploy/integration.js";
import type { TokenStore } from "../deploy/tokenStore.js";

const VERCEL_CONFIG_DELETE_BASE = "https://api.vercel.com/v1/integrations/configuration";
const PROVIDERS = new Set<HostingProvider>(["vercel", "render"]);

export type HostingRouterOptions = {
  hostingRepo?: HostingAccountsRepository;
  tokenStore?: TokenStore;
  auth?: AuthMiddlewareOptions;
  getIntegrationConfig?: () => IntegrationConfig;
  fetchImpl?: typeof fetch;
  coordinator?: UserDeletionCoordinator;
};

export function createHostingRouter(options: HostingRouterOptions = {}): Router {
  const hostingRepo = options.hostingRepo ?? createSupabaseHostingAccountsRepository();
  const requireAuth = createRequireAuth(options.auth);
  const getConfig = options.getIntegrationConfig ?? readIntegrationConfigFromEnv;
  const fetchImpl = options.fetchImpl ?? fetch;
  const coordinator = options.coordinator ?? deletionCoordinator;
  const router = Router();

  router.use("/hosting", requireAuth, express.json({ limit: "16kb" }));

  // Lists safe metadata for the authenticated user's connected hosting accounts.
  // Never returns encrypted ciphertexts or plaintext tokens.
  router.get("/hosting/accounts", async (req, res) => {
    const config = getConfig();
    const vercelOAuthConfigured = Boolean(
      config.clientId && config.clientSecret && config.slug && config.cookieSecret,
    );
    const renderConfigured = Boolean(process.env.RENDER_API_KEY?.trim() && process.env.RENDER_OWNER_ID?.trim());

    if (!hostingRepo.isConfigured()) {
      res.status(503).json({
        error: "Connected accounts storage is not configured on the server yet.",
      });
      return;
    }

    try {
      const accounts = await hostingRepo.listSafeAccounts(req.authUser!.id);
      res.json({
        accounts,
        providers: [
          {
            provider: "vercel" as const,
            oauthSupported: true,
            configured: vercelOAuthConfigured,
          },
          {
            provider: "render" as const,
            oauthSupported: false,
            configured: renderConfigured,
            note: "Backend deployments use the platform Render configuration today. Per-user Render OAuth is planned for a future phase.",
          },
        ],
      });
    } catch {
      res.status(500).json({ error: "Could not load your connected accounts." });
    }
  });

  // Retrieves connection status and safe metadata for one provider.
  router.get("/hosting/accounts/:provider", async (req, res) => {
    const provider = String(req.params.provider).toLowerCase() as HostingProvider;
    if (!PROVIDERS.has(provider)) {
      res.status(400).json({ error: "Unsupported hosting provider." });
      return;
    }

    if (!hostingRepo.isConfigured()) {
      res.status(503).json({
        error: "Connected accounts storage is not configured on the server yet.",
      });
      return;
    }

    try {
      const account = await hostingRepo.getSafeAccount(req.authUser!.id, provider);
      if (!account) {
        res.json({
          provider,
          connected: false,
          status: "disconnected",
          account: null,
        });
        return;
      }

      res.json({
        provider,
        connected: account.status === "connected",
        status: account.status,
        account,
      });
    } catch {
      res.status(500).json({ error: "Could not retrieve account status." });
    }
  });

  // Prepares an authenticated OAuth reconnect flow bound to the current user.
  router.post("/hosting/accounts/vercel/reconnect", (req, res) => {
    const release = coordinator.tryBeginUserOperation(req.authUser!.id);
    if (!release) {
      res.status(409).json({
        error: "Account deletion is currently in progress.",
        code: "account_deletion_in_progress",
      });
      return;
    }

    const config = getConfig();
    if (!config.clientId || !config.clientSecret || !config.slug || !config.cookieSecret) {
      release();
      res.status(503).json({ error: "Vercel OAuth integration is not configured on the server." });
      return;
    }

    if (!req.session) {
      release();
      res.json({ installUrl: "/api/integrations/vercel/install" });
      return;
    }

    req.session.pendingVercelUserId = req.authUser!.id;
    req.session.pendingVercelReturnTo = "/dashboard/accounts";
    req.session.save(() => {
      release();
      res.json({ installUrl: "/api/integrations/vercel/install" });
    });
  });

  // Disconnects the authenticated user's saved Vercel connection.
  // Clearly distinguishes local disconnection from provider-side revocation via
  // Vercel's DELETE /v1/integrations/configuration/{id} endpoint.
  router.post("/hosting/accounts/vercel/disconnect", async (req, res) => {
    const revokeAtProvider = Boolean(req.body?.revokeAtProvider);
    const userId = req.authUser!.id;

    if (!hostingRepo.isConfigured()) {
      res.status(503).json({
        error: "Connected accounts storage is not configured on the server yet.",
      });
      return;
    }

    const release = coordinator.tryBeginUserOperation(userId);
    if (!release) {
      res.status(409).json({
        error: "Account deletion is currently in progress.",
        code: "account_deletion_in_progress",
      });
      return;
    }

    let providerRevoked = false;
    let providerRevokeNote: string | undefined;

    try {
      const creds = await hostingRepo.getDecryptedCredentials(userId, "vercel");
      if (revokeAtProvider) {
        if (creds?.account.installationId && creds.accessToken) {
          try {
            const url = new URL(
              `${VERCEL_CONFIG_DELETE_BASE}/${encodeURIComponent(creds.account.installationId)}`,
            );
            if (creds.account.teamId) url.searchParams.set("teamId", creds.account.teamId);
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 15_000);
            let delRes: Response;
            try {
              delRes = await fetchImpl(url.toString(), {
                method: "DELETE",
                headers: { Authorization: `Bearer ${creds.accessToken}` },
                signal: controller.signal,
              });
            } finally {
              clearTimeout(timer);
            }
            providerRevoked = delRes.ok || delRes.status === 404;
            if (!providerRevoked) {
              providerRevokeNote =
                "Disconnected locally, but Vercel did not confirm removing the integration configuration. You can also remove it in Vercel Settings -> Integrations.";
            }
          } catch {
            providerRevokeNote =
              "Disconnected locally, but Vercel could not be reached for revocation. You can also remove it in Vercel Settings -> Integrations.";
          }
        } else {
          providerRevokeNote =
            "Disconnected locally. No active Vercel installation token was available for provider-side revocation.";
        }
      }

      const updated = await hostingRepo.disconnectAccount(userId, "vercel");

      if (options.tokenStore && req.session?.vercel && req.session.vercelOwnerUserId === userId) {
        if (options.tokenStore.deleteIfOwnedBy && options.tokenStore.getOwner?.(req.session.vercel.sessionKey)) {
          await options.tokenStore.deleteIfOwnedBy(req.session.vercel.sessionKey, userId);
        } else if (options.tokenStore.getOwner?.(req.session.vercel.sessionKey) === null) {
          // Legacy unowned entry: only remove if not referenced by another user.
          const shared = req.session.vercel.installationId && hostingRepo.hasOtherUserWithInstallation
            ? await hostingRepo.hasOtherUserWithInstallation(req.session.vercel.installationId, userId).catch(() => true)
            : true;
          if (!shared) await options.tokenStore.delete(req.session.vercel.sessionKey);
        } else {
          await options.tokenStore.delete(req.session.vercel.sessionKey);
        }
      }
      if (req.session && (!req.session.vercelOwnerUserId || req.session.vercelOwnerUserId === userId)) {
        delete req.session.vercel;
        delete req.session.vercelOwnerUserId;
        delete req.session.pendingVercelUserId;
        await new Promise<void>((resolve) => req.session.save(() => resolve()));
      }

      res.json({
        ok: true,
        localDisconnected: true,
        providerRevoked,
        ...(providerRevokeNote ? { providerRevokeNote } : {}),
        account: updated,
      });
    } catch {
      res.status(500).json({ error: "Could not disconnect your Vercel account." });
    } finally {
      release();
    }
  });

  return router;
}
