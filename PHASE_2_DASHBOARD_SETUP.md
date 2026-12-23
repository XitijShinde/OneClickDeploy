# Phase 2 Dashboard & Persistent Deployment Database Setup Guide

Replaces the Phase 1 empty dashboard with a personal, database-backed deployment dashboard powered by **Supabase PostgreSQL**, strict **Row Level Security (RLS)**, and authoritative server-side persistence for Vercel and Render deployments.

> **Branch note:** Phase 1 was committed on `feature/user-authentication` (`5ec3acd`). Phase 2 is implemented exclusively on **`feature/user-dashboard`** (branched from `5ec3acd`). `main` (`3933c2e`) and `feature/vercel-oauth-history-ui` (`86349e8`) are untouched.

---

## 1. Database Architecture & Relationship Diagram

```mermaid
erDiagram
  AUTH_USERS ||--o{ PROJECTS : owns
  PROJECTS ||--o{ DEPLOYMENTS : has

  AUTH_USERS {
    uuid id PK
  }

  PROJECTS {
    uuid id PK
    uuid user_id FK "auth.users(id)"
    uuid app_project_id "unique with user_id"
    text name
    text framework "nullable"
    text project_type "frontend | backend | fullstack"
    timestamptz created_at
    timestamptz updated_at
  }

  DEPLOYMENTS {
    uuid id PK
    uuid project_id FK "projects(id)"
    text app_deployment_id "unique with project_id, provider, component_type"
    text provider "vercel | render"
    text component_type "frontend | backend"
    text provider_deployment_id "nullable, unique per provider"
    text provider_resource_id "nullable (Vercel name or Render srv-...)"
    text status "queued | building | deploying | live | failed | cancelled"
    text live_url "nullable, http(s) only"
    text error_summary "nullable, sanitized"
    timestamptz created_at
    timestamptz updated_at
    timestamptz completed_at "nullable"
  }
```

### What is NOT stored in PostgreSQL
- Uploaded `.zip` files or extracted source code.
- Environment variable values or secrets.
- Vercel / Render OAuth tokens or API keys.
- Complete raw build logs (logs are only served from sanitized runtime records via `GET /api/deployments/:id` while still present on disk).
- Historical ownerless records or external Vercel/Render deployments not initiated through OneClick Deploy.

---

## 2. RLS Policies & Explicit Database Grants

Defined in [supabase/migrations/001_phase2_dashboard.sql](file:///Users/rushi/Downloads/OneClickDeploy/supabase/migrations/001_phase2_dashboard.sql):

- **RLS enabled** on both `public.projects` and `public.deployments`.
- **Browser / `authenticated` role:**
  - `REVOKE ALL` from `public`, `anon`, and `authenticated`.
  - `GRANT SELECT` only to `authenticated`.
  - `projects_select_own`: `auth.uid() = user_id`.
  - `deployments_select_own`: `EXISTS (SELECT 1 FROM public.projects p WHERE p.id = deployments.project_id AND p.user_id = auth.uid())`.
  - **No `INSERT`, `UPDATE`, or `DELETE` grants or policies** for `anon` or `authenticated`, preventing users from fabricating statuses, provider IDs, or changing ownership directly through Supabase REST APIs.
- **Backend / `service_role`:**
  - `GRANT ALL` to `service_role` solely for the Express server's authoritative persistence layer (`server/db/supabaseAdmin.ts`).
  - Because `service_role` bypasses RLS, **every** repository query explicitly filters by `user_id` derived from the verified Supabase JWT (`req.authUser.id`).

---

## 3. Environment Variables

Add **one** new server-only variable to your root `.env` (keep all Phase 1, Vercel, Render, GitHub, and AI variables unchanged):

```env
# SERVER-ONLY — never add a VITE_ prefix and never expose to client/
SUPABASE_SERVICE_ROLE_KEY=<your-supabase-service-role-secret>
```

### Where to find `SUPABASE_SERVICE_ROLE_KEY`
1. Open [https://supabase.com/dashboard](https://supabase.com/dashboard) and select your Phase 1 project.
2. Go to **Project Settings → API** (or **API Keys**).
3. Copy the **`service_role`** (secret) key (never use this key in `VITE_*` variables or browser code).
4. Paste it into `SUPABASE_SERVICE_ROLE_KEY=` in your root `.env`.
5. Restart `npm run dev`.

---

## 4. Applying the SQL Migration (Manual Step)

The migration has **not** been executed automatically against your hosted Supabase database. Review it first, then apply it:

1. Open [supabase/migrations/001_phase2_dashboard.sql](file:///Users/rushi/Downloads/OneClickDeploy/supabase/migrations/001_phase2_dashboard.sql) and review all tables, constraints, triggers, grants, and policies.
2. In **Supabase Dashboard → SQL Editor**, paste the contents of `001_phase2_dashboard.sql` and click **Run**.
3. Verify in **Table Editor** that `projects` and `deployments` appear under `public` with **RLS enabled**.
4. *(Optional CLI alternative)* If you use Supabase CLI linked to your project, run `supabase db push`.

The migration is non-destructive (`create table if not exists`, no `drop table`, no `truncate`).

---

## 5. Deployment Lifecycle & Persistence Flow

1. User clicks **Deploy** (`POST /api/projects/:id/deploy`, protected by `requireAuth`).
2. Server verifies project ownership and Vercel session ownership, then attempts to:
   - `upsertProject` (unique on `(user_id, app_project_id)` — reuses existing row on retries/redeploys).
   - `createDeploymentRows` (unique on `(project_id, app_deployment_id, provider, component_type)` — creates `queued` row(s) for Vercel frontend and/or Render backend).
3. As `deployAll()` runs:
   - Render callbacks record `provider_resource_id` (`srv-...`), `provider_deployment_id`, normalized status (`queued → building → deploying → live | failed | cancelled`), `live_url`, and sanitized `error_summary`.
   - Vercel callbacks record `provider_deployment_id` (`dpl_...`), `provider_resource_id` (project name), normalized status, `live_url`, and sanitized `error_summary`.
   - For full-stack projects, Render stays in `deploying` until the Step 3 CORS update completes (or settles to `live` if Step 2's frontend failed before Step 3).
   - Status transitions are serialized sequentially and guarded by `canTransitionStatus()` so older/out-of-order updates cannot overwrite newer or terminal statuses.
   - Any component left in-progress when `deployAll()` returns or throws is finalized to `failed` so nothing stays stuck at `building`.
4. **Explicit DB failure handling:**
   - If `SUPABASE_SERVICE_ROLE_KEY` is missing or any DB write fails, the hosting deployment **still completes normally** (a live site is never marked `failed` just because DB persistence failed).
   - `historySaved` is set to `true` **only** when all DB writes succeed; otherwise `historySaved: false` and a safe `persistenceWarning` are surfaced on the API response, SSE `deploy_done` event, `DeployingScreen`, and `LiveScreen`.

---

## 6. Backend Dashboard API Reference

All endpoints require `Authorization: Bearer <Supabase access_token>`:
- `401 Unauthorized` — missing/invalid/expired token.
- `503 Service Unavailable` — Supabase Auth or `SUPABASE_SERVICE_ROLE_KEY` isn't configured.
- `400 Bad Request` — invalid UUID or filter/sort parameter.
- `404 Not Found` — missing project or project belonging to another user.

| Endpoint | Description |
|---|---|
| `GET /api/dashboard/overview` | Real counts (`totalProjects`, `liveDeployments`, `inProgressDeployments`, `failedDeployments`, `providersUsed`) and 8 most recent deployments. |
| `GET /api/dashboard/projects` | Query params: `search`, `provider` (`vercel\|render`), `status`, `sort` (`newest\|oldest`), `page`, `pageSize` (max 50). Returns paginated projects with component-level Vercel & Render statuses. |
| `GET /api/dashboard/projects/:id` | Single project details, aggregate status, and latest frontend/backend component records. |
| `GET /api/dashboard/projects/:id/deployments` | Paginated deployment attempts (`page`, `pageSize`) for that project. |
| `GET /api/deployments/:id` | Existing runtime endpoint; now re-sanitizes `logs` on read (stripping Bearer tokens, URL credentials, secrets) and enforces `userId` ownership. |

---

## 7. Files Created & Modified

**Created:**
- [supabase/migrations/001_phase2_dashboard.sql](file:///Users/rushi/Downloads/OneClickDeploy/supabase/migrations/001_phase2_dashboard.sql)
- [server/db/status.ts](file:///Users/rushi/Downloads/OneClickDeploy/server/db/status.ts)
- [server/db/supabaseAdmin.ts](file:///Users/rushi/Downloads/OneClickDeploy/server/db/supabaseAdmin.ts)
- [server/db/repository.ts](file:///Users/rushi/Downloads/OneClickDeploy/server/db/repository.ts)
- [server/dashboard/routes.ts](file:///Users/rushi/Downloads/OneClickDeploy/server/dashboard/routes.ts)
- [server/db/dashboard.test.ts](file:///Users/rushi/Downloads/OneClickDeploy/server/db/dashboard.test.ts)
- [client/src/lib/dashboard.ts](file:///Users/rushi/Downloads/OneClickDeploy/client/src/lib/dashboard.ts)
- [client/src/components/StatusBadge.tsx](file:///Users/rushi/Downloads/OneClickDeploy/client/src/components/StatusBadge.tsx)
- [client/src/pages/ProjectDetailsPage.tsx](file:///Users/rushi/Downloads/OneClickDeploy/client/src/pages/ProjectDetailsPage.tsx)
- [PHASE_2_DASHBOARD_SETUP.md](file:///Users/rushi/Downloads/OneClickDeploy/PHASE_2_DASHBOARD_SETUP.md)

**Modified:**
- [shared/plan.ts](file:///Users/rushi/Downloads/OneClickDeploy/shared/plan.ts) — added optional `historySaved?: boolean` and `persistenceWarning?: string` to `DeploymentSchema`.
- [server/deploy/render.ts](file:///Users/rushi/Downloads/OneClickDeploy/server/deploy/render.ts) — added optional `onDeployCreated` callback and `deployId` return field.
- [server/deploy/vercelDeploy.ts](file:///Users/rushi/Downloads/OneClickDeploy/server/deploy/vercelDeploy.ts) — added optional `onDeploymentCreated` callback and `deploymentId` return field.
- [server/deploy/deployAll.ts](file:///Users/rushi/Downloads/OneClickDeploy/server/deploy/deployAll.ts) — emits normalized component status transitions & provider IDs; defers full-stack backend `live` until CORS update finishes.
- [server/deploy/records.ts](file:///Users/rushi/Downloads/OneClickDeploy/server/deploy/records.ts) — added `setPersistence()` and optional persistence fields on `finish()`.
- [server/deploy/routes.ts](file:///Users/rushi/Downloads/OneClickDeploy/server/deploy/routes.ts) — persists projects/deployments, handles DB failure warnings without failing live deploys, re-sanitizes logs on `GET /api/deployments/:id`.
- [server/index.ts](file:///Users/rushi/Downloads/OneClickDeploy/server/index.ts) — mounts `createDashboardRouter()`.
- [client/src/lib/deployment.ts](file:///Users/rushi/Downloads/OneClickDeploy/client/src/lib/deployment.ts) — surfaces `historySaved` and `persistenceWarning`.
- [client/src/pages/DashboardPage.tsx](file:///Users/rushi/Downloads/OneClickDeploy/client/src/pages/DashboardPage.tsx) — replaced empty state with full stats, recent deploys, My Projects, search/filter/sort/pagination, and conditional 10s polling when deployments are in progress.
- [client/src/screens/DeployingScreen.tsx](file:///Users/rushi/Downloads/OneClickDeploy/client/src/screens/DeployingScreen.tsx), [client/src/screens/LiveScreen.tsx](file:///Users/rushi/Downloads/OneClickDeploy/client/src/screens/LiveScreen.tsx) — displays `persistenceWarning` when `historySaved === false`.
- [client/src/App.tsx](file:///Users/rushi/Downloads/OneClickDeploy/client/src/App.tsx) — registered `/dashboard/projects/:projectId`.
- [.env.example](file:///Users/rushi/Downloads/OneClickDeploy/.env.example) — added server-only `SUPABASE_SERVICE_ROLE_KEY=`.

---

## 8. Local Testing Instructions

1. Apply `supabase/migrations/001_phase2_dashboard.sql` in Supabase SQL Editor.
2. Add `SUPABASE_SERVICE_ROLE_KEY` to `.env`.
3. Restart `npm run dev`.
4. Sign in via Google or Email OTP and visit `/dashboard` -> confirm genuine empty state (`0` across stats, `"No deployments yet."`).
5. Deploy a frontend (Vercel), backend (Render), and/or full-stack app -> verify project & component rows appear on `/dashboard` and `/dashboard/projects/:projectId`, with Open Website, Copy URL, and View logs working.
6. Refresh, log out/in, and restart `npm run dev` -> verify records persist from Supabase.
7. Sign in with a second account -> verify `/dashboard` shows empty state and requesting the first user's `/dashboard/projects/:id` returns `404`.
8. Test search, provider filter, status filter, sort, Clear filters, and mobile viewport.

---

## 9. Known Limitations & Phase 3 Roadmap

- **Last-known status vs. live uptime:** Dashboard statuses reflect the last deployment outcome recorded by OneClick Deploy, not continuous uptime checks.
- **Runtime logs retention:** Full raw logs are intentionally not stored in Supabase in Phase 2; once local runtime files expire or the server restarts without them, Project Details shows a friendly message while keeping status/error history intact.
- **No continuous external sync:** If a user modifies/deletes a project directly inside the Vercel or Render dashboard, OneClick Deploy does not auto-sync or import external deployments.
- **Phase 3 candidates:** Automated live-site health/uptime verification, persistent compressed build log storage (optional), custom domains, team workspaces, automatic redeployment, and AI auto-fix application.
