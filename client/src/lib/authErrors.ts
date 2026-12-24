export const RESEND_COOLDOWN_SEC = 60;

export function canRequestOtp(inFlight: boolean, cooldownSec: number): boolean {
  return !inFlight && cooldownSec <= 0;
}

export function nextOtpCooldown(
  result: { error: string | null; retryAfterSec?: number },
  fallbackOnSuccess = RESEND_COOLDOWN_SEC,
): number | null {
  if (result.error) {
    return typeof result.retryAfterSec === "number" && result.retryAfterSec > 0
      ? result.retryAfterSec
      : null;
  }
  return fallbackOnSuccess;
}

export function tickCooldown(current: number): number {
  return current <= 1 ? 0 : current - 1;
}

export function parseRetryAfterSeconds(rawMessage: string): number | undefined {
  const match = rawMessage.match(/after\s+(\d{1,4})\s+second/i);
  if (!match) return undefined;
  const seconds = Number(match[1]);
  if (!Number.isFinite(seconds) || seconds < 1) return undefined;
  return Math.min(600, Math.ceil(seconds));
}

export function friendlyAuthError(
  rawMessage: string,
  status?: number,
  code?: string,
): { message: string; retryAfterSec?: number } {
  const msg = rawMessage.toLowerCase();
  const errCode = (code ?? "").toLowerCase();
  const retryAfterSec = parseRetryAfterSeconds(rawMessage);

  if (errCode === "email_address_not_authorized" || msg.includes("not authorized")) {
    return {
      message:
        "This email address isn't allowed to receive sign-in codes with the current email provider. If you run this project, configure custom SMTP or add the address in Supabase.",
    };
  }
  if (errCode === "over_email_send_rate_limit" || msg.includes("email rate limit")) {
    return {
      message: retryAfterSec
        ? `Email sending limit reached. Please wait ${retryAfterSec}s before requesting another code.`
        : "Email sending limit reached. Wait a few minutes before requesting another code (Supabase's default mailer limits hourly emails).",
      retryAfterSec: retryAfterSec ?? 60,
    };
  }
  if (
    errCode === "over_request_rate_limit" ||
    status === 429 ||
    msg.includes("rate limit") ||
    msg.includes("too many") ||
    msg.includes("security purposes")
  ) {
    return {
      message: retryAfterSec
        ? `Too many attempts. Please wait ${retryAfterSec}s before trying again.`
        : "Too many attempts. Please wait a minute before trying again.",
      retryAfterSec: retryAfterSec ?? 60,
    };
  }
  if (errCode === "otp_expired" || msg.includes("expired")) {
    return {
      message: "That verification code has expired. Request a new 6-digit code and try again.",
    };
  }
  if (
    errCode === "invalid_credentials" ||
    (msg.includes("invalid") && (msg.includes("otp") || msg.includes("token") || msg.includes("code")))
  ) {
    return {
      message: "That verification code is incorrect. Check the 6 digits and try again.",
    };
  }
  if (errCode === "otp_disabled" || errCode === "signup_disabled") {
    return {
      message: "Email code sign-in is currently disabled in Supabase settings.",
    };
  }
  if (msg.includes("invalid email") || msg.includes("unable to validate email")) {
    return { message: "Enter a valid email address." };
  }
  if (errCode === "provider_disabled" || msg.includes("provider is not enabled")) {
    return {
      message: "This sign-in method isn't enabled in Supabase yet. Contact the project administrator.",
    };
  }
  if (msg.includes("network") || msg.includes("fetch")) {
    return {
      message: "Couldn't reach the authentication service. Check your connection and try again.",
    };
  }
  return { message: "Something went wrong while signing you in. Please try again." };
}
