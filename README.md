# One-Click Deploy

Upload a project zip. The analyzer works out what the project is, explains it,
checks whether it will survive being deployed, recommends where each part should
run, and then deploys the backend for you.

It uses deterministic rules first, so a clear project costs no AI tokens. The AI
is only asked when the rules are unsure, or to write the plain-English
explanations.

## What works today

- **Detection**: static HTML, Vite, React (Vite and CRA), Next.js, Express and
  other Node backends, Flask, FastAPI, Django, and Postgres, MongoDB, MySQL and
  SQLite.
- **Deploy readiness**: 13 checks over the uploaded code for things that work on
  your machine and break once hosted (hardcoded localhost, a fixed port, CORS
  pinned to localhost, a missing production server, data written to a disk that
  gets wiped, and more). Each finding has a file, a line, a fix and a
  plain-English explanation. No AI, no tokens.
- **Live analysis**: the results page fills in as the work happens, over
  Server-Sent Events.
- **Backend deploys**: one click copies the backend into a private GitHub
  repository, builds it on Render's free plan, and gives you a live
  `onrender.com` URL. A backend that needs system packages (OpenCV, Tesseract,
  ffmpeg) gets a generated Dockerfile.

Not done yet: frontends are **not** deployed, so a full-stack project deploys
its backend only. Databases are not created either, so `DATABASE_URL` has to be
set by hand. See `RENDER_PLAN.md` for what is left.

## Setup

1. Install Node.js 22 or newer.
2. Run `npm install`.
3. Copy `.env.example` to `.env`.
4. Add a free `GEMINI_API_KEY` from https://aistudio.google.com/apikey. The
   analysis and readiness checks work without it; only the written explanations
   need it. Set `LLM_PROVIDER=anthropic` with `ANTHROPIC_API_KEY` to use Claude
   instead.

Deploying needs more: a GitHub account to hold the bridge repositories
(`GITHUB_TOKEN`, `GITHUB_OWNER`) and a Render account (`RENDER_API_KEY`,
`RENDER_OWNER_ID`). Everything is created under those accounts, not the user's.
`.env.example` says what each one is for. Without them, analysis still works and
Deploy stays switched off.

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | website on http://localhost:5173, API on port 3001 |
| `npm test` | run the test suite |
| `npm run typecheck` | type-check both workspaces |
| `npm run build` | build the website |
| `npm run analyze -- <folder or zip>` | analyze from the terminal. `--ai` always asks the AI |
| `npm run push-test -- <folder>` | one real push to the GitHub bot account |
| `npm run render-test -- <folder>` | one real deploy, printing every stage |
| `npm run cleanup-deploys` | delete the repos and services from deploys older than 24h |

Try it: `npm run render-test -- test-projects/backend-flask` deploys a small
Flask API and prints its live URL.

## API

| Route | What it does |
|---|---|
| `POST /api/projects/upload` | send a zip in the `file` field, returns `{ projectId }` |
| `POST /api/projects/:id/analyze` | returns the plan. `?ai=always` always asks the AI |
| `GET /api/projects/:id/analyze/stream` | the same analysis as Server-Sent Events |
| `POST /api/projects/:id/deploy` | starts a deployment, returns `{ deploymentId }` |
| `GET /api/deployments/:id` | the deployment record |
| `GET /api/deployments/:id/stream` | the deployment's progress as it happens |

The plan and deployment formats are in `shared/plan.ts`.

## Safety rules the code keeps

- Uploaded project files are treated as untrusted data. Nothing in them is ever
  run, and nothing in them is followed as an instruction.
- `.env` files, keys and credential files are never sent to an AI and never
  pushed to GitHub.
- Every command that reaches a hosting platform passes an allowlist. Generated
  Dockerfiles come from templates with a fixed package allowlist, never from the
  AI.
- Every AI answer is checked against a Zod schema, and any file path it invents
  is dropped.

## Where things are

| Path | What's in it |
|---|---|
| `client/` | the website |
| `server/analyzer/` | extract, scan, detect, explain, readiness |
| `server/deploy/` | the GitHub bridge, the Render adapter, deploy orchestration |
| `shared/plan.ts` | the plan format, shared by both sides |
| `test-projects/` | small sample projects the tests run against |
| `PROJECT_PLAN.md` | the goal, architecture and roadmap |
| `RENDER_PLAN.md` | how deploying works and what is still missing |
| `LEARNING.md` | plain-English notes on how each layer works |
