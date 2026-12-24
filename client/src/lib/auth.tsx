import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { Session, User } from "@supabase/supabase-js";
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

type AuthContextValue = {
  user: AppUser | null;
  session: Session | null;
  loading: boolean;
  configured: boolean;
  signInWithGoogle: (nextPath?: string) => Promise<AuthResult>;
  sendEmailOtp: (email: string) => Promise<AuthResult>;
  verifyEmailOtp: (email: string, token: string) => Promise<AuthResult>;
  signOut: () => Promise<void>;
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
    await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" }).catch(() => {});
    if (supabase) {
      await supabase.auth.signOut().catch(() => {});
    }
    setSession(null);
  }, []);

  const getAccessToken = useCallback(async (): Promise<string | null> => {
    if (!supabase) return null;
    const { data } = await supabase.auth.getSession();
    return data.session?.access_token ?? null;
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      session,
      loading,
      configured: isSupabaseConfigured,
      signInWithGoogle,
      sendEmailOtp,
      verifyEmailOtp,
      signOut,
      getAccessToken,
    }),
    [user, session, loading, signInWithGoogle, sendEmailOtp, verifyEmailOtp, signOut, getAccessToken],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside <AuthProvider>.");
  return ctx;
}
