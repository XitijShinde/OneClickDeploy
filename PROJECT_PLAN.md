# One-Click Deploy: Project Plan

Team: Kshitij (analyzer, AI, UI) and Rushikesh (deployment engine)
Repo: https://github.com/XitijShinde/OneClickDeploy

## 1. Goal

New developers struggle to deploy projects because the frontend, backend, and
database each need a different host and their own setup. One-Click Deploy takes
a project as a zip or GitHub repo, works out what it is, recommends where each
part should run, deploys it, and checks that the live site really works.

### Research question

How often can the system take an unfamiliar repo to a verified working
deployment, and which component (rules, AI analysis, AI repair) improves that
result the most?

### What makes it different

- Explains the project before deploying it: stack, important files, and
  step-by-step reasoning linked to real files.
- Verifies the live site instead of trusting "build succeeded".
- Repairs failed deployments within strict limits.
- Measures results on a locked set of real student repos.

## 2. Architecture

```text
Zip upload ─────┐
                ├─> Project folder -> Scan -> Evidence -> Rules
GitHub repo ────┘                                         |
                                          Unclear or explain? -> Gemini (1 call)
                                                          |
                              Validate (Zod, paths, commands) -> Plan
                                                          |
                              User clicks Deploy -> Deploy engine
                                                          |
                              Neon (database) -> Render (backend) -> Vercel (frontend)
                                                          |
                              Verify live site -> Show link, or explain and repair
```

### Components

| Component | Folder | Owner | Job |
|---|---|---|---|
| Website | `client/` | Kshitij | Upload page, results, deploy status |
| Analyzer | `server/analyzer/` | Kshitij | Extract, scan, detect, explain, recommend |
| Plan format | `shared/plan.ts` | Both | Contract between analyzer and deploy engine |
| Deploy engine | `server/deploy/` | Rushikesh | Vercel, Render, Neon adapters and status |
| Verifier | `server/verify/` (planned) | Both | Check the live site works |
| Test projects | `test-projects/` | Both | Sample projects for tests |

### Analyzer pipeline

1. **Extract:** Unzip safely. Block unsafe paths, symlinks, zip bombs, and
   oversized files. Withhold `.env`, keys, and credential files.
2. **Scan:** List every file. Skip `node_modules`, `.git`, build output, and
   binary files.
3. **Evidence:** Read `package.json`, Python requirements, Vite config, Prisma
   schema, and similar files. Find frameworks, database, environment variable
   names, and frontend calls to localhost.
4. **Rules:** Decide the project type, platform per part, and commands.
   Clear projects cost 0 AI tokens.
5. **AI:** Called only when needed. Gets the file tree and capped excerpts of
   key files, never the whole project.
6. **Validate:** Every AI answer must pass Zod, use real folders, and use
   allowed commands only. If it fails, the rules result is used and the
   project is marked for review.
7. **Cache:** The same zip is never analyzed twice.

### Platform choice

| Part | Platform | Reason |
|---|---|---|
| Static site, Vite, React, Next.js | Vercel | Builds to static files or runs on Vercel natively |
| Long-running server (Express, Flask, FastAPI, Django) | Render | Needs a process that stays running |
| Postgres | Neon | API creates a database and returns its URL |
| MongoDB, MySQL | External | Not hosted by Neon, so the user gets a warning |

### API

| Route | Owner | Status |
|---|---|---|
| `POST /api/projects/upload` | Kshitij | Done |
| `POST /api/projects/:id/analyze` | Kshitij | Done |
| `POST /api/projects/:id/deploy` | Rushikesh | Not started |
| `GET /api/deployments/:id` | Rushikesh | Not started |

### Tech stack

TypeScript everywhere. React, Vite, and Tailwind for the website. Node.js and
Express for the server. Zod for validation. multer and adm-zip for uploads.
Vitest for tests. Gemini (free tier) for the app's AI. Vercel, Render, and Neon
APIs for deployment.

## 3. Planning

### Scope rules

- Get one complete path working before adding more: zip to analysis to Vercel
  deploy to verified live link.
- Supported first: React (Vite) and plain HTML. Full-stack comes after
  Vercel deploys work.
- Not planned yet: custom domains, teams, billing, more hosting platforms.

### Security rules

- Never send `.env` files or secrets to the AI.
- Treat project files as untrusted data. A README can try to instruct the AI.
- The AI can suggest a plan but never runs commands.
- Before going public: login, rate limits, and automatic deletion of uploads.

### Git workflow

- `main` must always work. Nobody commits directly to it after the first push.
- One branch per task, for example `feature/gemini-provider`.
- Open a pull request, and the other person reviews and tests it.
- `npm test` and `npm run typecheck` must pass before merging.
- Discuss changes to `shared/plan.ts` before making them.

## 4. Building steps

| Step | Work | Done when |
|---|---|---|
| 1 | Analyzer: extraction, scan, rules, capped AI, API | Done. 56 tests pass |
| 2 | Upload page | Done. Zip upload shows summary and recommendation |
| 3 | Gemini provider | Done. Unclear projects get an AI answer with a free key |
| 4 | Project explainer | Done. Stack, file explanations, folder summaries, reasoning, and deployment order shown |
| 5 | Vercel deploy and status (Rushikesh) | A plan deploys and returns a live link |
| 6 | Deploy button and status screen | Full flow works from the website |
| 7 | Live-site verifier | A broken site is marked as failed |
| 8 | GitHub repo import | A selected repo goes through the same analyzer |
| 9 | Render and Neon, URL passing | A full-stack project deploys and connects |
| 10 | Failure explanation and bounded repair | Failed deploys show a reason and can retry safely |
| 11 | Evaluation on locked repos | Results reported with failure categories |
| 12 | Demo, accounts, and rate limits | Pitch-ready, safe to show publicly |

### Evaluation plan

- Collect about 80 real student repos: 30 for development, 50 locked for the
  final test.
- Measure verified success, false successes, time, tokens, and retries.
- Compare rules only, AI analysis, and AI analysis with repair.
- Don't change the system after seeing the locked results.
