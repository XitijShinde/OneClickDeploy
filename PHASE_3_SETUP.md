# Phase 3 Setup – Hosting Account & Deployment Management

This guide covers the complete **Phase 3** implementation on branch `feature/hosting-management`:

- **Phase 3A:** Hardened persistent Vercel account connections, durable atomic OAuth replay protection, best-effort cross-instance refresh locking, and request timeouts.
- **Phase 3B:** Native Vercel redeployment (`POST /v13/deployments` with `deploymentId`) with idempotency, operation locks, live SSE progress, logs, AI diagnosis, and preserved history.
- **Phase 3C:** Safe project management — local rename, non-destructive archive/restore, and destructive Vercel project deletion (`DELETE /v9/projects/{idOrName}`) requiring exact name confirmation without affecting Render backends.
- **Phase 3D:** Controlled status synchronization with Vercel, external-deletion detection, `429` backoff, request deduplication, and best-effort startup recovery of interrupted deployments.
- **Phase 3E & Auth UX:** Full ownership/authorization/redaction hardening, plus improved Supabase Email OTP error codes, retry-after countdown parsing, and duplicate-submit guards.

> [!IMPORTANT]
> Migrations `003_phase3_deployment_management.sql` and `004_phase3_account_identity.sql` must be reviewed and applied manually in the Supabase SQL Editor. Do **not** execute migrations automatically against live/production databases.

---

## 0. Consolidated Phase 3 Setup Reference (Includes Phase 3A)

This file supersedes `PHASE_3A_SETUP.md`. Complete setup order:
1. `supabase/migrations/001_phase2_dashboard.sql` (Phase 2 — projects & deployments)
2. `supabase/migrations/002_phase3_hosting_accounts.sql` (Phase 3A — `public.hosting_accounts`, AES-256-GCM encrypted, ALL direct browser access denied)
3. `supabase/migrations/003_phase3_deployment_management.sql` (Phase 3B–3D — lifecycle columns, `public.oauth_nonces`, `public.deployment_operations`, `refresh_locked_until`)
4. `supabase/migrations/004_phase3_account_identity.sql` (Phase 3 security hardening — additive `vercel_provider_account_id` on `public.projects`, no blind backfill of legacy rows)

Connected Accounts APIs (`/api/hosting/*`, all `requireAuth`):
- `GET /api/hosting/accounts` — safe metadata projection (`SAFE_COLUMNS`, never returns tokens or ciphertexts).
- `GET /api/hosting/accounts/:provider` — safe status for `vercel` or `render`.
- `POST /api/hosting/accounts/vercel/reconnect` — binds `pendingVercelUserId` and safe `pendingVercelReturnTo`.
- `POST /api/hosting/accounts/vercel/disconnect` — `{ revokeAtProvider?: boolean }` (default `false` local disconnect; `true` calls Vercel's `DELETE /v1/integrations/configuration/{id}` with optional `?teamId=`).

---

## 1. Architecture Changes

| Area | Change |
| --- | --- |
| **OAuth replay & refresh (3A)** | Added `server/db/oauthNonces.ts` backed by `public.oauth_nonces` (PRIMARY KEY uniqueness guarantees atomic cross-instance replay protection; falls back safely to in-memory only before migration `003` is applied). Added `refresh_locked_until` best-effort DB lease alongside in-process `withRefreshLock` in `server/db/hostingAccounts.ts`. Preserved safe internal `returnTo` (`/`, `/dashboard`, `/dashboard/accounts`). |
| **Vercel REST client** | Extended `server/deploy/vercel.ts` with `fetchWithTimeout` (15s default, 60s for `/v2/files`, 8s for reachability `HEAD`), `Retry-After` parsing on `429`, `redeployDeployment`, `getProject`, strict `deleteProject` returning `{ deleted, alreadyAbsent }`, and optional `projectId` / `name` / `deletedAt` extraction. |
| **Deployment lifecycle (3B–3D)** | Added `server/projects/manager.ts` and `server/projects/routes.ts`. Enforces server-side ownership checks, account/team matching, durable project operation locks (`active_operation` in `redeploy` \| `delete`), idempotency keys, and sanitized audit entries in `public.deployment_operations`. |
| **Startup recovery (3D)** | `server/index.ts` runs `manager.recoverInterruptedDeployments()` (non-blocking) when Supabase and hosting storage are configured, checking Vercel deployments left in `queued`/`building`/`deploying` older than 2 minutes. |
| **Email OTP UX** | Extracted `client/src/lib/authErrors.ts` (`parseRetryAfterSeconds`, `friendlyAuthError`) covering `over_email_send_rate_limit`, `over_request_rate_limit`, `email_address_not_authorized`, `otp_expired`, `invalid_credentials`, `otp_disabled`, `signup_disabled`, and `provider_disabled`. Added `useRef` in-flight guards and dynamic cooldown sync in `client/src/pages/LoginPage.tsx`. |
| **Dashboard & Details UI** | Added `client/src/components/ProjectActionsMenu.tsx` (accessible kebab menu + Rename / Archive / Restore / Redeploy / Destructive Delete modals) and updated `DashboardPage.tsx` and `ProjectDetailsPage.tsx` with archived filter, **Archived** stat card, **Refresh status**, live SSE redeployment stream, AI diagnosis viewer, and recent activity feed. |

---

## 2. Database Changes & Manual SQL Migration

Migration file: `supabase/migrations/003_phase3_deployment_management.sql` (transactional, non-destructive, preserves all Phase 2 and Phase 3A records).

### Summary of changes

1. **`public.projects` (new nullable/defaulted columns):**
   - `vercel_project_id` (stable `prj_...` ID — **never** backfilled from legacy project names; populated only from verified Vercel API replies).
   - `vercel_project_name`, `vercel_team_id`, `vercel_hosting_account_id` (FK to `public.hosting_accounts(id) on delete set null`).
   - `archived_at` (soft dashboard archive; hosted site untouched).
   - `provider_deleted_at`, `provider_state` (`'unknown' | 'active' | 'missing' | 'deleted'`, kept separate from deployment status and archival).
   - `last_synced_at`, `active_operation` (`'redeploy' | 'delete' | null`), `active_operation_started_at`.
2. **`public.deployments` (new nullable/defaulted columns):**
   - `trigger_type` (`'upload' | 'redeploy'`, default `'upload'`), `source_deployment_id` (self-FK).
   - `vercel_project_id`, `team_id`, `provider_deleted_at`, `last_synced_at`, `idempotency_key` (unique partial index `(project_id, idempotency_key)`).
3. **`public.hosting_accounts`:**
   - `refresh_locked_until` (`timestamptz`) for best-effort cross-instance refresh locking.
4. **`public.oauth_nonces` (new server-only table):**
   - `nonce text primary key`, `user_id`, `provider`, `expires_at`, `consumed_at`.
   - RLS enabled; **all** privileges revoked from `public`, `anon`, and `authenticated`.
5. **`public.deployment_operations` (new audit & idempotency table):**
   - `id`, `user_id`, `project_id`, `provider`, `operation`, `status`, `idempotency_key`, `detail` (sanitized, max 300 chars), `created_at`, `completed_at`.
   - RLS enabled; `authenticated` has `SELECT` only on own rows (`auth.uid() = user_id`); writes via `service_role` only.

### How to apply manually

1. Ensure `001_phase2_dashboard.sql` and `002_phase3_hosting_accounts.sql` are already applied.
2. Open your Supabase project → **SQL Editor** → **New query**.
3. Paste `supabase/migrations/003_phase3_deployment_management.sql`.
4. Review the SQL carefully and click **Run**.
5. Confirm in **Table Editor**:
   - `public.oauth_nonces` exists with RLS enabled and no policies for `anon`/`authenticated`.
   - `public.deployment_operations` exists with RLS enabled and only the `deployment_operations_select_own` policy.
   - Existing rows in `public.projects`, `public.deployments`, and `public.hosting_accounts` are intact.

---

## 3. Environment Variables

No new environment variable names are required beyond Phase 1–3A. Place placeholders in root `.env` (never commit `.env`, never prefix server secrets with `VITE_`):

```env
# Supabase Auth (existing)
VITE_SUPABASE_URL=
VITE_SUPABASE_ANON_KEY=
SUPABASE_URL=
SUPABASE_ANON_KEY=

# Server-only keys (NEVER expose to browser)
SUPABASE_SERVICE_ROLE_KEY=
TOKEN_ENCRYPTION_KEY=

# Vercel OAuth & sessions (existing)
SESSION_SECRET=
APP_URL=http://localhost:5173
VERCEL_INTEGRATION_CLIENT_ID=
VERCEL_INTEGRATION_CLIENT_SECRET=
VERCEL_INTEGRATION_SLUG=

# Keep empty in multi-user environments
ALLOW_DEV_VERCEL_TOKEN=
VERCEL_TOKEN=
```

---

## 4. API Endpoints

All endpoints below require a verified Supabase Bearer token (`requireAuth`, returning `401` on missing/invalid tokens) and enforce server-side `user_id` ownership checks.

| Method & Path | Purpose |
| --- | --- |
| `PATCH /api/projects/:projectId` | Rename project display name inside OneClick Deploy (1–120 chars). Never calls Vercel. |
| `POST /api/projects/:projectId/archive` | Archive project from active dashboard. Hosted website and history untouched. |
| `POST /api/projects/:projectId/restore` | Restore archived project to active dashboard. |
| `POST /api/projects/:projectId/redeploy` | Trigger native Vercel redeployment (`POST /v13/deployments` with `deploymentId`) from trusted DB deployment records. Accepts optional `{ sourceDeploymentId, idempotencyKey }` (or `Idempotency-Key` header). Returns `202` (`200` with `deduped: true` on replay). Rejects Render-only (`400`), archived/deleted/conflicting (`409`), team mismatch (`409`), missing source (`409` with `requiresReupload: true`), and invalid credentials (`401`/`403` with `reconnectRequired: true`). |
| `DELETE /api/projects/:projectId/vercel` | Permanently delete the hosted Vercel project via `DELETE /v9/projects/{idOrName}` (prefers stable `prj_...` ID). Requires exact `{ confirmName }`. Never deletes Render backends. Preserves local history and marks `provider_state = 'deleted'` only after Vercel confirms `200`/`204` or `404`. |
| `POST /api/projects/:projectId/sync` | Manually sync one Vercel project and up to 3 recent/in-progress deployments. Deduplicates concurrent calls; honors `429 Retry-After` backoff. |
| `POST /api/dashboard/sync` | Batch sync for the user's non-deleted Vercel projects (`{ mode: "manual" \| "auto" }`). Enforces 5s manual / 30s auto cooldowns. |
| `GET /api/dashboard/projects` | Extended with `?archived=exclude\|include\|only` (default `exclude`). |
| `GET /api/dashboard/projects/:id/operations` | Returns recent sanitized `deployment_operations` audit entries for the owned project. |

Existing Phase 1, 2, and 3A endpoints (`/api/auth/*`, `/api/hosting/*`, `/api/integrations/vercel/*`, `/api/me`, `/api/projects/:id/deploy`, `/api/deployments/:id`, `/api/deployments/:id/stream`) remain intact.

---

## 5. Workflows

### Persistent Vercel Account Management (Phase 3A)
- Tokens are encrypted with AES-256-GCM before storage in `public.hosting_accounts`.
- OAuth state binds `{ state, nonce, userId, exp }` to the initiating user; callbacks verify the cookie, check `hasConsumed` (so hijack attempts return `403` without burning the real user's nonce), verify user binding, and atomically consume the nonce in `public.oauth_nonces` (`23505` blocks concurrent/cross-instance replays).
- Authenticated `GET /api/me`, deploys, redeploys, deletes, and syncs never fall back to a shared `VERCEL_TOKEN`.
- **Disconnect locally** clears local tokens/session without touching Vercel. **Disconnect & revoke on Vercel** calls `DELETE https://api.vercel.com/v1/integrations/configuration/{id}` (verified official Vercel endpoint) and accurately reports whether Vercel confirmed removal.

### Vercel Redeployment (Phase 3B)
- Uses verified `POST /v13/deployments` with `{ deploymentId, name?, project?, target: "production" }`.
- Rebuilds from the existing deployment stored on Vercel — **does not** include local code changes made after upload.
- If Vercel reports the source/deployment is unavailable (e.g., deleted, expired, or older replaced production deployment), OneClick Deploy returns `requiresReupload: true` and directs the user to upload a fresh ZIP.
- Creates a new `public.deployments` row (`trigger_type = 'redeploy'`, `source_deployment_id`), preserves all previous rows, and streams real events, sanitized build logs, and AI diagnosis over `/api/deployments/:id/stream`.

### Project Archival & Deletion (Phase 3C)
- **Archive:** Local-only soft hide (`archived_at`). Hosted sites remain live, history is preserved, and projects can be restored anytime under **Archived projects**.
- **Delete hosted Vercel project:** Destructive provider-side delete using stable `prj_...` IDs (when only a legacy name exists, verifies it with `GET /v9/projects/{name}` first). Requires typing the exact project name. Leaves Render backends and historical DB records untouched.

### Status Synchronization (Phase 3D)
- Uses `GET /v9/projects/{idOrName}` and `GET /v13/deployments/{idOrUrl}`.
- Never marks a project deleted on transient network errors, timeouts, `5xx`, `429`, or `401`/`403` auth errors.
- Auth errors mark `hosting_accounts` `invalid` and prompt reconnection.
- Stale provider responses never overwrite newer or terminal statuses (`canTransitionStatus`).
- Dashboard triggers at most one silent auto-sync on load when Vercel projects exist; manual **Refresh status** is cooldown-protected.

---

## 6. OTP Troubleshooting & Optional Custom SMTP

### Why "Too many attempts" happens
Supabase's built-in email sender enforces strict per-user cooldowns (typically ~60 seconds between OTP requests) and low project-wide hourly email limits. Sending rapid repeat requests triggers HTTP `429` (`over_request_rate_limit` or `over_email_send_rate_limit`).

What OneClick Deploy now does:
- Parses Supabase's retry window (e.g., `"after 47 seconds"`) to match the button countdown automatically.
- Blocks duplicate submissions with an in-flight `useRef` guard and disables submit/resend controls while busy or cooling down.
- Shows distinct messages for email sending limits (`over_email_send_rate_limit`), unauthorized recipients (`email_address_not_authorized`), expired codes (`otp_expired`), and wrong codes (`invalid_credentials`).

### Optional manual SMTP setup (do only if you need higher email limits)
1. In your Supabase project, go to **Authentication → SMTP Settings** (or **Project Settings → Authentication → SMTP**).
2. Enable **Custom SMTP** and enter credentials from your chosen email provider (e.g., Resend, Postmark, SendGrid, AWS SES, or Brevo).
3. Configure sender email (verified domain on your provider), host, port (`587` or `465`), username, and password/API key.
4. Keep **Rate Limits** enabled in Supabase (`Authentication → Rate Limits`) — never disable rate limiting in production.

*(Do not store SMTP passwords in this repository.)*

---

## 7. Security Model Summary

- **Auth & ownership:** Every protected route validates the Supabase Bearer JWT (`requireAuth`) and filters every DB operation by `req.authUser.id` (critical because `service_role` bypasses RLS).
- **No browser DB writes:** `public.projects`, `public.deployments`, and `public.deployment_operations` grant only `SELECT` to `authenticated` (no `INSERT`/`UPDATE`/`DELETE`). `public.hosting_accounts` and `public.oauth_nonces` deny **all** direct access to `public`, `anon`, and `authenticated`.
- **Untrusted browser IDs rejected:** Redeploy/delete/sync resolve `providerDeploymentId`, `vercelProjectId`, and `teamId` strictly from trusted DB rows, never from request bodies.
- **Credential protection:** AES-256-GCM encrypted storage, server-only `TOKEN_ENCRYPTION_KEY`, `SAFE_COLUMNS` projection, full redaction across `redact.ts`, `status.ts`, `diagnose.ts`, `deployAll.ts`, SSE streams, API responses, and audit logs.
- **Concurrencies & reliability:** Durable `active_operation` lock blocks conflicting redeploy + delete; partial unique index blocks duplicate `idempotency_key` redeploys; request timeouts prevent hung sockets; `429 Retry-After` backoff prevents hammering Vercel.

---

## 8. Security Hardening & Known Phase 4 Limitations

### Security fixes applied in final Phase 3 hardening
- **H1 (Logs-only diagnosis):** Failed Vercel redeployments run `diagnoseFailure({ skipSourceSnippets: true })` with no `projectDir`. `scanProject`, `collectSnippets`, and source file reads are completely bypassed, and AI-returned `file`/`line`/`codeFix` are stripped programmatically. Normal uploaded-project diagnosis also verifies `fs.realpathSync` containment.
- **M1 (Redeploy reconciliation):** A queued `public.deployments` attempt and `deployment_operations` record are persisted **before** calling Vercel. Explicit rejections mark the row `failed`; ambiguous network/timeout/`5xx` outcomes leave the row `queued` with `outcomeUnknown: true` (never claiming failure); post-success DB write failures preserve the deployment and surface `persistenceWarning`.
- **M2 (Personal-to-personal Vercel account identity):** Migration `004_phase3_account_identity.sql` adds `vercel_provider_account_id` on `public.projects` (never guessed/backfilled for legacy rows). Account checks enforce both `teamId` and `providerAccountId`; legacy name-only projects without verified identity cannot be deleted or falsely marked deleted on ambiguous `404` responses.
- **M3 (API rate limiting & auth):** Per-user sliding-window rate limits (`429` + `Retry-After`) protect rename, archive, restore (30/15m), redeploy, delete (10/15m), and sync (20/15m) without throttling SSE `/stream` or reads. Dev-only `POST /api/integrations/vercel/token` now requires `requireAuth`.
- **L1 (No deleted-project resurrection):** Late `updateComponentDeployment` callbacks use `.neq("provider_state", "deleted")` atomically so deleted projects stay deleted.
- **L2 (Fail-closed OAuth nonce check):** `oauth_nonces.hasConsumed()` fails closed on unexpected database errors (`503` / `?vercel_error=state`), falling back to in-memory only when the table is missing prior to migration `003`.
- **L3 (Session preservation on disconnect):** `POST /api/integrations/vercel/disconnect` clears only Vercel-specific session keys instead of calling `req.session.destroy()`, preserving unrelated session data such as `uploadedProjectIds`.

### Remaining limitations (deferred to Phase 4)
- **Vercel-only redeployment, delete, and sync:** Render per-user OAuth, Render redeployment, Render deletion, and Render status sync remain deferred to preserve the teammate's Render integration.
- **Webhooks not added:** Controlled polling/on-demand sync was chosen over exposing webhook endpoints requiring signature/secret infrastructure.
- **Legacy projects without `vercel_project_id` / `vercel_provider_account_id`:** Start as `NULL` and auto-backfill only from verified Vercel API responses.
- **Single-instance in-memory state:** Rate limiter windows, sync cooldowns/deduplication/backoff maps, and pre-migration nonce fallback live in process memory. Move to Redis/distributed storage for multi-instance production deployments.
- **Pagination/scaling:** `fetchUserData` loads a user's full project/deployment/operation set in memory for overview aggregation; add SQL-side pagination and aggregate queries as account sizes grow.
- **Source edits require re-upload:** Vercel's `deploymentId` redeployment rebuilds original uploaded source; local code edits require a new ZIP upload.

---

## 9. Manual Testing Checklist (Live Verification)

After applying `003_phase3_deployment_management.sql` and restarting `npm run dev`:

- [ ] **OAuth persistence (3A):** Connect Vercel on `/dashboard/accounts`, log out, log back in, restart `npm run dev`, verify connection persists and deploys work.
- [ ] **Replay & cross-user protection (3A):** Confirm `public.oauth_nonces` records consumed nonces after a live connect and a second user sees **Disconnected**.
- [ ] **Redeploy (3B):** Click **Redeploy** on a live Vercel project (from Dashboard menu or Project Details), confirm modal, watch live SSE progress, verify a **new** `Redeploy` row appears while the original `Upload` row stays intact.
- [ ] **Rename / Archive / Restore (3C):** Rename a project locally (verify Vercel site name/URL unchanged), archive it (verify live site still responds, **Archived** count increments, visible under **Archived projects** filter), then restore it.
- [ ] **Delete hosted Vercel project (3C):** On a **disposable test** Vercel project only, open Delete modal, verify button stays disabled until the exact project name is typed, confirm deletion, verify it disappears on Vercel while local history remains with `Deleted on Vercel` badge. *(Do not test on production sites; on full-stack test apps confirm Render backend stays untouched.)*
- [ ] **Sync & external deletion (3D):** Delete a **disposable test** project directly in Vercel Dashboard, click **Refresh status** in OneClick Deploy, verify it updates to `Deleted on Vercel` while keeping history.
- [ ] **OTP UX:** Request an OTP twice rapidly on `/login` and confirm the dynamic countdown prevents duplicate requests and explains the limit clearly.

---

## 10. Rollback & Recovery Considerations

- **Code rollback:** All Phase 3 changes are isolated on branch `feature/hosting-management` (no commits pushed, no other branches modified). Do not reset uncommitted changes without backing them up first.
- **Database safety:** Migration `003_phase3_deployment_management.sql` is purely additive (`ADD COLUMN IF NOT EXISTS`, `CREATE TABLE IF NOT EXISTS`). Existing Phase 2/3A code continues working even with the new columns/tables present.
- **Stuck operation locks:** If a server process crashes mid-redeploy/delete, the `active_operation` lock automatically becomes reclaimable after 15 minutes (`staleMs = 15 * 60_000`).
- **Interrupted deployments:** Restarting the server triggers `recoverInterruptedDeployments()`, which checks Vercel for any deployment stuck in `queued`/`building`/`deploying` older than 2 minutes and updates its true status without marking it deleted on transient errors.
- **Destructive Vercel deletion is irreversible:** Once confirmed by Vercel (`DELETE /v9/projects/{idOrName}`), the hosted site and Vercel deployments cannot be restored through the API; users must re-upload the project ZIP to deploy again.
