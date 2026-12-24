import { safeRedirectPath } from "./redirect";

const PENDING_PROJECT_KEY = "ocd_pending_deploy_project_id";
const POST_LOGIN_REDIRECT_KEY = "ocd_post_login_redirect";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Only a project UUID is stored in sessionStorage — never secret environment
// variable values, hosting tokens, or OTP codes.
export function savePendingDeployProject(projectId: string): void {
  if (!UUID.test(projectId)) return;
  try {
    window.sessionStorage.setItem(PENDING_PROJECT_KEY, projectId);
  } catch {
    // Ignore storage failures in restricted browsing modes.
  }
}

export function getPendingDeployProject(): string | null {
  try {
    const value = window.sessionStorage.getItem(PENDING_PROJECT_KEY);
    return value && UUID.test(value) ? value : null;
  } catch {
    return null;
  }
}

export function clearPendingDeployProject(): void {
  try {
    window.sessionStorage.removeItem(PENDING_PROJECT_KEY);
  } catch {
    // Ignore storage failures.
  }
}

export function savePostLoginRedirect(path: string): void {
  try {
    window.sessionStorage.setItem(POST_LOGIN_REDIRECT_KEY, safeRedirectPath(path, "/dashboard"));
  } catch {
    // Ignore storage failures.
  }
}

export function consumePostLoginRedirect(fallback = "/dashboard"): string {
  try {
    const raw = window.sessionStorage.getItem(POST_LOGIN_REDIRECT_KEY);
    window.sessionStorage.removeItem(POST_LOGIN_REDIRECT_KEY);
    return safeRedirectPath(raw, fallback);
  } catch {
    return fallback;
  }
}
