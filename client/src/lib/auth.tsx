import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { Session, User } from "@supabase/supabase-js";
import { clearPendingReauth, savePendingReauth } from "./accountDeletion";
import { friendlyAuthError } from "./authErrors";
import { clearPendingDeployProject, savePostLoginRedirect } from "./pendingDeploy";
import { safeRedirectPath } from "./redirect";
import { isSupabaseConfigured, supabase } from "./supabase";

export type AppUser = {
  id: string;
  email: string | null;
  name: string;
  avatarUrl: string | null;
  providers: string[];
};

type AuthResult = { error: string | null; retryAfterSec?: number };

export type ReauthStatusResult = {
  recentReauth: boolean;
  method: string | null;
  authenticatedAt: string | null;
  expiresInSec: number;
  reason?: string;
};

export type DeleteAccountResult = {
  ok: boolean;
  alreadyDeleted?: boolean;
  cleanupPending?: boolean;
  cleanupWarning?: string;
  error?: string;
  code?: string;
  outcomeUnknown?: boolean;
};

type AuthContextValue = {
  user: AppUser | null;
  session: Session | null;
  loading: boolean;
  configured: boolean;
  signInWithGoogle: (nextPath?: string) => Promise<AuthResult>;
  reauthenticateWithGoogle: (expectedUserId: string) => Promise<AuthResult>;
  sendEmailOtp: (email: string) => Promise<AuthResult>;
  sendReauthEmailOtp: (email: string) => Promise<AuthResult>;
  verifyEmailOtp: (email: string, token: string) => Promise<AuthResult>;
  verifyReauthEmailOtp: (email: string, token: string, expectedUserId: string) => Promise<AuthResult>;
  checkReauthStatus: () => Promise<ReauthStatusResult>;
  deleteAccount: (confirm: string) => Promise<DeleteAccountResult>;
  signOut: () => Promise<void>;
  localSignOut: () => Promise<void>;
  getAccessToken: () => Promise<string | null>;
};

const AuthContext = createContext<AuthContextValue | null>(null);

const NOT_CONFIGURED_MESSAGE =
  "Authentication isn't configured yet. Add VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY to your .env file and restart npm run dev.";

function toAppUser(user: User): AppUser {
  const meta = (user.user_metadata ?? {}) as Record<string, unknown>;
  const name =
    (typeof meta.full_name === "string" && meta.full_name.trim()) ||
    (typeof meta.name === "string" && meta.name.trim()) ||
    (user.email ? user.email.split("@")[0] : "Developer");
  const avatarUrl =
    (typeof meta.avatar_url === "string" && meta.avatar_url.trim()) ||
    (typeof meta.picture === "string" && meta.picture.trim()) ||
    null;
  const providers = Array.isArray(user.app_metadata?.providers)
    ? user.app_metadata.providers.filter((item): item is string => typeof item === "string")
    : typeof user.app_metadata?.provider === "string"
      ? [user.app_metadata.provider]
      : [];

  return { id: user.id, email: user.email ?? null, name, avatarUrl, providers };
}

export function userInitials(user: Pick<AppUser, "name" | "email">): string {
  const source = (user.name || user.email || "U").trim();
  const parts = source.split(/[\s@._-]+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return source.slice(0, 2).toUpperCase();
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState<boolean>(isSupabaseConfigured);

  useEffect(() => {
    if (!supabase) {
      setLoading(false);
      return;
    }

    let active = true;
    supabase.auth
      .getSession()
      .then(({ data }) => {
        if (!active) return;
        setSession(data.session ?? null);
        setLoading(false);
      })
      .catch(() => {
        if (!active) return;
        setSession(null);
        setLoading(false);
      });

    const { data: listener } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      if (!active) return;
      setSession(nextSession);
      setLoading(false);
    });

    return () => {
      active = false;
      listener.subscription.unsubscribe();
    };
  }, []);

  const user = useMemo(() => (session?.user ? toAppUser(session.user) : null), [session]);

  const signInWithGoogle = useCallback(async (nextPath = "/dashboard"): Promise<AuthResult> => {
    if (!supabase) return { error: NOT_CONFIGURED_MESSAGE };
    const safeNext = safeRedirectPath(nextPath, "/dashboard");
    savePostLoginRedirect(safeNext);

    const callbackUrl = new URL("/auth/callback", window.location.origin);
    callbackUrl.searchParams.set("next", safeNext);

    const { error } = await supabase.auth.signInWithOAuth({
      provider: "google",
      options: {
        redirectTo: callbackUrl.toString(),
        queryParams: { prompt: "select_account" },
      },
    });
    return {
      error: error ? friendlyAuthError(error.message, error.status, error.code).message : null,
    };
  }, []);

  const sendEmailOtp = useCallback(async (email: string): Promise<AuthResult> => {
    if (!supabase) return { error: NOT_CONFIGURED_MESSAGE };
    const normalized = email.trim().toLowerCase();
    const { error } = await supabase.auth.signInWithOtp({
      email: normalized,
      options: { shouldCreateUser: true },
    });
    if (!error) return { error: null };
    const mapped = friendlyAuthError(error.message, error.status, error.code);
    return { error: mapped.message, retryAfterSec: mapped.retryAfterSec };
  }, []);

  const verifyEmailOtp = useCallback(async (email: string, token: string): Promise<AuthResult> => {
    if (!supabase) return { error: NOT_CONFIGURED_MESSAGE };
    const normalized = email.trim().toLowerCase();
    const code = token.replace(/\D/g, "").slice(0, 6);
    if (code.length !== 6) return { error: "Enter the full 6-digit verification code." };

    const { data, error } = await supabase.auth.verifyOtp({
      email: normalized,
      token: code,
      type: "email",
    });
    if (error) {
      const mapped = friendlyAuthError(error.message, error.status, error.code);
      return { error: mapped.message, retryAfterSec: mapped.retryAfterSec };
    }
    if (data.session) setSession(data.session);
    return { error: null };
  }, []);

  const signOut = useCallback(async (): Promise<void> => {
    clearPendingDeployProject();
    clearPendingReauth();
    await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" }).catch(() => {});
    if (supabase) {
      await supabase.auth.signOut().catch(() => {});
    }
    setSession(null);
  }, []);

  const localSignOut = useCallback(async (): Promise<void> => {
    clearPendingDeployProject();
    clearPendingReauth();
    if (supabase) {
      await supabase.auth.signOut({ scope: "local" }).catch(() => {});
    }
    setSession(null);
  }, []);

  const getAccessToken = useCallback(async (): Promise<string | null> => {
    if (!supabase) return null;
    const { data } = await supabase.auth.getSession();
    return data.session?.access_token ?? null;
  }, []);

  const reauthenticateWithGoogle = useCallback(async (expectedUserId: string): Promise<AuthResult> => {
    if (!supabase) return { error: NOT_CONFIGURED_MESSAGE };
    savePendingReauth(expectedUserId);
    const safeNext = "/profile?reauth=delete";
    savePostLoginRedirect(safeNext);

    const callbackUrl = new URL("/auth/callback", window.location.origin);
    callbackUrl.searchParams.set("next", safeNext);

    const { error } = await supabase.auth.signInWithOAuth({
      provider: "google",
      options: {
        redirectTo: callbackUrl.toString(),
        queryParams: { prompt: "select_account" },
      },
    });
    if (error) {
      clearPendingReauth();
      return { error: friendlyAuthError(error.message, error.status, error.code).message };
    }
    return { error: null };
  }, []);

  const sendReauthEmailOtp = useCallback(async (email: string): Promise<AuthResult> => {
    if (!supabase) return { error: NOT_CONFIGURED_MESSAGE };
    const normalized = email.trim().toLowerCase();
    // Prevent accidental account creation during reauthentication.
    const { error } = await supabase.auth.signInWithOtp({
      email: normalized,
      options: { shouldCreateUser: false },
    });
    if (!error) return { error: null };
    const mapped = friendlyAuthError(error.message, error.status, error.code);
    return { error: mapped.message, retryAfterSec: mapped.retryAfterSec };
  }, []);

  const verifyReauthEmailOtp = useCallback(
    async (email: string, token: string, expectedUserId: string): Promise<AuthResult> => {
      if (!supabase) return { error: NOT_CONFIGURED_MESSAGE };
      const normalized = email.trim().toLowerCase();
      const code = token.replace(/\D/g, "").slice(0, 6);
      if (code.length !== 6) return { error: "Enter the full 6-digit verification code." };

      const { data, error } = await supabase.auth.verifyOtp({
        email: normalized,
        token: code,
        type: "email",
      });
      if (error) {
        const mapped = friendlyAuthError(error.message, error.status, error.code);
        return { error: mapped.message, retryAfterSec: mapped.retryAfterSec };
      }
      if (!data.user || data.user.id !== expectedUserId) {
        return {
          error:
            "The verified email code did not match your signed-in account. Deletion was aborted.",
        };
      }
      if (data.session) setSession(data.session);
      return { error: null };
    },
    [],
  );

  const checkReauthStatus = useCallback(async (): Promise<ReauthStatusResult> => {
    const token = await getAccessToken();
    if (!token) {
      return { recentReauth: false, method: null, authenticatedAt: null, expiresInSec: 0, reason: "missing_token" };
    }
    const response = await fetch("/api/auth/reauth-status", {
      headers: { Authorization: `Bearer ${token}` },
      credentials: "same-origin",
    });
    if (!response.ok) {
      return { recentReauth: false, method: null, authenticatedAt: null, expiresInSec: 0, reason: "unavailable" };
    }
    return (await response.json()) as ReauthStatusResult;
  }, [getAccessToken]);

  const deleteAccount = useCallback(
    async (confirm: string): Promise<DeleteAccountResult> => {
      const token = await getAccessToken();
      if (!token) return { ok: false, error: "Please sign in again to continue.", code: "unauthenticated" };
      const response = await fetch("/api/auth/account", {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        credentials: "same-origin",
        body: JSON.stringify({ confirm }),
      });
      const body = (await response.json().catch(() => ({}))) as Partial<DeleteAccountResult>;
      if (!response.ok) {
        return {
          ok: false,
          error: body.error ?? "Could not delete your account. Please try again.",
          code: body.code,
          outcomeUnknown: body.outcomeUnknown,
        };
      }
      return {
        ok: true,
        alreadyDeleted: body.alreadyDeleted,
        cleanupPending: body.cleanupPending,
        cleanupWarning: body.cleanupWarning,
      };
    },
    [getAccessToken],
  );

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      session,
      loading,
      configured: isSupabaseConfigured,
      signInWithGoogle,
      reauthenticateWithGoogle,
      sendEmailOtp,
      sendReauthEmailOtp,
      verifyEmailOtp,
      verifyReauthEmailOtp,
      checkReauthStatus,
      deleteAccount,
      signOut,
      localSignOut,
      getAccessToken,
    }),
    [
      user,
      session,
      loading,
      signInWithGoogle,
      reauthenticateWithGoogle,
      sendEmailOtp,
      sendReauthEmailOtp,
      verifyEmailOtp,
      verifyReauthEmailOtp,
      checkReauthStatus,
      deleteAccount,
      signOut,
      localSignOut,
      getAccessToken,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside <AuthProvider>.");
  return ctx;
}
