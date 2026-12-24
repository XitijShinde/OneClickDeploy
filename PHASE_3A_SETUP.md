> [!WARNING]
> **Superseded:** This guide is kept only for historical reference. Use [PHASE_3_SETUP.md](PHASE_3_SETUP.md) as the single authoritative setup guide for all of Phase 3 (3A, 3B, 3C, 3D, 3E, migration `003`, migration `004`, and OTP UX).

# Phase 3A Setup – Persistent Vercel Account Connections & Connected Accounts

This guide documents **Phase 3A** of OneClick Deploy on branch `feature/hosting-management`. It covers persistent, encrypted per-user Vercel OAuth connections, user-isolated credential resolution, Connected Accounts management, the secret redaction audit, and the manual steps required before testing live flows.

> [!IMPORTANT]
> The SQL migration `supabase/migrations/002_phase3_hosting_accounts.sql` has **not** been executed against Supabase automatically. Review it and apply it manually in the Supabase SQL Editor before testing persistent connections live.

---

## 1. Architecture Overview

OneClick Deploy keeps two authentication concerns strictly separate:

1. **User identity (Supabase Auth):** Identifies who is using OneClick Deploy (Google OAuth or Email OTP from Phase 1). Logout clears only the local Supabase session and browser state.
2. **Hosting connection (Vercel OAuth):** Authorizes OneClick Deploy to deploy on behalf of that user's Vercel account. Phase 3A persists the connection in `public.hosting_accounts` so it survives server restarts, logout, and subsequent login.

Key design guarantees:

- **Encrypted at rest:** Access and refresh tokens are encrypted by the Express backend using AES-256-GCM (`server/deploy/crypto.ts`) with the server-only `TOKEN_ENCRYPTION_KEY` before being written to Supabase. Ciphertext format is `<iv_b64url>.<tag_b64url>.<ciphertext_b64url>`. Plaintext OAuth tokens are never stored in the database or returned to the browser.
- **No direct browser access:** Row Level Security is enabled on `public.hosting_accounts` and all privileges are revoked from `public`, `anon`, and `authenticated`. Only `service_role` (used exclusively by the Express backend via `SUPABASE_SERVICE_ROLE_KEY`) can read or write the table.
- **Explicit server-side ownership checks:** Because `service_role` bypasses RLS, every read, write, refresh, disconnect, and credential lookup filters by the verified Supabase `req.authUser.id` on the server.
- **Strict user isolation on deployment:** `resolveVercelAuthForUser()` resolves Vercel credentials exclusively from the authenticated user's saved `hosting_accounts` row (or their own session-scoped fallback bound to `req.session.vercelOwnerUserId`). A shared server token (`VERCEL_TOKEN`) is never used to bypass user isolation.
- **Safe metadata projection:** `server/db/hostingAccounts.ts` uses an explicit `SAFE_COLUMNS` select list so `encrypted_access_token` and `encrypted_refresh_token` are never mapped onto `SafeHostingAccount` or returned from API endpoints.
- **Future provider support:** The `provider` check constraint allows `'vercel'` and `'render'` (with comments noting future providers), without implementing Render OAuth now. Backend deployments continue to use the existing Render integration unchanged.

---

## 2. Database Migration

File: `supabase/migrations/002_phase3_hosting_accounts.sql` (non-destructive; uses `create table if not exists` and `create index if not exists`, with no drops of existing tables or data).

### Schema summary (`public.hosting_accounts`)

| Column | Type / Constraint | Purpose |
| --- | --- | --- |
| `id` | `uuid primary key` | Row identifier (`gen_random_uuid()`) |
| `user_id` | `uuid not null references auth.users(id) on delete cascade` | Owning Supabase Auth user |
| `provider` | `text not null check (provider in ('vercel', 'render'))` | Hosting provider |
| `provider_account_id` | `text` (max 200) | Provider user or team ID |
| `account_name` | `text not null` (1–200 trimmed chars) | Display label shown in UI |
| `installation_id` | `text` (max 200) | Vercel integration installation/configuration ID |
| `team_id` | `text` (max 200) | Vercel team ID, if team-scoped |
| `is_team` | `boolean not null default false` | Whether the connected account is a team |
| `encrypted_access_token` | `text` (max 4000, nullable) | AES-256-GCM ciphertext; `NULL` when disconnected |
| `encrypted_refresh_token` | `text` (max 4000, nullable) | AES-256-GCM ciphertext; `NULL` when absent or disconnected |
| `token_expires_at` | `timestamptz` | Token expiry timestamp when provided |
| `status` | `text not null check (status in ('connected', 'disconnected', 'expired', 'invalid'))` | Connection lifecycle state |
| `last_error` | `text` (max 300) | Sanitized user-safe error note |
| `connected_at`, `disconnected_at`, `last_used_at`, `created_at`, `updated_at` | `timestamptz` | Audit and display timestamps |

Unique constraint: `hosting_accounts_user_provider_unique unique (user_id, provider)`.

Indexes:
- `hosting_accounts_user_idx` on `(user_id)`
- `hosting_accounts_provider_status_idx` on `(provider, status)`
- `hosting_accounts_installation_idx` on `(provider, installation_id) where installation_id is not null`

Trigger: `set_hosting_accounts_updated_at` reuses `public.set_updated_at()` (safely created if missing).

RLS & grants:
```sql
alter table public.hosting_accounts enable row level security;

revoke all on table public.hosting_accounts from public, anon, authenticated;
grant all on table public.hosting_accounts to service_role;
```

### How to apply manually

1. Make sure Phase 2's `supabase/migrations/001_phase2_dashboard.sql` has already been applied.
2. Open your Supabase project → **SQL Editor** → **New query**.
3. Paste the contents of `supabase/migrations/002_phase3_hosting_accounts.sql`.
4. Review the statements and click **Run**.
5. Confirm in **Table Editor** that `public.hosting_accounts` exists with RLS enabled and no policies allowing `anon` or `authenticated` access.

---

## 3. Environment Variables

All secrets belong in root `.env` (never committed, never prefixed with `VITE_`). See `.env.example` for placeholders.

```env
# Supabase Auth verification (existing from Phase 1)
SUPABASE_URL=
SUPABASE_ANON_KEY=

# Server-only privileged key for authoritative backend writes (existing from Phase 2)
# Required for public.hosting_accounts reads/writes. NEVER expose to the browser.
SUPABASE_SERVICE_ROLE_KEY=

# Server-only 32-byte key (64-char hex or base64) used for AES-256-GCM encryption
# of OAuth tokens stored in public.hosting_accounts. Keep separate from Supabase.
# Generate with: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
TOKEN_ENCRYPTION_KEY=

# Existing Vercel OAuth integration & session signing
SESSION_SECRET=
APP_URL=http://localhost:5173
VERCEL_INTEGRATION_CLIENT_ID=
VERCEL_INTEGRATION_CLIENT_SECRET=
VERCEL_INTEGRATION_SLUG=
```

> [!WARNING]
> Do **not** rotate `TOKEN_ENCRYPTION_KEY` without planning to have users reconnect: existing ciphertexts encrypted with the old key will fail AES-256-GCM decryption. On decryption failure, the server clears the unreadable ciphertext, marks the account `invalid`, and asks the user to reconnect.

Note on `ALLOW_DEV_VERCEL_TOKEN` / `VERCEL_TOKEN`: leave these empty in multi-user environments. Authenticated user deployments and `GET /api/me` (when called with a Supabase Bearer token and configured `hostingRepo`) will not fall back to `VERCEL_TOKEN`.

---

## 4. API Endpoints

All `/api/hosting/*` endpoints require a valid Supabase Bearer token (`requireAuth`), returning `401` when missing or invalid. When `public.hosting_accounts` storage is not configured (`SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` / `TOKEN_ENCRYPTION_KEY`), endpoints return `503`.

### New Connected Accounts endpoints (`server/hosting/routes.ts`)

| Method & Path | Auth | Behavior |
| --- | --- | --- |
| `GET /api/hosting/accounts` | `requireAuth` | Lists safe metadata (`accounts`) for the authenticated user plus provider capability metadata (`providers`: `vercel` OAuth supported, `render` platform-configured today / per-user OAuth future). Never returns ciphertexts or tokens. |
| `GET /api/hosting/accounts/:provider` | `requireAuth` | Validates provider (`vercel` or `render`; `400` otherwise). Returns `{ provider, connected, status, account }`. |
| `POST /api/hosting/accounts/vercel/reconnect` | `requireAuth` | Verifies Vercel OAuth server config (`503` if unset), binds `req.session.pendingVercelUserId = req.authUser.id`, and returns `{ installUrl: "/api/integrations/vercel/install" }`. |
| `POST /api/hosting/accounts/vercel/disconnect` | `requireAuth` | Accepts `{ revokeAtProvider?: boolean }` (defaults to `false`). Clears stored encrypted credentials and marks the row `disconnected` locally. When `revokeAtProvider: true`, performs a best-effort `DELETE https://api.vercel.com/v1/integrations/configuration/{installationId}` (with `?teamId=` if team-scoped) before clearing local state. Returns `{ ok, localDisconnected, providerRevoked, providerRevokeNote?, account }`. |

### Updated existing endpoints

| Method & Path | Change in Phase 3A |
| --- | --- |
| `POST /api/auth/vercel/prepare` | Existing auth-bound session prep before redirecting to Vercel OAuth install (`req.session.pendingVercelUserId`). |
| `GET /api/integrations/vercel/install` | Signs `{ state, nonce, userId, exp }` (HMAC-SHA256, 10-minute TTL) in the `HttpOnly`, `SameSite=Lax` install cookie, binding the OAuth flow to the initiating user. |
| `GET /api/integrations/vercel/callback` | Verifies cookie signature, expiry, `state` (`timingSafeEqual`), replay `nonce` (rejects replayed callbacks with `400` / `/?vercel_error=state`), and initiating user ownership (`403` / `/?vercel_error=forbidden` if `req.session.pendingVercelUserId` does not match). Persists encrypted credentials to `public.hosting_accounts` via `hostingRepo.upsertConnectedAccount(...)`. |
| `GET /api/me` | When a valid Supabase Bearer token and configured `hostingRepo` are present, reads status strictly from `hostingRepo.getSafeAccount(userId, "vercel")` and never falls back to a shared `VERCEL_TOKEN`. Also returns `status` and sanitized `error` for `expired`/`invalid` states. |
| `POST /api/integrations/vercel/disconnect` | Accepts `{ revokeAtProvider?: boolean }`. Defaults to `false` (local disconnect only) for authenticated callers and preserves legacy provider-revoke default only for unauthenticated legacy requests omitting `revokeAtProvider`. |
| `POST /api/projects/:id/deploy` | Resolves Vercel credentials via `resolveVercelAuthForUser()` (per-user only; never shared `VERCEL_TOKEN`). Refreshes expiring tokens with a per-user lock; marks the account `expired` or `invalid` on refresh failure or 401/403/credential deploy errors. |
| `GET /api/deployments/:id` & `/stream` | Sanitizes events, logs, diagnoses, summaries, and error text before sending to clients. |

---

## 5. Local Disconnect vs Provider-Side Revocation

The Connected Accounts page (`/dashboard/accounts`) separates two actions:

1. **Disconnect locally** (`revokeAtProvider: false`, default):
   - Clears `encrypted_access_token` and `encrypted_refresh_token` in Supabase, marks the row `disconnected`, removes matching session fallback data, and keeps the row metadata (no longer usable for deploys).
   - Does **not** uninstall the integration from your Vercel account.
2. **Disconnect & revoke on Vercel** (`revokeAtProvider: true`):
   - Calls Vercel's official integration configuration deletion endpoint (`DELETE https://api.vercel.com/v1/integrations/configuration/{installationId}`, with `?teamId=...` for teams) using the stored access token, then disconnects locally regardless of remote response.
   - If Vercel does not confirm revocation (for example, network failure or already-invalid token), the local connection is still cleared and the response includes `providerRevokeNote` pointing you to **Vercel Settings → Integrations**.

Logging out of OneClick Deploy calls only local session cleanup and does **not** disconnect or delete your saved `public.hosting_accounts` row.

---

## 6. Secret Redaction Audit & Fixes

During Phase 3A, secret handling was audited across analyzer redaction, DB status sanitization, log cleaning, diagnostic AI output, SSE streams, and API error responses. Issues found and fixed:

1. **`server/analyzer/redact.ts`:** Added patterns for unquoted `Bearer <token>`, `vcp_`, `vercel_`, `rnd_`, and `sbp_` tokens (`{12,}` chars), plus secret query params (`token`, `access_token`, `refresh_token`, `api_key`/`apikey`, `key`, `secret`, `password`, `auth`).
2. **`server/db/status.ts`:** Standardized redaction output to uppercase `[REDACTED]` across URL credentials, `Bearer` headers, query parameters (including `refresh_token`), and `extraSecrets`.
3. **`server/deploy/logs/diagnose.ts`:** Added `extraSecrets?: string[]` and `maskWithExtras()` across `lines`, `snippets`, `headline`, `whatHappened`, `fixSteps`, `codeFix.before`/`after`, `errorLines`, and error logs.
4. **`server/deploy/deployAll.ts`:** Passed `RENDER_API_KEY`, `GITHUB_TOKEN`, and `envVars` into backend log session redaction and diagnosis; passed `vercel.token` and `envVars` into frontend diagnosis; sanitized `emit()` event details with `sanitizeSensitiveText`.
5. **`server/deploy/routes.ts`:** Added `sanitizeEvent`, `sanitizeDiagnosis`, `sanitizeSummary`, `sanitizeError`, and `sanitizeDeploymentForClient`, applied to `GET /api/deployments/:id`, every SSE message in `GET /api/deployments/:id/stream`, and persisted callbacks (`onEvent`, `onLogs`, `onDiagnosis`, `onSummary`, `store.finish`).
6. **`server/deploy/integration.ts`:** Removed raw `error_description` and `clientId` from token-exchange `console.warn` logs.

---

## 7. Running Locally & Manual Verification Checklist

### Start the app

1. Ensure `supabase/migrations/002_phase3_hosting_accounts.sql` has been applied in Supabase SQL Editor.
2. Confirm root `.env` has `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `TOKEN_ENCRYPTION_KEY`, `SESSION_SECRET`, `APP_URL=http://localhost:5173`, `VERCEL_INTEGRATION_CLIENT_ID`, `VERCEL_INTEGRATION_CLIENT_SECRET`, and `VERCEL_INTEGRATION_SLUG`.
3. Start dev servers:
   ```bash
   npm run dev
   ```
   Website: `http://localhost:5173` · API: `http://localhost:3001`.

### Manual test checklist (requires live Supabase + Vercel credentials)

- [ ] **Connect:** Sign in to OneClick Deploy, open **Dashboard → Connected Accounts** (`/dashboard/accounts`), click **Connect Vercel**, approve the Vercel integration, and confirm the card shows **Connected** with your Vercel account name.
- [ ] **No plaintext in DB:** In Supabase Table Editor → `public.hosting_accounts`, confirm `encrypted_access_token` is formatted as `<iv>.<tag>.<ciphertext>` (not plaintext). Verify direct browser calls using the anon key are denied.
- [ ] **Persist across logout & login:** Log out of OneClick Deploy, sign back in with the same account, and confirm `/dashboard/accounts` still shows **Connected**.
- [ ] **Persist across server restart:** Restart `npm run dev`, reload `/dashboard/accounts`, and confirm the connection remains **Connected** and deploys still succeed.
- [ ] **Cross-user isolation:** Sign in with a second OneClick Deploy user and confirm `/dashboard/accounts` shows **Disconnected**, and cannot view or deploy using the first user's Vercel account.
- [ ] **Local disconnect vs revoke:** Test **Disconnect locally** (row status becomes `disconnected`, ciphertexts set to `NULL`, integration remains installed on Vercel), reconnect, then test **Disconnect & revoke on Vercel** (also removes the integration configuration on Vercel).
- [ ] **Results screen flow:** Upload a frontend ZIP while disconnected, click **Connect Vercel** from `ResultsScreen`, verify return to the same analyzed project, and confirm **Deploy** becomes enabled.

### Automated checks

```bash
npm test
npm run typecheck
npm run build
```

---

## 8. Known Limitations & Unresolved Issues

- **In-memory OAuth replay nonce cache:** `consumedNonces` in `server/deploy/integration.ts` is stored in server memory (pruned by expiry). This is sufficient for single-instance local or demo deployments; multi-instance production deployments should move consumed nonces into shared storage (e.g. Redis or Postgres).
- **Live external flows not run automatically:** Tests verify migration DDL, OAuth user binding/replay/cross-user rejection, encryption, restart persistence (recreating router + repo over shared store), disconnect modes, invalid/expired credentials, and secret redaction with injected mocks. Real end-to-end Vercel OAuth + Supabase `public.hosting_accounts` persistence must be verified manually once you apply `002_phase3_hosting_accounts.sql`.
- **Render per-user OAuth deferred:** Render appears on `/dashboard/accounts` as an existing platform-configured provider; per-user Render OAuth is planned for a future phase.
- **No redeployment or project deletion yet:** Deferred to later phases per Phase 3A scope.
