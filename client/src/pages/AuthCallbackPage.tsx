import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { Card, Spinner } from "../components/ui";
import { consumePostLoginRedirect, getPendingDeployProject } from "../lib/pendingDeploy";
import { safeRedirectPath } from "../lib/redirect";
import { supabase } from "../lib/supabase";

export function AuthCallbackPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;

    const finish = async () => {
      const oauthError = params.get("error_description") || params.get("error");
      if (oauthError) {
        if (active) setError("Sign-in was cancelled or could not be completed. Please try again.");
        return;
      }

      if (!supabase) {
        if (active) setError("Supabase authentication is not configured on the client.");
        return;
      }

      try {
        const code = params.get("code");
        if (code) {
          const { error: exchangeError } = await supabase.auth.exchangeCodeForSession(code);
          if (exchangeError) {
            // In case React StrictMode ran the exchange already, check for an active session.
            const { data } = await supabase.auth.getSession();
            if (!data.session) {
              if (active) setError("Your sign-in link expired or is invalid. Please try again.");
              return;
            }
          }
        } else {
          await supabase.auth.getSession();
        }

        const pendingDeploy = getPendingDeployProject();
        const storedNext = consumePostLoginRedirect(pendingDeploy ? "/" : "/dashboard");
        const queryNext = params.get("next");
        const destination = pendingDeploy
          ? "/"
          : queryNext
            ? safeRedirectPath(queryNext, "/dashboard")
            : storedNext;

        if (active) navigate(destination, { replace: true });
      } catch {
        if (active) setError("Could not finish signing you in. Please try again.");
      }
    };

    void finish();
    return () => {
      active = false;
    };
  }, [navigate, params]);

  return (
    <main className="mx-auto flex w-full max-w-[460px] flex-1 flex-col justify-center px-5 py-12">
      <Card className="p-8 text-center">
        {error ? (
          <div className="space-y-4">
            <h1 className="text-xl font-medium text-text">Sign-in incomplete</h1>
            <p className="text-sm text-bad-text">{error}</p>
            <Link
              to="/login"
              className="inline-flex h-10 items-center justify-center rounded-full border border-line-strong px-5 text-sm font-medium text-text transition-colors hover:border-accent"
            >
              Back to login
            </Link>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-3">
            <Spinner />
            <h1 className="text-lg font-medium text-text">Completing sign-in…</h1>
            <p className="text-sm text-muted">Just a moment while we set up your session.</p>
          </div>
        )}
      </Card>
    </main>
  );
}
