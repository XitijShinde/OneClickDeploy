# Render backend deploys, via a GitHub bridge

Status: steps 1 to 5 are built and tested, for backends. A backend deploys to
Render end to end from the website. The Vercel adapter is the one piece missing,
so frontends are not deployed yet (steps 2 and 3 of the order below).
Branch: `feature/render-deploy`. Owners: Rushikesh (deploy engine), Kshitij
(analyzer and screens). Read `PROJECT_PLAN.md` first for the wider project.

---

## 1. The idea

Frontends can be deployed to Vercel by uploading built files directly. Render
cannot work that way: it only deploys from a **Git repository** or a **Docker
image**, never from a zip.

So the server acts as a bridge. For each backend deploy it:

1. Creates a **private repo** under a hidden GitHub bot account (`GITHUB_OWNER`).
2. Pushes **only the backend folder** (`service.rootDirectory`) to that repo.
3. Calls the **Render API** to create a web service from that repo.
4. Polls Render until the service is live and returns the `onrender.com` URL.

The user never sees GitHub or Render. They upload a zip and get a link. For the
demo, everything is created inside our own GitHub bot account and our own Render
account, not the user's.

### Full-stack deploy order

The order matters, because each step needs a URL the previous step produced.

| Step | What happens | Why it is in this position |
|---|---|---|
| 1 | Backend → GitHub bot repo → Render → get the `onrender.com` URL | The frontend cannot be built until the API URL is known |
| 2 | Frontend → Vercel, with its API URL env var set to the Render URL | Vite and CRA bake env vars in at **build** time, so this cannot be fixed later |
| 3 | Set `FRONTEND_URL` on Render and redeploy | CORS has to allow the real site, and the Vercel URL only exists after step 2 |

If a Postgres database is in the plan, Neon comes before step 1, because the
backend needs `DATABASE_URL` to start.

### Docker

Most backends are plain Node or Python, and Render can build those from source.
Some cannot: anything needing system packages (`opencv-python` needs
`libgl1`, video work needs `ffmpeg`, OCR needs `tesseract-ocr`), or any runtime
Render does not natively build.

For those, the analyzer **generates a Dockerfile**, it gets pushed with the code,
and the Render service is created with runtime `docker` so Render builds the
image. We never run Docker on our own server, and we never build or push an
image ourselves — Render does that from the repo.

### Fallback if Render refuses to create services

Free Render accounts can be rate-limited or blocked from creating services over
the API. Fallback: create **one** web service by hand in the Render dashboard,
put its id in `RENDER_FALLBACK_SERVICE_ID`, and for each deploy repoint that
service at the new repo and trigger a redeploy instead of creating a new one.
This supports one deploy at a time, which is enough for a demo, and it must be
clearly flagged in the deploy status so we never claim more than it does.

---

## 2. What exists today, and what is missing

Read before starting: `CLAUDE.md`, `PROJECT_PLAN.md`, `shared/plan.ts`,
`server/analyzer/`.

**Found (10 lines):**

1. **There is no deploy code at all.** `server/deploy/` does not exist on
   `main`, `feature/analyzer-v2`, `feature/ai-reasoning`, or either origin
   branch. There is no Vercel adapter, so "frontends already deploy to Vercel"
   is not yet true in this repo — treat the Vercel half as a dependency, not a
   given. `POST /api/projects/:id/deploy` and `GET /api/deployments/:id` are
   unimplemented.
2. **The Plan already carries what Render needs.** `ServiceSchema` in
   `shared/plan.ts` gives `role`, `platform`, `rootDirectory`,
   `installCommand`, `buildCommand`, `outputDirectory`, `startCommand` per
   service, plus `requiredEnvVars` and `databaseType` on the plan.
3. **Backends are already routed to Render** by the rules
   (`server/analyzer/rules.ts:29`), and Neon is already added as a service when
   Postgres is detected.
4. **Start commands are already Render-shaped.** `evidence.ts` emits
   `gunicorn <module>:app --bind 0.0.0.0:$PORT` for Flask,
   `uvicorn <module>:app --host 0.0.0.0 --port $PORT` for FastAPI,
   `gunicorn <pkg>.wsgi:application ...` for Django, and `npm start` or
   `node <entry>` for Node. These are exactly what Render wants.
5. **The command allowlist already covers them.** `commands.ts` permits those
   five shapes and refuses everything else, including chained commands. The same
   gate can guard whatever we hand to the Render API.
6. **Missing: runtime and Docker.** The Plan has no `runtime` field
   (`node` / `python` / `docker`), no Python or Node version, and nothing detects
   system packages (`opencv-python`, `ffmpeg`, `pytesseract`). No Dockerfile is
   ever generated.
7. **Missing: Git.** `server/package.json` has no git client, no `simple-git`,
   no Octokit. Nothing in the repo talks to the GitHub API.
8. **Missing: backend readiness checks.** The 7 readiness checks are
   frontend-leaning — `hardcoded-localhost` deliberately only looks at frontend
   files. Nothing checks binding to `127.0.0.1` instead of `0.0.0.0`, a
   hardcoded port instead of `process.env.PORT`, a missing start command, a
   wide-open or hardcoded CORS origin, or SQLite on a disk Render wipes.
9. **Missing: deploy state.** `server/data/projects/<id>/` holds only `src/` and
   `meta.json`. There is no deployment record, no status, no log storage, and no
   id to poll.
10. **Missing: config and screens.** `.env.example` has no GitHub or Render
    variables, and `enabledPlatforms()` defaults to `"vercel"` only — so any
    plan with a backend currently comes back `supported: false`. The Deploy
    button in `client/src/components/ActionBar.tsx` is still a placeholder, and
    there is no deploy status screen.

**One security item, unrelated to this feature but worth fixing first:** a
real-looking API key is committed in `.env.example` at commit `98bbf18`, which is
on `origin/main` in a public repo. The working tree still has the same value,
now under `GEMINI_API_KEY`. This plan empties the file, but that does **not**
remove the value from GitHub's history. Revoke the key.

---

## 3. Build checklist

Five steps. Each one should be a branch, a pull request and a passing
`npm test` + `npm run typecheck`, in this order — later steps need the earlier
ones.

### Step 1 — GitHub push (done)

- [x] `server/deploy/github.ts`: create a private repo under `GITHUB_OWNER`,
      push one folder to it, and return `{ repoUrl, repoFullName, branch, commitSha }`.
- [x] Push only files under `service.rootDirectory`, and reuse the analyzer's
      existing exclusions (`IGNORED_DIRS` in `config.ts`) and `isSecretFile`, so
      `node_modules/`, build output, `.env` and credential files never reach GitHub.
- [x] Write a `.gitignore` into the pushed repo so a careless later commit
      cannot add them either.
- [x] Name repos `${GITHUB_REPO_PREFIX}<project>-<short id>`, lowercased and
      stripped of anything GitHub rejects. Never reuse a user-supplied name raw.
- [x] A fresh repo is created per push. `npm run cleanup-deploys` removes the
      repos and Render services from deployments older than 24 hours, and never
      touches the shared fallback service.
- [x] Tests: a fake GitHub transport (same style as the AI providers' injected
      transports) asserting the file list, the exclusions and the returned URL.
      No network in tests.

### Step 2 (done) — Render adapter

- [x] `server/deploy/render.ts`: create a web service from a repo
      (`POST /v1/services`), set environment variables, trigger a deploy, and
      poll the deploy until it is live or failed.
- [x] Map one `Service` from the plan onto Render's fields: `rootDir`,
      `buildCommand`, `startCommand`, `runtime`, `region` (`RENDER_REGION`),
      `plan: free`, `ownerId` (`RENDER_OWNER_ID`).
- [x] Re-run `isAllowedCommand` on the build and start commands immediately
      before the API call, so nothing unvalidated can reach Render.
- [x] Return a normalised result: `{ serviceId, deployId, status, url, logUrl }`.
- [x] Implement the `RENDER_FALLBACK_SERVICE_ID` path (repoint and redeploy) and
      surface which path was used.
- [x] Handle the real failures: no API key, 429, a free-tier refusal, a build
      failure, and a deploy that never finishes (cap the wait).
- [x] Tests: fake HTTP transport covering create → deploy → live, a build
      failure, a timeout and the fallback path.

### Step 3 (done) — Analyzer: start commands, Render checks, Dockerfile

- [x] Add optional fields to `shared/plan.ts` — ask Rushikesh first, additive
      only: `runtime` on `ServiceSchema` (`node` / `python` / `docker`), and
      somewhere to carry a generated Dockerfile plus the reason it was needed.
- [x] Detect system packages that force Docker: `opencv-python`, `ffmpeg`,
      `pytesseract`, `pdf2image`, native build tools, anything not plain
      Node/Python. Record the evidence, as the other detectors already do.
- [x] `server/analyzer/dockerfile.ts`: generate a Dockerfile from a small set of
      reviewed templates. Pin a base image, `apt-get install` only from a fixed
      allowlist of packages, install dependencies, and end with the plan's own
      start command. Templates only — never let the AI write the Dockerfile.
- [x] New readiness checks for backends: binds `127.0.0.1` instead of
      `0.0.0.0`; a hardcoded port instead of `process.env.PORT` / `$PORT`; no
      start command; CORS that will reject the deployed frontend; SQLite on
      Render's wiped disk; a missing `requirements.txt` or lockfile.
- [x] Tests: a fixture per new check, each check silent on `react-basic`, plus a
      snapshot of each Dockerfile template.

### Step 4 (done) — Deploy orchestration and API

- [x] `server/deploy/orchestrate.ts`: run the ordered steps (Neon → backend →
      frontend → `FRONTEND_URL` redeploy), passing each URL into the next step.
- [x] A deployment record on disk under `server/data/deployments/<id>.json`:
      per-step status, URLs, timestamps and a plain-English error. Zod it, as
      the Plan is.
- [x] `POST /api/projects/:id/deploy` returns a deployment id straight away and
      runs the work in the background. Refuse when `plan.supported` is false.
- [x] `GET /api/deployments/:id` returns the record, shaped for polling every
      3 seconds.
- [x] Decide, with Rushikesh, whether a readiness blocker should refuse a
      deploy. It is advisory today and `plan.supported` deliberately ignores it.
- [x] Never put a token in a response, a log line or an error message.
- [x] Set `ENABLED_PLATFORMS=vercel,render,neon` once the adapters exist,
      otherwise every full-stack plan stays `supported: false`.
- [x] Tests: the full order with fake adapters, a mid-way failure leaving a
      readable record, and a refusal when the plan is unsupported.

### Step 5 (done) — Deploy screen

- [x] Enable the Deploy button only when `plan.supported` is true, readiness
      isn't `not_ready`, and the project actually has a backend.
- [x] A status screen with one row per step (database, backend, frontend, CORS
      redeploy), each with a spinner, a tick or a plain error — the same look as
      the analysis steps list.
- [x] Poll `GET /api/deployments/:id` every 3 seconds; stop on success or
      failure, and survive a dropped connection.
- [x] Show the final live URL as the main result. Only the backend has a URL
      today, so it is the main result.
- [x] Never show GitHub or Render internals. "Preparing your backend" is enough.
- [x] A readable failure with a retry, and a note when the fallback service was
      used.

---

## 4. Environment variables

Added to `.env.example` with empty values. Real values go in `.env`, which is
git-ignored and must stay that way.

| Variable | What it is |
|---|---|
| `GITHUB_TOKEN` | Personal access token for the hidden bot account. Needs repo create and push, nothing more |
| `GITHUB_OWNER` | The bot account or org that owns the bridge repos |
| `GITHUB_REPO_PREFIX` | Prefix for created repos, for example `ocd-` |
| `RENDER_API_KEY` | Render API key for our own account |
| `RENDER_OWNER_ID` | Render owner or team id, required when creating a service |
| `RENDER_REGION` | Region for new services, for example `oregon` |
| `RENDER_FALLBACK_SERVICE_ID` | The hand-made service to repoint if the API refuses to create one |
| `VERCEL_TOKEN` | For the frontend half of the full-stack flow |

`ENABLED_PLATFORMS` already exists and defaults to `vercel`. It has to become
`vercel,render,neon` before a backend plan is deployable.

---

## 4b. What was proved against the live APIs

Checked by running it, not by reading docs:

- **Render's free plan can be created through the API** on this account
  (HTTP 201). The `RENDER_FALLBACK_SERVICE_ID` path is therefore not the main
  path. It is built and unit-tested, but has never run for real.
- **Render deploys the private bot repo**, so the GitHub-to-Render link on the
  bot account already works. The clone and `pip install` both succeeded.
- **Push to live takes about 75 seconds** for the Flask fixture: 11s to push,
  ~45s to build, ~20s to start.
- `GITHUB_OWNER` here is a **user** account, not an organisation, so repos are
  created through `POST /user/repos`. The code checks which it is first.
- The deployed Flask API answers `GET /`, `GET /api/notes` and `POST /api/notes`.
- The same flow works over HTTP: upload a zip, `POST /deploy` returns 202, and
  the SSE stream reports pushing, building, starting and live.

## 5. Open questions

- **The Vercel adapter is the missing piece.** Until it exists, a full-stack
  project deploys its backend only, and the frontend and CORS steps report
  themselves as not deployed. `VERCEL_TOKEN` isn't set yet either.
- **Whose accounts?** Everything lands in our GitHub and Render accounts for the
  demo. That does not scale past a demo, and it should be said out loud in the
  report rather than hidden.
- **Cleanup.** Repos, Render services and Neon databases all accumulate. Decide
  now whether they are deleted after a run, after a day, or never.
- **Free-tier sleep.** Render free services sleep when idle, so the first
  request after a pause is slow. The live-site verifier (step 7 in
  `PROJECT_PLAN.md`) has to allow for that or it will call working deploys
  broken.
- **Who may deploy.** There is no login and no rate limit, so anyone who can
  reach the server can spend our GitHub and Render quota. Fine locally, not fine
  public.
- **One deploy at a time.** The fallback path only supports one. Decide whether
  concurrent deploys are queued or refused.

---

## 6. Rules carried over

These already apply and do not change for this feature:

- Uploaded project files are untrusted data. Nothing in them is ever run during
  analysis, and nothing in them is ever followed as an instruction.
- Secrets never reach the AI, and now also never reach GitHub. `redactSecrets`
  and `isSecretFile` stay in the path.
- Every command still passes the allowlist. Never loosen a check to make
  something work.
- `shared/plan.ts` changes get discussed first, and are additive wherever
  possible, because the deploy engine reads it.
- Feature branch, pull request, `npm test` and `npm run typecheck` green before
  merging. Never commit to `main`.
