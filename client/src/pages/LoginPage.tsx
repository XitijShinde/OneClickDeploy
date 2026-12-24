import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, Navigate, useNavigate, useSearchParams } from "react-router-dom";
import { OtpInput } from "../components/OtpInput";
import { Button, Card, Chip, Icon, Spinner } from "../components/ui";
import { useAuth } from "../lib/auth";
import { canRequestOtp, nextOtpCooldown, tickCooldown } from "../lib/authErrors";
import { getPendingDeployProject } from "../lib/pendingDeploy";
import { safeRedirectPath } from "../lib/redirect";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function GoogleMark() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" className="shrink-0">
      <path
        fill="#4285F4"
        d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z"
      />
      <path
        fill="#34A853"
        d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96H1.29v3.09C3.26 21.3 7.31 24 12 24z"
      />
      <path
        fill="#FBBC05"
        d="M5.27 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.98-3.09z"
      />
      <path
        fill="#EA4335"
        d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.98 3.09c.95-2.85 3.6-4.96 6.73-4.96z"
      />
    </svg>
  );
}

export function LoginPage() {
  const { user, loading, configured, signInWithGoogle, sendEmailOtp, verifyEmailOtp } = useAuth();
  const [params] = useSearchParams();
  const navigate = useNavigate();

  const rawNext = params.get("next");
  const hasPendingDeploy = Boolean(getPendingDeployProject());
  const nextPath = safeRedirectPath(rawNext, hasPendingDeploy ? "/" : "/dashboard");

  const [step, setStep] = useState<"email" | "otp">("email");
  const [email, setEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [googleBusy, setGoogleBusy] = useState(false);
  const [emailBusy, setEmailBusy] = useState(false);
  const [verifyBusy, setVerifyBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(0);
  const sendInFlightRef = useRef(false);
  const verifyInFlightRef = useRef(false);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setInterval(() => {
      setCooldown((current) => tickCooldown(current));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldown]);

  if (!loading && user) {
    return <Navigate to={nextPath} replace />;
  }

  const handleGoogle = async () => {
    setError(null);
    setNotice(null);
    setGoogleBusy(true);
    const result = await signInWithGoogle(nextPath);
    if (result.error) {
      setGoogleBusy(false);
      setError(result.error);
    }
  };

  const handleSendOtp = async (event: FormEvent) => {
    event.preventDefault();
    if (!canRequestOtp(sendInFlightRef.current, cooldown)) return;
    setError(null);
    setNotice(null);

    const normalized = email.trim().toLowerCase();
    if (!EMAIL_PATTERN.test(normalized)) {
      setError("Enter a valid email address.");
      return;
    }

    sendInFlightRef.current = true;
    setEmailBusy(true);
    try {
      const result = await sendEmailOtp(normalized);
      const nextWait = nextOtpCooldown(result);
      if (result.error) {
        setError(result.error);
        if (nextWait !== null) setCooldown(nextWait);
        return;
      }

      setEmail(normalized);
      setOtp("");
      setStep("otp");
      setCooldown(nextWait ?? 0);
      setNotice(`We sent a 6-digit verification code to ${normalized}.`);
    } finally {
      sendInFlightRef.current = false;
      setEmailBusy(false);
    }
  };

  const handleResend = async () => {
    if (emailBusy || !canRequestOtp(sendInFlightRef.current, cooldown)) return;
    setError(null);
    setNotice(null);
    sendInFlightRef.current = true;
    setEmailBusy(true);
    try {
      const result = await sendEmailOtp(email);
      const nextWait = nextOtpCooldown(result);
      if (result.error) {
        setError(result.error);
        if (nextWait !== null) setCooldown(nextWait);
        return;
      }
      setOtp("");
      setCooldown(nextWait ?? 0);
      setNotice(`A new 6-digit verification code was sent to ${email}.`);
    } finally {
      sendInFlightRef.current = false;
      setEmailBusy(false);
    }
  };

  const handleVerifyOtp = async (event: FormEvent) => {
    event.preventDefault();
    if (verifyInFlightRef.current) return;
    setError(null);
    setNotice(null);

    if (otp.replace(/\D/g, "").length !== 6) {
      setError("Enter the full 6-digit verification code.");
      return;
    }

    verifyInFlightRef.current = true;
    setVerifyBusy(true);
    try {
      const result = await verifyEmailOtp(email, otp);
      if (result.error) {
        setError(result.error);
        if (result.retryAfterSec) setCooldown(result.retryAfterSec);
        return;
      }

      navigate(nextPath, { replace: true });
    } finally {
      verifyInFlightRef.current = false;
      setVerifyBusy(false);
    }
  };

  return (
    <main className="mx-auto flex w-full max-w-[460px] flex-1 flex-col justify-center px-5 py-12 sm:px-8">
      <div className="mb-6">
        <Link
          to="/"
          className="inline-flex items-center gap-2 text-sm text-muted transition-colors hover:text-text"
        >
          <span aria-hidden="true">←</span>
          Back to homepage
        </Link>
      </div>

      <Card className="p-6 sm:p-8">
        <div className="mb-6">
          <p className="font-mono text-[11px] tracking-[0.12em] text-muted uppercase">
            OneClick Deploy Account
          </p>
          <h1 className="mt-2 text-2xl font-medium tracking-tight text-text">
            {step === "email" ? "Sign in or create account" : "Enter verification code"}
          </h1>
          <p className="mt-2 text-sm text-muted">
            {step === "email"
              ? hasPendingDeploy
                ? "Sign in to continue deploying your uploaded project. No password needed."
                : "Passwordless sign-in for OneClick Deploy. New accounts are created automatically."
              : `Enter the 6-digit code sent to ${email}.`}
          </p>
        </div>

        {!configured && (
          <div role="note" className="mb-5 rounded-row border border-warn-line bg-warn-bg px-4 py-3 text-xs leading-relaxed text-warn-text">
            Supabase authentication isn&apos;t configured yet. Set{" "}
            <code className="font-mono">VITE_SUPABASE_URL</code> and{" "}
            <code className="font-mono">VITE_SUPABASE_ANON_KEY</code> in <code className="font-mono">.env</code> and restart{" "}
            <code className="font-mono">npm run dev</code>.
          </div>
        )}

        {error && (
          <div role="alert" className="mb-5 rounded-row border border-bad-line bg-bad-bg px-4 py-3 text-sm text-bad-text">
            {error}
          </div>
        )}

        {notice && (
          <div role="status" className="mb-5 rounded-row border border-line bg-surface-2 px-4 py-3 text-sm text-text">
            {notice}
          </div>
        )}

        {step === "email" ? (
          <div className="space-y-5">
            <button
              type="button"
              onClick={handleGoogle}
              disabled={googleBusy || emailBusy || !configured}
              className="flex h-12 w-full cursor-pointer items-center justify-center gap-3 rounded-full border border-line-strong bg-text px-5 text-sm font-medium text-ink transition-colors hover:border-accent disabled:cursor-not-allowed disabled:opacity-50"
            >
              {googleBusy ? <Spinner /> : <GoogleMark />}
              <span>{googleBusy ? "Redirecting to Google…" : "Continue with Google"}</span>
            </button>

            <div className="flex items-center gap-3" aria-hidden="true">
              <span className="h-px flex-1 bg-line" />
              <span className="font-mono text-[11px] tracking-[0.12em] text-dim uppercase">or email code</span>
              <span className="h-px flex-1 bg-line" />
            </div>

            <form onSubmit={handleSendOtp} noValidate className="space-y-4">
              <div>
                <label htmlFor="login-email" className="mb-1.5 block text-sm text-muted">
                  Email address
                </label>
                <input
                  id="login-email"
                  type="email"
                  autoComplete="email"
                  placeholder="you@example.com"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  disabled={emailBusy || googleBusy}
                  required
                  className="h-12 w-full rounded-row border border-line bg-surface-2 px-4 text-sm text-text placeholder:text-dim focus:border-accent disabled:opacity-50"
                />
              </div>

              <Button
                type="submit"
                look="primary"
                size="lg"
                disabled={emailBusy || googleBusy || cooldown > 0 || !configured}
                className="w-full"
              >
                {emailBusy ? (
                  <>
                    <Spinner />
                    <span>Sending code…</span>
                  </>
                ) : cooldown > 0 ? (
                  <span>Wait {cooldown}s to send again</span>
                ) : (
                  <>
                    <span>Send 6-digit code</span>
                    <Icon name="arrow" size={16} />
                  </>
                )}
              </Button>
            </form>
          </div>
        ) : (
          <form onSubmit={handleVerifyOtp} className="space-y-5">
            <div>
              <label className="mb-2 block text-sm text-muted">6-digit code</label>
              <OtpInput
                value={otp}
                onChange={setOtp}
                disabled={verifyBusy}
                invalid={Boolean(error)}
              />
            </div>

            <Button
              type="submit"
              look="primary"
              size="lg"
              disabled={verifyBusy || otp.replace(/\D/g, "").length !== 6}
              className="w-full"
            >
              {verifyBusy ? (
                <>
                  <Spinner />
                  <span>Verifying…</span>
                </>
              ) : (
                <span>Verify &amp; continue</span>
              )}
            </Button>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-sm">
              <button
                type="button"
                onClick={() => {
                  setStep("email");
                  setOtp("");
                  setError(null);
                  setNotice(null);
                }}
                className="cursor-pointer text-muted transition-colors hover:text-text"
              >
                Use a different email
              </button>

              <button
                type="button"
                onClick={handleResend}
                disabled={cooldown > 0 || emailBusy}
                className="cursor-pointer font-medium text-accent transition-colors disabled:cursor-not-allowed disabled:text-dim"
              >
                {cooldown > 0 ? `Resend in ${cooldown}s` : emailBusy ? "Sending…" : "Resend code"}
              </button>
            </div>
          </form>
        )}

        <div className="mt-6 flex items-center justify-between border-t border-line pt-4 text-xs text-dim">
          <span>No passwords stored</span>
          <Chip tone="neutral">Separate from Vercel OAuth</Chip>
        </div>
      </Card>
    </main>
  );
}
