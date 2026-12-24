const PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[REDACTED_PRIVATE_KEY]"],
  [/\b(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|vcp_[A-Za-z0-9]{12,}|vercel_[A-Za-z0-9_-]{12,}|rnd_[A-Za-z0-9]{12,}|sbp_[A-Za-z0-9]{12,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]+)\b/g, "[REDACTED]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]"],
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@'"]+:)[^\s@'"]+@/gi, "$1[REDACTED]@"],
  [/([?&](?:token|access_token|refresh_token|api_?key|key|secret|password|auth)=)[^&\s"'<>]+/gi, "$1[REDACTED]"],
  [/((?:api[_-]?key|secret|token|password|passwd|pwd|private[_-]?key|auth)[A-Za-z0-9_-]*["']?\s*[:=]\s*)(["'])(?!\s*\2)[^"'\n]+\2/gi, "$1$2[REDACTED]$2"],
  [/^(\s*[A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASS|CREDENTIALS)[A-Z0-9_]*\s*=\s*)\S+/gm, "$1[REDACTED]"],
];

export function redactSecrets(text: string): string {
  return PATTERNS.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), text);
}
