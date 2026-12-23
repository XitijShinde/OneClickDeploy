# One-Click Deploy: read-only capability and security review

Reviewed on 2026-12-22, against commit `81559d7` plus the local working tree. No code was changed. Every claim cites a file and line or function. "NOT FOUND" means I searched and found no code for it.

---

## Update, 2026-12-22: what branch `feature/ai-ml-support` changed

The review below describes commit `81559d7`. On this branch the following are now
true (tests in `server/analyzer/aiml.test.ts`; 295 pass, 1 skipped):

**Fixed from this review**
- Section 0: `test-projects/` was restored, and the suite runs again.
- Flask app factories: the start command is now `gunicorn 'app:create_app()' --bind 0.0.0.0:$PORT`, which the allowlist accepts (`evidence.ts`, `commands.ts`).
- The unreachable size checks: the unzip limit is 95 MB (`config.ts` `fileBytes`), matching the push limit, so the large-model warning can fire.
- "Live" with no answer: a site that doesn't answer below 500 within 90 s is now a failed deploy (`render.ts` `deployToRender`).
- Hardcoded keys: `hardcoded-secret` finds OpenAI, Anthropic, Google, Groq, Hugging Face, GitHub, AWS and Slack keys, masked in the finding.
- Public frontend keys: `browser-ai-key` blocks a `VITE_`/`NEXT_PUBLIC_` AI key or an AI SDK in website code, and the env tab labels each setting public or server-only.
- AI answers could set `runtime`, `dockerfile` and similar fields: `fromAi` in `ai/recommend.ts` now strips them.

- Database files: `.sqlite3` and `.sql` dumps could be read by the AI. All database files and dumps are now kept out of every AI request (`isDataFile`), and `database-file` warns when one with data is in the upload.
- A missing `DATABASE_URL` no longer reaches Render: for Postgres, MongoDB and MySQL, the connection settings are required before Deploy.

**Matrix rows that changed**

| Type | Was | Now | Evidence |
|---|---|---|---|
| Flask (app factory) | PARTIAL | YES (code) | quoted factory command, test in `aiml.test.ts` |
| LLM chatbots behind a backend | PARTIAL | YES, live-verified (Groq, Flask) | `aiStack.ts`; key required before Deploy; `llm-auth` and `llm-quota` log rules |
| Frontend-only chatbot | PARTIAL, silent leak | Blocked with a fix | `browser-ai-key`, `hardcoded-secret` |
| RAG with hosted store or committed FAISS index | PARTIAL | YES (code) | implicit `OPENAI_API_KEY`; `vector-store-disk` stays quiet for `load_local` |
| RAG saving Chroma/FAISS to disk | PARTIAL | Warned | `vector-store-disk`; `chroma-sqlite` log rule |
| ML inference with a small model file | PARTIAL | YES, live-verified (scikit-learn) | 95 MB limit; `model-file-missing` log rule; 20-minute build |
| torch / TensorFlow / Transformers | PARTIAL | Warned before deploy, still likely to run out of memory | `heavy-ml`, per-library fix |
| Ollama | NO | Blocked with an explanation | `heavy-ml` |
| Streamlit | NO | YES, live-verified | detected in `evidence.ts`; allowlisted start command |
| Gradio | NO | YES when launched on 0.0.0.0 and $PORT; blocked otherwise | `gradio-port`, `gradio-local` log rule |
| Projects with render.yaml | not read | Read within our rules; free web service only | `blueprint.ts` |
| PostgreSQL / MongoDB / MySQL | PARTIAL | PARTIAL, but the address is required before Deploy | `databaseSettings` in `rules.ts`; still no Neon creation or migrations |
| SQLite file shipped with data | PARTIAL, silent | Warned by name and size; contents never sent to AI | `database-file`, `isDataFile` |
| Multi-agent, own Dockerfile, workers, cron, WAHA, webcam | NO | Still NO. Workers and cron in render.yaml are explained, not created | `blueprint.ts` notes |

**Still true from this review:** no Neon provisioning, no login, no per-project deploy lock, CORS relies on `FRONTEND_URL`, monorepos with shared packages, and Gemini still sees redacted code on every upload.

---

## 0. Read this first: the working tree is missing `test-projects/`

`git status` shows **104 deleted files**, and every one is under `test-projects/`. The folder no longer exists on disk. The files are still in the last commit (`git ls-files test-projects` lists 104).

Most readiness, analyzer and stream tests load fixtures from that folder (`server/analyzer/readiness/readiness.test.ts`, line 11: `path.resolve(..., "../../../test-projects")`). The browser samples also load from it (`client/src/lib/samples.ts`, using `import.meta.glob("../../../test-projects/...")`). So, as the folder stands now:
- `npm test` will very likely fail. I didn't run it, because this review is read-only.
- The "Try one" sample buttons will produce empty zips.
- The `npm run build` output may lose the samples.

**Before the presentation, run `git restore test-projects`,** then run `npm test` again.

---

## 1. Executive summary

1. The core flow is real and well built. Zip upload → rule-based analysis → 13 readiness checks → backend to Render through a private GitHub repo → frontend to Vercel → CORS wiring → plain-language logs → layered failure diagnosis.
2. It reliably handles **plain web apps**: static HTML, React/Vite/CRA, Express, Flask, FastAPI and Django, alone or as a client/server pair.
3. It does **not** handle AI/ML-heavy apps as a category. There's no detection of LLM SDKs, vector stores, torch or tensorflow, Streamlit, Gradio, workers or WebSockets.
4. Secrets handling is **mostly good**:
   - `.env` files are never written to disk, pushed or sent to the AI.
   - Typed values are redacted from logs and never saved in deploy records.
5. The real secrets gaps:
   - **No hardcoded-key detection.** Keys pasted into source code reach the bot's GitHub repo, and for frontends, a public Vercel bundle.
   - **No warning that `VITE_`/`NEXT_PUBLIC_` values are public.**
   - Withheld credential files (such as `serviceAccount.json`) can never reach the server.
6. Every upload sends up to ~24 KB of redacted code to Gemini when a key is set, and this has nothing to do with whether the rules are unsure.
7. Concrete bugs found:
   - **Flask app-factory projects fail at deploy**, because the start command is rejected by our own allowlist.
   - The 95 MB and model-size checks can **never fire**, because extraction already rejects files over 50 MB.
   - "Live" is reported even when the site never answers.
8. CORS wiring only works if the backend reads exactly `FRONTEND_URL`. Nothing checks this.
9. Postgres is "recommended to Neon", but there's no Neon code. The user must paste `DATABASE_URL`.
10. There's no login, no per-project deploy lock, and no automatic cleanup of bridge repos or Render services.

---

## 2. Architecture (short)

| Step | Module | Evidence |
|---|---|---|
| Upload (100 MB, 1 file) | `server/analyzer/routes.ts` `POST /projects/upload` | multer `limits.fileSize: LIMITS.uploadBytes` (`routes.ts`); `config.ts:2` |
| Safe extraction | `server/analyzer/extract.ts` `extractZip` | zip-slip check `:15-17`, `:65`; symlinks `:39`; secret files withheld `:41-43` |
| Scan | `server/analyzer/scan.ts` `scanProject` | skips `IGNORED_DIRS` and `isSecretFile` `:28` |
| Detect stack (rules) | `server/analyzer/evidence.ts` `collectEvidence` | `package.json` `:54-113`; `requirements.txt`/`pyproject.toml` `:154-218`; DB `:220-248`; env names `:273-313` |
| Choose platforms (rules) | `server/analyzer/rules.ts` `decideWithRules` | frontend → vercel, backend → render `:32`; postgres → neon `:69-79` |
| AI fallback (only if rules unsure) | `server/analyzer/ai/recommend.ts` `askAi` | called from `analyze.ts:92`; Zod `:106`; `validateService` `:111` |
| Readiness (13 checks, no AI) | `server/analyzer/readiness/checks/*` | score `verdict.ts` |
| Streamed explanation + enrichment (AI, each upload) | `server/analyzer/stream.ts:81-127`, `ai/summarize.ts`, `ai/enrich.ts` | up to `LIMITS.aiCallsPerUpload` = 2 |
| Deploy request | `server/deploy/routes.ts` `POST /projects/:id/deploy` | plan re-derived on the server `:64`; blocked if unsupported/not ready `:70-77` |
| Backend → GitHub bridge | `server/deploy/github.ts` `pushProjectToGitHub` | private repo `:208`; blobs → tree → commit → ref `:293-333` |
| Backend → Render | `server/deploy/render.ts` `deployToRender` | `web_service`, `plan: "free"` in `serviceBody` `:151-180` |
| Frontend → Vercel | `server/deploy/vercelDeploy.ts` `deployToVercel` | files `:71`; `/v13/deployments` `vercel.ts:270` |
| CORS wiring | `server/deploy/deployAll.ts` `allowFrontend` | sets `FRONTEND_URL` and redeploys `:288-289` |
| Logs | `deploy/logs/render.ts`, `logs/vercel.ts`, `logs/clean.ts`, `logs/stages.ts` | redaction `clean.ts:22-29` |
| Failure diagnosis | `deploy/logs/diagnose.ts` `diagnoseFailure` | rules → one AI call → fallback |

### External services and how each authenticates

| Service | Auth | Evidence |
|---|---|---|
| GitHub (bot account) | `GITHUB_TOKEN` as `Bearer` | `github.ts:64`, `:140` |
| Render | `RENDER_API_KEY`, `RENDER_OWNER_ID` | `render.ts` `settings()` `:70+` |
| Vercel | (1) pasted token, (2) visitor's OAuth integration token, (3) server `VERCEL_TOKEN` only if `ALLOW_DEV_VERCEL_TOKEN=true` | `vercelAuth.ts:26-45` |
| Gemini (default LLM) | `GEMINI_API_KEY` in the `x-goog-api-key` header | `ai/gemini.ts` `defaultGenerateContent` |
| Anthropic (optional) | `ANTHROPIC_API_KEY` via SDK | `ai/anthropic.ts` |
| Neon | **NOT FOUND**: no Neon API code anywhere | `deployAll.ts:376-378` only prints "isn't wired up yet" |

---

## 3. Project-type support matrix

YES means the rules detect it and a deploy path exists in the code. "Live-verified" only where CLAUDE.md records a real deploy. PARTIAL means some cases work and others break at the point named. NO means it isn't detected, or it can't deploy.

| Type | Verdict | Evidence | Breaks at |
|---|---|---|---|
| Static HTML | YES (code), not live-verified | `evidence.ts:336-357`: exactly one `index.html`, no `package.json`; Vercel gets `outputDirectory "."` | Several `index.html` files mean "unclear" (`:354-355`); an `index.html` inside `public/`, `static/` or `templates/` is ignored (`:339`) |
| React / Vite / CRA | YES, live-verified (react-basic, per CLAUDE.md) | `evidence.ts:84-90`; Vercel preset `vercelDeploy.ts:45-56`; env prefix check `env-vars.ts:9-14` | No build script: "unclear" (`evidence.ts:80`) |
| Next.js (static and SSR) | YES (code), **not live-verified** | `evidence.ts:84-85`; `framework: "nextjs"` to Vercel (`vercelDeploy.ts:49`) | Nothing found in code; it just hasn't been tried live |
| Vue (with Vite) | PARTIAL | Detected only as generic "Vite" (`evidence.ts:88-89`); output `dist` | Works if it's a plain Vite SPA; Vue CLI (`@vue/cli-service`, no `vite`) is **not detected** |
| Svelte / SvelteKit | PARTIAL / NO | Plain Svelte+Vite looks like "Vite" | SvelteKit uses adapters and doesn't output `dist`, so it breaks at Vercel build or output (`viteOutputDir` returns `dist`, `evidence.ts:115-120`) |
| Angular | NO (rules) | No `@angular` detection anywhere (search: NOT FOUND) | "Doesn't use a framework we recognize" (`evidence.ts:110-111`), then AI fallback; no preset in `frameworkOf` |
| Node / Express (+ Fastify, Koa, Hapi, Nest, Hono) | YES, live-verified (Express in hello-fullstack) | `evidence.ts:92-107`; start = `npm start` or `node <entry>.js` | A TypeScript-only entry with no `start` script gets no start command (`:94-97`), which means "unclear" |
| Flask | **PARTIAL**, live-verified for `app = Flask(...)` | `evidence.ts:140-152`, `:180-182` | **App-factory projects break.** `create_app()` makes `gunicorn app:create_app() --bind ...` (`:150`, `:181`). That fails the allowlist regex `commands.ts:15`, so `serviceBody` throws at `render.ts:153-154` **after** the GitHub repo was already created. No test covers it |
| FastAPI | YES (code) | `evidence.ts:177-179`; `uvicorn` allowlisted `commands.ts:16` | Entry file must be `main.py`, `app.py`, `wsgi.py` or `server.py` (`:171`) |
| Django | PARTIAL | gunicorn `...wsgi:application` (`evidence.ts:183-189`) | No `collectstatic` or `migrate` step and no `ALLOWED_HOSTS` check (NOT FOUND), so the deploy may start but serve 400s or have no static files |
| Python managed by `pyproject.toml` only (Poetry) | NO | `installCommand` is null unless the manifest is `requirements.txt` (`evidence.ts:210`) | Render build runs no install, so it fails on import. `Pipfile` isn't read (NOT FOUND) |
| Full-stack split (`client/` + `server/`) | YES, live-verified (hello-fullstack) | order in `deployAll.ts:331-374`; API URL injected `:217`; `FRONTEND_URL` `:288` | More than one frontend or backend means "unclear" (`evidence.ts:361-362`); only the first backend URL is used (`deployAll.ts:346`) |
| Same-folder full stack (Express serves React) | PARTIAL | Rules mark it unclear (`evidence.ts:364-368`); AI told to make one Render service (`recommend.ts:22`) | Depends on the AI answer passing validation |
| Monorepos (npm/pnpm workspaces, shared packages) | NO | Only the service folder is uploaded: `github.ts:268-273`, `vercelDeploy.ts:71` | Anything imported from `../shared` or `workspace:*` packages is missing, so the build fails |
| PostgreSQL | PARTIAL | Detected (`evidence.ts:231-236`); "neon" service added (`rules.ts:69-79`) | No Neon provisioning (NOT FOUND); `supported` is false unless `ENABLED_PLATFORMS` includes `neon` (`rules.ts:123-152`); user must paste `DATABASE_URL` |
| MongoDB / MySQL | PARTIAL | Detected; warning only (`rules.ts:80-81`) | User must create Atlas etc. and paste the URI |
| SQLite | PARTIAL (deploys, loses data) | `local-storage.ts:8` warning; `rules.ts:82-83` | Data wiped on every restart or redeploy |
| Firebase / Supabase | PARTIAL / UNCLEAR | No detection (search: NOT FOUND) | Hosted, so it works if keys are env vars. **Breaks** if the app reads `serviceAccount*.json` or `firebase-adminsdk*.json`: those are withheld (`config.ts:79`) and there's no way to supply them (NOT FOUND) |
| LLM chatbots (OpenAI / Gemini / Groq) behind Flask/FastAPI/Express | PARTIAL | Treated as an ordinary backend; key names found via `os.getenv` / `process.env` (`evidence.ts:285-291`) | No SDK detection (NOT FOUND); wrong key = no rule (no 401 / `AuthenticationError` pattern in `known-errors.ts`); a frontend-only chatbot exposes its `VITE_*` key publicly with **no warning** |
| RAG (LangChain, LlamaIndex, FAISS, Chroma, Pinecone) | PARTIAL / mostly NO | No detection of any of these (NOT FOUND) | `sentence-transformers`/`torch` exceed the 512 MB free RAM (no pre-check); FAISS `save_local` and Chroma `PersistentClient` aren't caught by `local-storage.ts:8-10`; Pinecone (hosted) is fine |
| Multi-agent (LangGraph, CrewAI, AutoGen) | NO as a category | No detection (NOT FOUND) | CLI-style entry points (`crewai run`, `python main.py` with no web server) never open a port: "No open ports" log rule after failure |
| ML inference with model files | PARTIAL | Model files are pushed if small (`scanProject` keeps binaries); warning at > 50 MB (`large-files.ts:9`, `:37`) | **That warning is unreachable**: extraction rejects any file > 50 MB (`config.ts:6`, `extract.ts:45`). No torch/tensorflow RAM pre-check; only the out-of-memory log rule after failure (`known-errors.ts:146`) |
| Computer vision (OpenCV) server-side | PARTIAL | `opencv-python` makes a generated Dockerfile with `libgl1` (`evidence.ts:124-126`, `dockerfile.ts`) | YOLO (`ultralytics`) pulls torch, so it runs out of memory; `mediapipe` isn't in the heavy list; no `libGL` log rule (NOT FOUND) |
| Webcam / hand-sign detection | NO | No `VideoCapture` detection (NOT FOUND) | `cv2.VideoCapture(0)` on a server has no camera; needs a browser-side redesign |
| Streamlit | NO | Not detected (NOT FOUND) | The AI can't propose `streamlit run ...`, because it isn't in `commands.ts:5-17`, so validation fails and it needs review |
| Gradio | NO (in practice) | Not detected | AI may propose `python app.py` (allowed `commands.ts:14`), but Gradio binds `127.0.0.1:7860` by default, so the port check fails at runtime |
| Projects with their own Dockerfile / docker-compose | NO | A user's Dockerfile is never used; runtime `docker` only for the **generated** file (`rules.ts:39`) | docker-compose and multi-container setups aren't supported |
| Long-running services needing sidecars (e.g. WAHA WhatsApp bot) | NO | Only one `web_service` per backend (`render.ts` `serviceBody`) | Needs a second container and persistent session storage |
| Background workers / cron | NO | Service type is always `web_service` (`render.ts` `serviceBody`) | A worker with no HTTP port fails Render's port check |
| WebSockets (socket.io etc.) | PARTIAL (incidental) | No detection (NOT FOUND) | A Render web service can serve WebSockets, but free instances sleep and drop connections; not tested |

---

## 4. Env and secrets findings (the highest-priority section)

### 4.1 Trace: what happens to each kind of file

| File | Written to disk? | Read by analyzer? | Sent to AI? | Pushed to GitHub / Vercel? |
|---|---|---|---|---|
| `.env`, `.env.local`, `.env.production`, any `.env.*` except templates | **No**: withheld at extraction (`extract.ts:41-43`, `config.ts:70-81`) | No | No | No |
| `*.pem`, `*.key`, `id_rsa`, `.npmrc`, `credentials.json`, `secrets.*`, `service-account*.json`, `firebase-adminsdk*.json` | No (same rule) | No | No | No |
| `.env.example`, `.env.sample`, `.env.template` | Yes | Names **and values** (`readiness/context.ts` reads it as a file; `evidence.ts:261-271` takes names) | **Yes, redacted**: ranked as a key file (`evidence.ts:384`), passed through `redactSecrets` (`ai/context.ts:34`) | **Yes, as is** |
| `.env.dist` | Yes (`config.ts:68` treats it as a safe template) | Not read for names (`evidence.ts:262` omits `dist`) | Only if requested | Yes |
| Ordinary source files | Yes | Yes | Up to 20–24 KB, **redacted** (`ai/context.ts:34`) | Yes, **unredacted** |

Withheld files are reported to the user: "Secret files were found and not used… Add those values as environment variables when deploying" (`rules.ts:118-119`).

### 4.2 Findings

| # | Finding | Severity | Evidence |
|---|---|---|---|
| S1 | **Hardcoded API keys in source aren't detected.** A key written in code (`OPENAI_API_KEY = "sk-..."`, `gsk_...`) has no readiness finding. It's pushed unredacted to the bot's private repo, and for a frontend, deployed into a **public** Vercel bundle. | **High** | No secret-scanning check in `readiness/checks/` (search for `sk-`, `AIza`, `gsk_`: only in `redact.ts:3`); push uses raw files (`github.ts:295`, `files.ts:80`) |
| S2 | **No warning that `VITE_`, `NEXT_PUBLIC_` and `REACT_APP_` values are public.** The code knows these are "built into the browser code" (`deployAll.ts:63-65`), but the user is never told. Typed inputs show no such note. | **High** | `ResultsScreen.tsx:341` (password input only); search "public" in the client: NOT FOUND |
| S3 | **Code is sent to Gemini on every upload** (summary and enrichment, `stream.ts:81-127`), not only when the rules are unsure. That's up to ~24 KB of redacted key files, including `.env.example`. Redaction is pattern based: `gsk_` (Groq) isn't a token pattern in `redact.ts:3`. It's only caught when the line looks like `api_key = "..."` (`:5`) or `*_KEY=...` (`:6`). Using Google's free tier may let Google use prompts to improve its products. **Verify this against Google's current terms**; it isn't decidable from the code. | **Medium** | `ai/summarize.ts` (`readFiles(selectKeyFiles(...))`), `redact.ts:1-11` |
| S4 | **Withheld credential files can't be supplied.** An app that loads `serviceAccount.json` from disk will crash after deploy. The only remedy suggested is "add values as environment variables" (`rules.ts:119`), which doesn't work for file-based credentials. There's no file-secret upload step. | **Medium** | `config.ts:79`; NOT FOUND for any file-secret input |
| S5 | **A `.env.example` holding real values is pushed and deployed as is,** and its values are read for the AI (redacted). Many students put real keys in example files. | **Medium** | `config.ts:68`; `evidence.ts:384` |
| S6 | Typed env values are transmitted as JSON in `POST /projects/:id/deploy` (`client/src/lib/deployment.ts` `start`). They're only accepted for names the plan requires, at most 4,000 chars (`deploy/routes.ts:29-39`). They're held in memory for the deploy (`runDeployment`), **not persisted**: `DeploymentSchema` has no env field (`shared/plan.ts:243-257`). Transport is HTTPS only if the site itself is served over HTTPS (deployment-dependent). | **Low** (good) | as cited |
| S7 | Env values are pushed through the platform APIs correctly. **Render:** `envVars` in `POST /services` (`render.ts` `serviceBody`, `envVarList`), and `PUT /services/{id}/env-vars` on update (`render.ts:281-287`). **Vercel:** `POST /v10/projects/{name}/env?upsert=true` with `type: "encrypted"`, targets production and preview (`vercel.ts:224-236`). | **Low** (good) | as cited |
| S8 | Build-time vs runtime: with a backend present, only `VITE_`, `NEXT_PUBLIC_`, `REACT_APP_` and `PUBLIC_` names go to the frontend; everything else goes to the backend (`deployAll.ts:65-74`). The backend URL is injected into `apiUrlEnvVar` **before** the build (`:216-217`). The prefix check is a blocker (`env-vars.ts:66-74`). **But a frontend-only project sends all typed vars to Vercel** (`:71`, `!hasBackend`), which is harmless for SPAs but unexplained. | **Low** | as cited |
| S9 | **Log redaction** covers known token patterns plus the exact typed values, if they're ≥ 6 characters (`logs/clean.ts:22-29`). It's applied before storage, the browser and the AI (`session.ts`, `diagnose.ts` `diagnoseFailure`). Shorter values (e.g. a 4-digit PIN) aren't masked. GitHub error messages deliberately omit the token (`github.ts:108-110`). The client doesn't log to the console (search for `console.`: NOT FOUND outside `dev/`). | **Low** | as cited |
| S10 | **Readiness evidence lines aren't redacted.** Findings carry `evidence: line.trim()` (e.g. `local-storage.ts`, `hardcoded-localhost.ts`) and are shown in the browser and cached on disk. A secret on the same line as a localhost URL or disk write would show. They aren't sent to the AI: `enrich.ts` omits `evidence`. | **Low** | as cited |
| S11 | **Missing keys:** required names are listed (`rules.ts:142`), but blank inputs are dropped, not enforced (`routes.ts:36`). After failure: `env-var-missing` rule (`KeyError`, "is not set") at `known-errors.ts:221`. **Wrong keys:** no rule (no 401 / `AuthenticationError` pattern, NOT FOUND). Worse, an app that boots but fails on the first request with a bad key is still marked **live**, because nothing checks the site's real response (see P7). | **Medium** | as cited |
| S12 | The AI failure explanation is safe: inputs are redacted lines plus redacted snippets (`diagnose.ts` `collectSnippets`); outputs are passed through `redactSecrets` again; named files must exist, and quoted "before" code must really be in the file (`checkAiDiagnosis`). | **Low** (good) | `diagnose.ts:13-19`, `:200-217` |

---

## 5. Platform-limit gaps

| Limit | Handled? | Evidence / gap |
|---|---|---|
| Render free RAM vs torch / tensorflow / opencv | **NOT FOUND (pre-check)** | Only model-file size warning (unreachable, see below) and the out-of-memory log rule after failure (`known-errors.ts:146`). No dependency-weight check |
| Ephemeral disk | PARTIAL | SQLite and file writes detected (`local-storage.ts:8-10`); FAISS / Chroma / joblib dumps / uploads folders NOT FOUND |
| GitHub 100 MB and model files | **Inconsistent** | Blocker at > 95 MB (`large-files.ts:22`) and model warning at > 50 MB (`:37`) exist, **but extraction rejects any single file > 50 MB** (`config.ts:6`, `extract.ts:45`). Both checks are dead code for uploads, and the user gets a generic "A file is too large" error with no guidance |
| Hardcoded port | YES | `hardcoded-port.ts` (JS `.listen(5000)`, Python `.run(port=...)`) |
| Localhost URLs | YES | `hardcoded-localhost.ts` (source only; fallbacks are a warning) |
| CORS between Vercel and Render | PARTIAL | `cors-localhost.ts` flags hardcoded localhost origins; `allowFrontend` sets `FRONTEND_URL` (`deployAll.ts:288`). **Only works if the code reads exactly `FRONTEND_URL`.** No check that it does. `CORS_ORIGIN`, `ALLOWED_ORIGINS` or `CLIENT_URL` silently don't get set, and the UI still says "Your backend now accepts requests from your website" (`:298`) |
| Missing start command | PARTIAL | Becomes "unclear", then AI fallback (`evidence.ts:97`, `:190-195`) |
| requirements.txt problems | PARTIAL | Missing gunicorn/uvicorn is a blocker (`missing-prod-server.ts`); missing Python imports only after failure (`python-module-missing` rule); Node missing deps pre-checked (`missing-dependency.ts`) |
| Python version | NOT FOUND (pre-check) | Generated Dockerfile pins `python:3.12-slim` (`dockerfile.ts:27`); otherwise Render's default; `runtime-version` log rule only after failure (`known-errors.ts:207`) |
| Build timeouts | YES (ours) | 10 min for Render (`render.ts:83`) and Vercel (`vercelDeploy.ts:110`); `build-timeout` log rule (`known-errors.ts:252`) |
| Cold starts | PARTIAL | Waits up to 90 s (`render.ts:84`, `waitForSite :258`), but **the result is ignored** (`render.ts:355`), so "live" is reported even if the site never answered |

---

## 6. Robustness and security

| Area | Finding | Severity | Evidence |
|---|---|---|---|
| Zip-slip | Absolute paths, drive letters and `..` are rejected, and the resolved path must stay under the root | Low (good) | `extract.ts:15-17`, `:65` |
| Symlinks | Skipped at extraction, scan and upload | Low (good) | `extract.ts:39`, `scan.ts:23`, `files.ts:62`, `:77-78` |
| Size limits | 100 MB upload, 200k entries, 20k files, 300 MB unzipped, 50 MB per file | Low (good) | `config.ts:2-6` |
| Zip bomb | `entry.getData()` decompresses a whole entry **before** the real size is checked; header sizes can lie | Medium | `extract.ts:69-76` |
| Junk folders | `node_modules`, `.git`, `venv`, `dist`, `build`… dropped. **Over-broad:** `env`, `build`, `out`, `vendor` and `target` are dropped even when they hold real source | Low–Medium | `config.ts:55-59` |
| Command injection | Every command must match a strict allowlist; no `&&` chaining from the AI; Dockerfile only from a template with an apt allowlist | Low (good) | `commands.ts:5-21`, `dockerfile.ts:12-25` |
| Prompt injection | Uploaded content wrapped in `<project_data>` with an instruction to treat it as data; outputs checked by Zod, folder existence and the allowlist | Low (good) | `recommend.ts:12`, `:106-115` |
| GitHub token | Bot PAT from env; needs repo and delete_repo scope (full control of the bot's repos) | Medium | `github.ts:64`, `:352` |
| Vercel OAuth tokens | AES-256-GCM, file `0o600`, state checked with timing-safe comparison | Low (good) | `tokenStore.ts:27-30`, `:121`; `integration.ts:292` |
| Sessions | `express-session` with **no store**, i.e. the default MemoryStore: lost on restart, not suited to production | Medium | `server/index.ts:21-30` |
| Site access | **No login.** Anyone with the URL can spend the GitHub, Render and (dev) Vercel quotas | High (for a public URL) | CLAUDE.md "Not done"; no auth middleware in `index.ts` |
| Rate limit | 10 deploys / 15 min per session or IP, in memory (resets on restart) | Medium | `rateLimit.ts:9-19` |
| Concurrent deploys | No per-project lock; deploys run in-process (`void runDeployment`, `deploy/routes.ts:102`). **A server restart mid-deploy leaves the record `running` forever** (`finish` never called) | Medium | as cited |
| Deploy re-analysis | `POST /deploy` re-runs `analyzeProject` (`routes.ts:64`). For "unclear" projects that's another AI call, and the AI may return a **different** plan from the one the user reviewed | Medium | as cited |
| Orphaned bridge repo | The repo is created **before** the Render start command is validated; a rejected command (e.g. Flask `create_app()`) leaves a repo | Low | `deployAll.ts:105` vs `render.ts:153` |
| Temp files | Upload temp file deleted (`routes.ts` `finally`); extracted projects deleted after 1 h (`cleanup.ts:4-5`, started in `index.ts`) | Low (good) | as cited |
| Caches | `data/cache` (plans and diagnoses) is **never cleaned** (NOT FOUND); the diagnosis cache key doesn't include the project, so identical logs reuse another project's diagnosis | Low | `diagnose.ts:154-157` |
| Bridge repos / Render services / Vercel projects | Removed only by the **manual** `npm run cleanup-deploys` (> 24 h); not scheduled (NOT FOUND in `index.ts`) | Medium | `cleanup-deploys-cli.ts` |
| Deploy records | `GET /deployments/:id` needs no auth (UUID only); logs are redacted | Low | `deploy/routes.ts:105` |
| Executable bits | Every pushed file gets mode `100644`, so shell scripts lose `+x` | Low | `github.ts:293` |

---

## 7. What you can claim vs future work (strict)

### Safe to claim
- "Upload a zip; we detect React/Vite/CRA, Next.js, Express-family, Flask, FastAPI and Django, plus Postgres, MongoDB, MySQL and SQLite, using rules."
- "13 deterministic readiness checks with file, line and fix. A blocker disables Deploy."
- "Backends deploy to Render through a private GitHub repo on a bot account; frontends deploy to Vercel; full-stack apps deploy in dependency order with the backend URL baked into the frontend." (Live-verified per CLAUDE.md: Flask backend, react-basic, hello-fullstack.)
- "`.env` and credential files are never stored, pushed or sent to AI. Typed settings are only accepted for names the project needs, are redacted from logs, and aren't saved."
- "Every AI answer is schema-validated, path-checked and command-allowlisted. The AI never chooses a command outside the allowlist and never writes the Dockerfile."
- "Failed deploys get rule-based diagnosis (19 patterns), then one verified AI explanation, then the raw error lines."
- "The AI provider is swappable (Gemini default, Anthropic optional)."

### Don't claim; list as future work
- "Deploys any project", "supports AI/ML apps", "RAG", "Streamlit", "multi-agent", "Docker projects", "workers".
- "Creates your database." (Neon isn't implemented.)
- "Detects leaked API keys." (It doesn't; it only redacts before AI calls.)
- "Verifies the site works." (The wake-up check result is ignored.)
- "CORS is always configured automatically." (Only for `FRONTEND_URL`.)
- "Users connect their own Vercel account." (Implemented, but **only tested with mocks**; per CLAUDE.md the live path uses the server token.)
- "Production-ready / multi-user." (No login, MemoryStore sessions, no deploy lock, manual cleanup.)
- "Zero AI tokens for clear projects." (No longer true: every upload makes up to 2 AI calls when a key is set.)
- Next.js deploys (code path exists, but no live run is recorded).

---

## 8. Prioritised roadmap (suggestions only)

| Priority | Item | Effort |
|---|---|---|
| P0 | Restore `test-projects/` (`git restore test-projects`) and re-run `npm test` | S |
| P0 | Fix Flask `create_app()`: allow `module:create_app()` in the gunicorn allowlist (quoted), or validate rule plans with `validateService` before deploy, and push the repo only after validation | S |
| P0 | Align limits: raise the per-file extract limit to the push limit, or make the extract error say "files over 50 MB can't be deployed: host them elsewhere" | S |
| P1 | Hardcoded-secret readiness check (`sk-`, `gsk_`, `AIza`, `ghp_`, AWS, JWT): blocker in frontend code, warning in backend | S |
| P1 | "Public variable" warning next to every `VITE_`/`NEXT_PUBLIC_`/`REACT_APP_` input | S |
| P1 | CORS check: find which env var the backend's CORS setup reads, and set that (or warn when it isn't `FRONTEND_URL`) | M |
| P1 | Make the live check real: treat no response within 90 s, or 5xx, as failed with a diagnosis | S |
| P1 | Login (even GitHub OAuth) before deploying; persistent session store | M |
| P2 | Dependency-weight pre-check (torch, tensorflow, transformers, sentence-transformers, ultralytics, chromadb) against 512 MB RAM | S |
| P2 | Ephemeral-disk patterns for FAISS `save_local`, Chroma `PersistentClient`, `joblib.dump`, `uploads/` | S |
| P2 | Streamlit/Gradio support: allowlisted start commands with `--server.port $PORT --server.address 0.0.0.0`, and `server_name="0.0.0.0"` hints | M |
| P2 | Use the project's own Dockerfile (validated) as a Render Docker runtime | M |
| P2 | File-secret input (upload a credentials JSON, stored as an env var or a Render secret file) | M |
| P2 | Wrong-key log rules (401 / `AuthenticationError` / `invalid_api_key`) | S |
| P2 | Per-project deploy lock; mark `running` records failed on startup | S |
| P3 | Neon database creation | M |
| P3 | Scheduled cleanup of bridge repos, Render services and cache | S |
| P3 | Poetry/Pipfile install, Python version pinning (`PYTHON_VERSION`), Django `collectstatic`/`migrate` | M |
| P3 | Monorepo support (push the workspace root, set the root directory) | L |
| P3 | Workers / cron (Render `background_worker`, `cron_job` types) | M |
| P3 | Angular, Vue CLI and SvelteKit presets | M |
| P3 | Zip-bomb hardening (streamed extraction with a running byte cap) | M |

---

## 9. Top 10 likely examiner questions, answered from the current code

1. **"Does it work for any project?"**
   No. Plain web apps (static, React/Vite/CRA, Next.js, Express-family, Flask, FastAPI, Django), alone or client+server. Other kinds are flagged as unclear and go to a validated AI fallback, or need review. AI/ML-heavy apps, Streamlit, Docker and workers aren't supported yet.

2. **"Where do my `.env` secrets go?"**
   Nowhere. `.env*` files (except templates) and credential files are skipped while unzipping (`extract.ts:41-43`). They're never written to disk, pushed, or sent to the AI. You type the values on the page; they go straight to Render or Vercel through their APIs, are masked in logs, and aren't saved.

3. **"Do you send my code to an AI?"**
   Yes. Up to about 24 KB of key files per upload, after pattern-based redaction, to Gemini by default (`stream.ts`, `ai/context.ts`). Not `.env` files. The AI never decides commands on its own: every answer is schema-checked and allowlisted.

4. **"What stops the AI running something dangerous?"**
   A fixed command allowlist (`commands.ts`), folder-existence checks, Zod schemas, and a template-only Dockerfile with an apt allowlist. The plan is recomputed on the server at deploy time; it's never taken from the browser (`deploy/routes.ts:62-68`).

5. **"Why GitHub? Isn't that a leak risk?"**
   Render deploys from Git, not zips. We push only the backend folder, to a **private** repo on a bot account, without `.env`, credential files or `node_modules`, plus a `.gitignore`. Honest gap: keys hardcoded *inside source code* would still be pushed. We don't scan for them yet.

6. **"How do frontend and backend find each other?"**
   The backend deploys first. Its URL is set as the frontend's API variable before the build, because Vite and CRA bake it in. Then the backend is redeployed with `FRONTEND_URL`. Limitation: that only helps if the backend's CORS setup reads `FRONTEND_URL`.

7. **"What if the deploy fails with an error you've never seen?"**
   There are 19 log rules, including a catch-all, then one AI call whose named files and quoted code are checked against the upload, then the raw error lines. Diagnoses are cached by log hash.

8. **"What about databases?"**
   We detect Postgres, MongoDB, MySQL and SQLite and warn about SQLite on free hosting. We **don't** create databases yet; you paste `DATABASE_URL`. Neon creation is planned.

9. **"How do you know it's correct?"**
   About 255 automated tests, with fake `fetch` for all platforms, and per-check fixture projects that must fire, plus healthy projects that must score 100. Live deploys are recorded in CLAUDE.md (Flask, React, full stack). Honestly, some paths are untested live: Next.js, "Connect Vercel" OAuth, and failed Vercel builds. And the fixtures folder must be restored first (section 0).

10. **"Is it secure for public use?"**
    It's not production-ready. There's no user login, sessions live in memory, deploys aren't locked per project, and repo and service cleanup is manual. The prototype adds rate limiting (10 per 15 minutes), deletes uploads after an hour, and encrypts OAuth tokens with AES-256-GCM.

---

## Appendix: files read for this review

**Server, analyzer:** `server/analyzer/config.ts`, `extract.ts`, `scan.ts`, `redact.ts`, `evidence.ts`, `rules.ts`, `commands.ts`, `dockerfile.ts`, `analyze.ts`, `routes.ts` (lines 1-100 plus the cache-key section), `stream.ts` (AI-call section), `ai/context.ts`, `ai/recommend.ts`, `ai/summarize.ts` and `ai/enrich.ts` (prompt sections), `ai/gemini.ts` (earlier in this session), `ai/index.ts`, `ai/provider.ts`, `readiness/context.ts` (earlier), `readiness/verdict.ts`, `readiness/types.ts`, `readiness/checks/hardcoded-localhost.ts`, `env-vars.ts`, `local-storage.ts`, `large-files.ts`, `missing-prod-server.ts`, `hardcoded-port.ts`, `cors-localhost.ts`, `machine-paths.ts` (pattern).

**Server, deploy:** `server/deploy/routes.ts`, `deployAll.ts`, `github.ts`, `files.ts`, `render.ts` (settings, service body, watch, env, deploy flow), `vercel.ts` (env and deployment calls), `vercelDeploy.ts`, `vercelAuth.ts`, `rateLimit.ts`, `cleanup.ts`, `tokenStore.ts` (encryption and file write), `crypto.ts` (key parsing), `integration.ts` (OAuth routes, state, session), `records.ts` (write path), `logs/clean.ts`, `logs/session.ts`, `logs/diagnose.ts`, `logs/known-errors.ts` (env, database, version, out-of-memory, catch-all rules).

**Other:** `server/index.ts`, `shared/plan.ts` (`DeploymentSchema`), `client/src/lib/deployment.ts` (`start`), `client/src/screens/ResultsScreen.tsx` (settings inputs), `.env.example`, `CLAUDE.md`, plus `git status` / `git ls-files` for the working-tree state.

**Not read line by line** (searched only): `server/analyzer/explain.ts`, `ai/explain.ts`, `ai/anthropic.ts`, `ai/mock.ts`, `readiness/checks/import-case.ts`, `missing-dependency.ts`, `build-script.ts`, `spa-refresh-404.ts`, `frontend-api-url.ts`, `deploy/logs/render.ts`, `logs/vercel.ts`, `logs/stages.ts`, the CLI scripts, and the client screens other than the settings input.
