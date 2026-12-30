import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { Avatar } from "../components/Navbar";
import { OtpInput } from "../components/OtpInput";
import { Button, Card, Chip, Spinner } from "../components/ui";
import {
  DELETE_CONFIRM_WORD,
  clearPendingReauth,
  getPendingReauth,
  isDeleteConfirmationValid,
  verifyReauthUserMatch,
} from "../lib/accountDeletion";
import { useAuth } from "../lib/auth";
import { canRequestOtp, nextOtpCooldown, tickCooldown } from "../lib/authErrors";

type ModalStep = "checking" | "reauth" | "otp" | "confirm";

export function ProfilePage() {
  const {
    user,
    signOut,
    localSignOut,
    reauthenticateWithGoogle,
    sendReauthEmailOtp,
    verifyReauthEmailOtp,
    checkReauthStatus,
    deleteAccount,
  } = useAuth();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();

  const [modalOpen, setModalOpen] = useState(false);
  const [step, setStep] = useState<ModalStep>("checking");
  const [reauthError, setReauthError] = useState<string | null>(null);
  const [reauthNotice, setReauthNotice] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [otp, setOtp] = useState("");
  const [confirmText, setConfirmText] = useState("");
  const [cooldown, setCooldown] = useState(0);
  const [busy, setBusy] = useState<"google" | "send_otp" | "verify_otp" | "delete" | null>(null);
  const [reauthExpiresSec, setReauthExpiresSec] = useState(0);

  const sendInFlightRef = useRef(false);
  const verifyInFlightRef = useRef(false);
  const handledReturnRef = useRef(false);

  const supportsGoogle = user?.providers.includes("google") ?? false;
  const supportsEmail = Boolean(user?.email);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setInterval(() => {
      setCooldown((current) => tickCooldown(current));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldown]);

  const closeModal = useCallback(() => {
    if (busy === "delete") return;
    setModalOpen(false);
    setStep("checking");
    setReauthError(null);
    setReauthNotice(null);
    setOtp("");
    setConfirmText("");
    setBusy(null);
  }, [busy]);

  useEffect(() => {
    if (!modalOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && busy !== "delete") closeModal();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [busy, closeModal, modalOpen]);

  const openDeleteFlow = useCallback(async () => {
    setBannerError(null);
    setReauthError(null);
    setReauthNotice(null);
    setConfirmText("");
    setOtp("");
    setModalOpen(true);
    setStep("checking");

    const status = await checkReauthStatus();
    if (status.recentReauth) {
      setReauthExpiresSec(status.expiresInSec);
      setStep("confirm");
      return;
    }
    setStep("reauth");
  }, [checkReauthStatus]);

  // Handle return from Google OAuth reauthentication (/profile?reauth=delete).
  useEffect(() => {
    if (!user || handledReturnRef.current) return;
    if (params.get("reauth") !== "delete") return;
    handledReturnRef.current = true;

    const nextParams = new URLSearchParams(params);
    nextParams.delete("reauth");
    setParams(nextParams, { replace: true });

    const pending = getPendingReauth();
    clearPendingReauth();
    const match = verifyReauthUserMatch(pending, user.id);
    if (!match.ok) {
      setBannerError(match.error);
      return;
    }

    // Verify server-side that Google actually established a fresh authentication timestamp.
    setModalOpen(true);
    setStep("checking");
    setReauthError(null);
    void checkReauthStatus().then((status) => {
      if (status.recentReauth) {
        setReauthExpiresSec(status.expiresInSec);
        setStep("confirm");
      } else {
        setReauthError(
          "Fresh verification could not be confirmed on the server. Please verify again with Email OTP or Google before deleting your account.",
        );
        setStep("reauth");
      }
    });
  }, [checkReauthStatus, params, setParams, user]);

  if (!user) return null;

  const handleLogout = async () => {
    await signOut();
    navigate("/", { replace: true });
  };

  const handleGoogleReauth = async () => {
    setReauthError(null);
    setReauthNotice(null);
    setBusy("google");
    const result = await reauthenticateWithGoogle(user.id);
    if (result.error) {
      setBusy(null);
      setReauthError(result.error);
    }
  };

  const handleSendOtp = async () => {
    if (!user.email || !canRequestOtp(sendInFlightRef.current, cooldown)) return;
    setReauthError(null);
    setReauthNotice(null);
    sendInFlightRef.current = true;
    setBusy("send_otp");
    try {
      const result = await sendReauthEmailOtp(user.email);
      const nextWait = nextOtpCooldown(result);
      if (result.error) {
        setReauthError(result.error);
        if (nextWait !== null) setCooldown(nextWait);
        return;
      }
      setOtp("");
      setStep("otp");
      setCooldown(nextWait ?? 0);
      setReauthNotice(`We sent a 6-digit verification code to ${user.email}.`);
    } finally {
      sendInFlightRef.current = false;
      setBusy(null);
    }
  };

  const handleVerifyOtp = async (event: FormEvent) => {
    event.preventDefault();
    if (!user.email || verifyInFlightRef.current) return;
    setReauthError(null);
    setReauthNotice(null);

    if (otp.replace(/\D/g, "").length !== 6) {
      setReauthError("Enter the full 6-digit verification code.");
      return;
    }

    verifyInFlightRef.current = true;
    setBusy("verify_otp");
    try {
      const result = await verifyReauthEmailOtp(user.email, otp, user.id);
      if (result.error) {
        setReauthError(result.error);
        if (result.retryAfterSec) setCooldown(result.retryAfterSec);
        return;
      }
      const status = await checkReauthStatus();
      if (!status.recentReauth) {
        setReauthError(
          "Fresh verification could not be confirmed by the server. Please request a new code and try again.",
        );
        return;
      }
      setReauthExpiresSec(status.expiresInSec);
      setReauthNotice(null);
      setOtp("");
      setStep("confirm");
    } finally {
      verifyInFlightRef.current = false;
      setBusy(null);
    }
  };

  const handleConfirmDelete = async (event: FormEvent) => {
    event.preventDefault();
    if (!isDeleteConfirmationValid(confirmText) || busy === "delete") return;
    setReauthError(null);
    setBusy("delete");

    try {
      const result = await deleteAccount(confirmText);
      if (!result.ok) {
        if (result.code === "reauth_required") {
          setReauthError(result.error ?? "Please verify your identity again.");
          setStep("reauth");
          return;
        }
        setReauthError(result.error ?? "Could not delete your account. Please try again.");
        return;
      }

      await localSignOut();
      navigate(result.cleanupPending ? "/?account_deleted=pending" : "/?account_deleted=1", {
        replace: true,
      });
    } finally {
      setBusy(null);
    }
  };

  return (
    <main className="mx-auto flex w-full max-w-[720px] flex-1 flex-col gap-6 px-5 py-10 sm:px-8">
      <div className="flex items-center justify-between gap-3">
        <Link to="/dashboard" className="text-sm text-muted transition-colors hover:text-text">
          ← Back to dashboard
        </Link>
      </div>

      {bannerError && (
        <div
          role="alert"
          className="rounded-row border border-bad-line bg-bad-bg px-4 py-3 text-sm text-bad-text"
        >
          {bannerError}
        </div>
      )}

      <Card className="p-6 sm:p-8">
        <div className="flex flex-wrap items-center gap-4 border-b border-line pb-6">
          <Avatar user={user} size="lg" />
          <div className="min-w-0 flex-1">
            <h1 className="text-2xl font-medium tracking-tight text-text">{user.name}</h1>
            {user.email && <p className="font-mono text-sm text-muted">{user.email}</p>}
          </div>
        </div>

        <dl className="mt-6 space-y-4 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-4">
            <dt className="text-muted">Sign-in methods</dt>
            <dd className="flex flex-wrap gap-2">
              {user.providers.length > 0 ? (
                user.providers.map((provider) => (
                  <Chip key={provider} tone="ok">
                    {provider}
                  </Chip>
                ))
              ) : (
                <Chip tone="neutral">Passwordless</Chip>
              )}
            </dd>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <dt className="text-muted">Account ID</dt>
            <dd className="font-mono text-xs text-muted">{user.id}</dd>
          </div>
        </dl>

        <div className="mt-8 flex justify-end border-t border-line pt-5">
          <Button onClick={handleLogout}>Logout</Button>
        </div>
      </Card>

      {/* Account Settings & Danger Zone */}
      <section aria-labelledby="account-settings-heading" className="space-y-3">
        <h2 id="account-settings-heading" className="font-mono text-[11px] tracking-[0.12em] text-muted uppercase">
          Account Settings
        </h2>
        <Card className="border-bad-line p-6 sm:p-8">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-0 flex-1 space-y-2">
              <p className="font-mono text-[11px] tracking-[0.12em] text-bad-text uppercase">
                Danger Zone
              </p>
              <h3 className="text-lg font-medium text-text">Delete account</h3>
              <p className="text-sm leading-relaxed text-muted">
                Permanently delete your OneClick Deploy account, projects metadata, deployment
                history, audit logs, and saved Vercel connection. This cannot be undone.
              </p>
              <p className="text-xs text-dim">
                Websites already deployed to Vercel and Render will remain online and are not deleted.
                Your Google account is unaffected; signing in again creates a new empty account.
              </p>
            </div>
            <Button
              type="button"
              onClick={() => void openDeleteFlow()}
              className="shrink-0 border-bad-line bg-bad-bg text-bad-text hover:border-bad"
            >
              Delete Account
            </Button>
          </div>
        </Card>
      </section>

      {modalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-account-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-ink/80 p-4 backdrop-blur-sm"
        >
          <div className="w-full max-w-md rounded-card border border-line-strong bg-surface-1 p-6 shadow-2xl">
            <h2
              id="delete-account-modal-title"
              className="text-lg font-medium tracking-tight text-text"
            >
              {step === "confirm" ? "Confirm permanent deletion" : "Verify your identity"}
            </h2>

            {reauthError && (
              <p
                role="alert"
                className="mt-4 rounded-row border border-bad-line bg-bad-bg px-3.5 py-2.5 text-xs leading-relaxed text-bad-text"
              >
                {reauthError}
              </p>
            )}

            {reauthNotice && (
              <p
                role="status"
                className="mt-4 rounded-row border border-line bg-surface-2 px-3.5 py-2.5 text-xs leading-relaxed text-text"
              >
                {reauthNotice}
              </p>
            )}

            {step === "checking" && (
              <div className="mt-6 flex items-center gap-3 text-sm text-muted">
                <Spinner />
                <span>Checking recent verification status…</span>
              </div>
            )}

            {step === "reauth" && (
              <div className="mt-4 space-y-4">
                <p className="text-sm leading-relaxed text-muted">
                  For your security, verify your identity again (within the last 5 minutes) before
                  permanently deleting your account.
                </p>
                {supportsGoogle && supportsEmail && (
                  <p className="rounded-row border border-line bg-surface-2 px-3 py-2 text-xs leading-relaxed text-dim">
                    Selecting a Google account alone does not guarantee fresh verification. If
                    Google sign-in is not accepted by the server, use the Email OTP fallback bound
                    to your account email below.
                  </p>
                )}

                <div className="space-y-3">
                  {supportsGoogle && (
                    <Button
                      type="button"
                      look="primary"
                      size="lg"
                      onClick={() => void handleGoogleReauth()}
                      disabled={busy !== null}
                      className="w-full"
                    >
                      {busy === "google" && <Spinner />}
                      <span>
                        {busy === "google" ? "Redirecting to Google…" : "Verify with Google"}
                      </span>
                    </Button>
                  )}

                  {supportsEmail && (
                    <Button
                      type="button"
                      look={supportsGoogle ? "ghost" : "primary"}
                      size="lg"
                      onClick={() => void handleSendOtp()}
                      disabled={busy !== null || cooldown > 0}
                      className="w-full"
                    >
                      {busy === "send_otp" && <Spinner />}
                      <span>
                        {busy === "send_otp"
                          ? "Sending code…"
                          : cooldown > 0
                            ? `Wait ${cooldown}s to send code`
                            : `Send verification code to ${user.email}`}
                      </span>
                    </Button>
                  )}
                </div>

                <div className="flex justify-end pt-2">
                  <Button type="button" onClick={closeModal} disabled={busy !== null}>
                    Cancel
                  </Button>
                </div>
              </div>
            )}

            {step === "otp" && (
              <form onSubmit={handleVerifyOtp} className="mt-4 space-y-4">
                <p className="text-sm text-muted">
                  Enter the 6-digit code sent to <span className="font-mono text-text">{user.email}</span>.
                </p>
                <OtpInput
                  value={otp}
                  onChange={setOtp}
                  disabled={busy !== null}
                  invalid={Boolean(reauthError)}
                />

                <div className="flex items-center justify-between text-xs">
                  <button
                    type="button"
                    onClick={() => {
                      setStep("reauth");
                      setOtp("");
                      setReauthError(null);
                      setReauthNotice(null);
                    }}
                    disabled={busy !== null}
                    className="cursor-pointer text-muted hover:text-text"
                  >
                    Choose another method
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleSendOtp()}
                    disabled={busy !== null || cooldown > 0}
                    className="cursor-pointer font-medium text-accent disabled:cursor-not-allowed disabled:text-dim"
                  >
                    {cooldown > 0 ? `Resend in ${cooldown}s` : "Resend code"}
                  </button>
                </div>

                <div className="flex justify-end gap-2.5 pt-2">
                  <Button type="button" onClick={closeModal} disabled={busy !== null}>
                    Cancel
                  </Button>
                  <Button
                    type="submit"
                    look="primary"
                    disabled={busy !== null || otp.replace(/\D/g, "").length !== 6}
                  >
                    {busy === "verify_otp" && <Spinner />}
                    <span>Verify identity</span>
                  </Button>
                </div>
              </form>
            )}

            {step === "confirm" && (
              <form onSubmit={handleConfirmDelete} className="mt-4 space-y-4">
                <div className="rounded-row border border-bad-line bg-bad-bg px-3.5 py-3 text-xs leading-relaxed text-bad-text">
                  This permanently deletes your OneClick Deploy account, projects metadata,
                  deployment history, audit records, local runtime logs, and saved Vercel
                  credentials.
                  <span className="mt-1.5 block font-medium text-text">
                    Externally hosted Vercel and Render websites will stay online and will not be
                    deleted.
                  </span>
                </div>

                {reauthExpiresSec > 0 && (
                  <p className="text-xs text-muted">
                    Identity verified. Complete deletion within ~{Math.max(1, Math.ceil(reauthExpiresSec / 60))} minute
                    {Math.ceil(reauthExpiresSec / 60) === 1 ? "" : "s"}.
                  </p>
                )}

                <div>
                  <label htmlFor="delete-account-confirm-input" className="mb-1.5 block text-xs text-muted">
                    Type{" "}
                    <code className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-text">
                      {DELETE_CONFIRM_WORD}
                    </code>{" "}
                    in uppercase to confirm
                  </label>
                  <input
                    id="delete-account-confirm-input"
                    type="text"
                    autoFocus
                    autoComplete="off"
                    placeholder={DELETE_CONFIRM_WORD}
                    value={confirmText}
                    onChange={(event) => setConfirmText(event.target.value)}
                    disabled={busy === "delete"}
                    className="h-10 w-full rounded-row border border-bad-line bg-surface-2 px-3.5 font-mono text-sm text-text placeholder:text-dim focus:border-bad"
                  />
                </div>

                <div className="flex flex-wrap justify-end gap-2.5 pt-2">
                  <Button type="button" onClick={closeModal} disabled={busy === "delete"}>
                    Cancel
                  </Button>
                  <Button
                    type="submit"
                    disabled={busy === "delete" || !isDeleteConfirmationValid(confirmText)}
                    className="border-bad-line bg-bad-bg text-bad-text hover:border-bad"
                  >
                    {busy === "delete" && <Spinner />}
                    <span>{busy === "delete" ? "Deleting account…" : "Permanently Delete Account"}</span>
                  </Button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </main>
  );
}
