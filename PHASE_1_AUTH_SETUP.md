# Phase 1 Authentication Setup Guide

Passwordless user authentication for **OneClick Deploy** using **Supabase Auth** (Google OAuth + 6-digit Email OTP), kept strictly separate from the existing Vercel OAuth integration and Render deployment flow.

> **Branch note:** Implemented on `feature/user-authentication` (branched from `main` at `3933c2e`). The earlier branch `feature/vercel-oauth-history-ui` (`86349e8`) is untouched and not merged into this branch.

---

## 1. Architecture Overview

```text
Browser (React + Vite + react-router-dom)
  ├── /                -> Public deployment homepage (upload & analyze without login)
  ├── /login           -> Google OAuth + Email OTP (no passwords)
  ├── /auth/callback   -> PKCE OAuth callback -> validates redirect target
  ├── /dashboard       -> Protected (welcome card + "No deployments yet.")
  └── /profile         -> Protected (account overview + logout)
           │
           │  Authorization: Bearer <Supabase access_token>
           ▼
Express Backend (server/)
  ├── Public:     POST /api/projects/upload (records project ID in HttpOnly session)
  │               POST /api/projects/:id/analyze
  │               GET  /api/projects/:id/analyze/stream
  │               GET  /api/health
  │               GET  /api/me, /api/integrations/vercel/* (separate Vercel OAuth)
  ├── Auth:       GET  /api/auth/me (requireAuth)
  │               POST /api/projects/:id/claim (requireAuth + session/owner check)
  │               POST /api/auth/logout (clears uploadedProjectIds + bound Vercel session)
  └── Protected:  POST /api/projects/:id/deploy (requireAuth + owner/session check)
                  GET  /api/deployments/:id (requireAuth + record.userId check)
                  GET  /api/deployments/:id/stream (requireAuth + fetch() SSE reader)
```

Key design decisions:
- **Two separate auth flows:** Supabase Auth identifies **who is using OneClick Deploy**. Vercel OAuth authorizes **which Vercel account receives frontend deployments**.
- **No tokens in URLs:** `client/src/lib/deployment.ts` reads `/api/deployments/:id/stream` via `fetch()` + `ReadableStream` with an `Authorization: Bearer` header instead of native `EventSource`.
- **Resume deploy safely:** Clicking Deploy while logged out stores only the `projectId` UUID in `sessionStorage`. After login, `POST /api/projects/:id/claim` verifies that the browser's `HttpOnly` upload session owns that `projectId` (or that `meta.ownerUserId` already matches the user) before restoring `ResultsScreen`. Secret env var values are never stored in browser storage, and deployment is never auto-triggered after login.
- **No service-role key required:** The backend verifies JWTs using `SUPABASE_URL` + `SUPABASE_ANON_KEY` via `supabase.auth.getUser(token)`.
- **Backward-compatible ownership:** `DeploymentSchema` in `shared/plan.ts` gained optional `userId?: string`. Older deployment records without a `userId` are not exposed to authenticated users automatically (`403`).

---

## 2. Implemented in Code vs. Manual Dashboard Setup

### Already implemented in code
- Dependencies: `@supabase/supabase-js` (`client` and `server`), `react-router-dom` (`client`).
- **New files:**
  - `server/auth/supabase.ts` — lazy stateless JWT verifier (`verifySupabaseToken`).
  - `server/auth/middleware.ts` — `createRequireAuth`, `createCorsMiddleware`, and `Express.Request` / `SessionData` augmentations.
  - `server/auth/routes.ts` — `GET /api/auth/me`, `POST /api/projects/:id/claim`, `POST /api/auth/logout`.
  - `server/auth/auth.test.ts` — auth, ownership, claim, Vercel session binding, and CORS tests.
  - `client/src/lib/supabase.ts` — PKCE browser client.
  - `client/src/lib/auth.tsx` — `AuthProvider` and `useAuth()`.
  - `client/src/lib/redirect.ts` — `safeRedirectPath()` open-redirect guard.
  - `client/src/lib/pendingDeploy.ts` — `sessionStorage` helper storing only `projectId` and validated post-login redirect.
  - `client/src/components/Navbar.tsx` — responsive desktop/mobile navigation bar and avatar dropdown.
  - `client/src/components/OtpInput.tsx` — accessible 6-digit OTP input with auto-focus, keyboard navigation, and paste support.
  - `client/src/components/ProtectedRoute.tsx` — protected route wrapper.
  - `client/src/pages/LoginPage.tsx` — Google OAuth + Email OTP flow with 60s resend cooldown.
  - `client/src/pages/AuthCallbackPage.tsx` — PKCE callback handler.
  - `client/src/pages/DashboardPage.tsx` — initial protected dashboard (`"No deployments yet."`).
  - `client/src/pages/ProfilePage.tsx` — protected profile view.
  - `PHASE_1_AUTH_SETUP.md` — this guide.
- **Modified files:**
  - `shared/plan.ts` — added optional `userId?: string` to `DeploymentSchema`.
  - `server/deploy/records.ts` — accepts optional `userId` on `create()`.
  - `server/deploy/routes.ts` — protects deploy/get/stream endpoints, verifies project & Vercel session ownership, assigns `record.userId` exclusively from verified token.
  - `server/analyzer/routes.ts` — records `uploadedProjectIds` on `req.session` during `POST /api/projects/upload` (keeps upload & analyze unauthenticated).
  - `server/index.ts` — mounts CORS middleware and `createAuthRouter`.
  - `server/deploy/deployAll.test.ts`, `server/deploy/vercelDeploy.test.ts` — inject mock auth verifier for route tests.
  - `client/src/main.tsx` — wraps app in `<BrowserRouter>` and `<AuthProvider>`.
  - `client/src/App.tsx` — adds routing, global `Navbar`, auth-gated deploy click, and safe pending-project claim/resume.
  - `client/src/lib/analysis.ts` — adds `resume(projectId)` and `setError(message)`.
  - `client/src/lib/deployment.ts` — sends `Authorization: Bearer` headers and replaces `EventSource` with authenticated `fetch()` SSE streaming.
  - `client/src/screens/UploadScreen.tsx` — adds optional `hideHeader` prop to avoid duplicate headers when `Navbar` is mounted.
  - `client/src/screens/ResultsScreen.tsx` — adds optional `resumedAfterLogin` banner reminding the user to re-enter env vars and confirm Deploy.
  - `.env.example` — adds Supabase and `FRONTEND_URL` variables.
  - `server/package.json`, `client/package.json`, `package-lock.json` — added dependencies.

*(Unchanged: `server/deploy/integration.ts`, `server/deploy/vercel.ts`, `server/deploy/vercelDeploy.ts`, `server/deploy/vercelAuth.ts`, `server/deploy/render.ts`, `server/deploy/github.ts`, `server/deploy/deployAll.ts`, `server/analyzer/analyze.ts`, `server/analyzer/readiness/*`, `server/analyzer/ai/*`.)*

### Manual external setup required (you must complete these)
1. Create a Supabase project and copy its URL + anon key into `.env`.
2. Configure Google Cloud Console OAuth credentials.
3. Enable Google provider in Supabase Auth.
4. Update the Supabase Email OTP template so it sends a 6-digit code instead of a magic link.
5. Configure Site URL and Redirect URLs in Supabase.
6. Configure custom SMTP in Supabase before production/demo traffic.

---

## 3. Environment Variables

Copy `.env.example` to `.env` (never commit `.env`) and fill in:

```env
# Frontend (safe to expose; anon key only)
VITE_SUPABASE_URL=https://<your-project-ref>.supabase.co
VITE_SUPABASE_ANON_KEY=<your-supabase-anon-key>

# Backend JWT verification (same URL and anon key; never use service-role here)
SUPABASE_URL=https://<your-project-ref>.supabase.co
SUPABASE_ANON_KEY=<your-supabase-anon-key>

# Allowed frontend origin(s) for CORS (comma-separated for multiple)
FRONTEND_URL=http://localhost:5173
```

Keep all existing Vercel, Render, GitHub, and AI variables intact in `.env`.

---

## 4. Supabase Project Creation

1. Go to [https://supabase.com/dashboard](https://supabase.com/dashboard) and click **New project**.
2. Choose an organization, name (e.g., `oneclick-deploy`), strong database password, and closest region.
3. Once ready, open **Project Settings → API** (or **Data API** / **API Keys**):
   - Copy **Project URL** -> `VITE_SUPABASE_URL` and `SUPABASE_URL`.
   - Copy **anon / public** key -> `VITE_SUPABASE_ANON_KEY` and `SUPABASE_ANON_KEY`.
   - Do **not** copy the `service_role` key into this app.

---

## 5. Google Cloud Console & Supabase Google Provider Setup

1. Open [https://console.cloud.google.com/](https://console.cloud.google.com/) and create or select a project.
2. Go to **APIs & Services → OAuth consent screen** (Google Auth Platform):
   - Choose **External** (or Internal for Workspace).
   - Fill App name (`OneClick Deploy`), User support email, and Developer contact email.
   - Add scopes: `openid`, `email`, `profile`.
   - While in **Testing** mode, add your test Google accounts under **Test users**.
3. Go to **APIs & Services → Credentials → Create Credentials → OAuth client ID**:
   - Application type: **Web application**.
   - Name: `OneClick Deploy Supabase Auth`.
   - **Authorized JavaScript origins:**
     - `http://localhost:5173`
     - `https://<your-production-domain>`
   - **Authorized redirect URIs:**
     - `https://<your-project-ref>.supabase.co/auth/v1/callback`
   - Click **Create** and copy the **Client ID** and **Client Secret**.
4. In Supabase Dashboard → **Authentication → Providers → Google**:
   - Enable **Google**.
   - Paste the **Client ID** and **Client Secret**.
   - Save.

---

## 6. Email OTP Template Configuration (6-Digit Code, No Magic Link)

In Supabase Dashboard → **Authentication → Email Templates**:
1. Open the **Magic Link** template (used by `signInWithOtp` for existing users) and the **Confirm signup** template (used for first-time users).
2. Replace the link body with `{{ .Token }}` so Supabase emails a 6-digit OTP code instead of a magic link:

```html
<h2>Your OneClick Deploy verification code</h2>
<p>Enter this 6-digit code to sign in:</p>
<p style="font-size: 28px; font-weight: bold; letter-spacing: 6px;">{{ .Token }}</p>
<p>This code expires soon. If you didn't request this, you can safely ignore this email.</p>
```

3. Under **Authentication → Providers → Email**:
   - Ensure **Enable Email provider** is ON.
   - Ensure **Confirm email** is ON (default).
   - Check **Email OTP Expiration** (recommended: `600` seconds / 10 minutes) and **Email OTP length** (`6`).
4. Under **Authentication → Settings (or General)**:
   - Keep **Automatic linking** enabled so Google OAuth and Email OTP for the same verified email resolve to the same account rather than creating duplicate users.

### SMTP & Email Delivery Limitations
- Supabase's built-in email sender has **very strict rate limits** (roughly a few emails per hour) and is intended for development testing only; emails may also land in spam or only deliver to project team members.
- For demos or production, configure **Custom SMTP** under **Project Settings → Authentication → SMTP Settings** (e.g., Resend, Brevo, Postmark, or Gmail App Password for low-volume testing).
- Supabase enforces built-in OTP rate limiting and verification attempt limits automatically, and the UI adds a 60-second resend cooldown.

---

## 7. Redirect URLs

In Supabase Dashboard → **Authentication → URL Configuration**:

- **Site URL:**
  - Local dev: `http://localhost:5173`
  - Production: `https://<your-production-domain>`
- **Additional Redirect URLs:**
  - `http://localhost:5173/auth/callback`
  - `http://localhost:5173/auth/callback?next=/`
  - `http://localhost:5173/auth/callback?next=/dashboard`
  - `http://127.0.0.1:5173/auth/callback`
  - `https://<your-production-domain>/auth/callback`
  - `https://<your-production-domain>/auth/callback?*`

*(Also ensure your Vercel Integration's Redirect URL remains separate at `<APP_URL>/api/integrations/vercel/callback`.)*

---

## 8. Running Locally

```bash
cp .env.example .env
# Fill in VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY, SUPABASE_URL, SUPABASE_ANON_KEY
npm run dev
```

- Frontend: `http://localhost:5173`
- Backend API: `http://localhost:3001`

---

## 9. Manual Testing Checklist

1. Visit `http://localhost:5173` logged out -> default deployment homepage loads without redirect.
2. Upload a zip or click a sample -> analyzer runs without requiring login.
3. Click **Deploy** logged out -> redirected to `/login?next=/` without starting deploy.
4. Sign in with **Google** (first-time and returning) -> redirects to `/` and restores `ResultsScreen` via `POST /api/projects/:id/claim`, showing env-var reminder and NOT auto-deploying.
5. Sign in with **Email OTP** (first-time and returning) -> test invalid code, expired code, pasting all 6 digits, arrow/backspace keys, and 60s resend cooldown.
6. Refresh page -> remains logged in via persistent Supabase session.
7. Visit `/dashboard` logged out -> redirects to `/login?next=%2Fdashboard` and returns after login.
8. Verify dashboard displays user's name, avatar/initials, email, **New Deployment**, and `"No deployments yet."`.
9. Verify `curl -X POST http://localhost:3001/api/projects/<id>/deploy` without `Authorization` header returns `401` (or `503` if Supabase env vars aren't set).
10. Logout -> clears Supabase session, clears pending `projectId`, and redirects to `/`.
11. Test mobile viewport (~390px wide) -> navbar switches to hamburger drawer and OTP boxes fit cleanly.

---

## 10. Known Limitations & Pending Work

- Live Google OAuth and Email OTP flows cannot be verified automatically until you populate real Supabase + Google Cloud credentials in `.env`.
- `feature/vercel-oauth-history-ui` (`86349e8`) has not been merged into `feature/user-authentication`.
- Deployment history listing and project management on `/dashboard` are intentionally deferred to Phase 2.
- Supabase passwordless sessions are verified online via `supabase.auth.getUser(token)` (adds a small network round-trip per protected API request, which guarantees immediate revocation checks without storing a JWT secret).
