# Learning notes

Plain-English notes on how this project works, written so you can revise before
a demo. Newest layer first.

---

## AI and ML projects, and render.yaml

**The problem.** Students build chatbots, RAG apps and ML models, and these fail
on a free host in ways a normal web app doesn't: the model needs more than
512 MB, the search index is wiped on restart, the API key ends up in the
website, or Gradio only listens on the student's own laptop.

**What each file does.**
- `server/analyzer/aiStack.ts` reads `requirements.txt`, `package.json` and the
  imports, and looks each library up in one table (`LIBRARIES`). The result is
  a label such as "RAG app using LangChain and FAISS". Rules only, 0 tokens.
- `server/analyzer/readiness/checks/` has five new checks:
  `hardcoded-secret`, `browser-ai-key`, `heavy-ml`, `vector-store-disk` and
  `gradio-port`. Same shape as the other 13: file, line, severity, fix.
- `server/analyzer/blueprint.ts` reads `render.yaml` and writes one for download.
- `server/deploy/deployAll.ts` adds the render.yaml values and generated secrets
  to the backend, and gives ML builds 20 minutes.

**Two things worth understanding.**

1. *Follow the file, don't trust it.* A project's `render.yaml` is written by
   the uploader, so it is untrusted, like the AI's answer. Its start command
   still has to pass `isAllowedCommand`. A folder outside the project is
   skipped, `plan: pro` becomes free, and `OPENAI_API_KEY: sk-...` written in
   the file is ignored and asked for instead. Example: `startCommand: rm -rf /;
   gunicorn app:app` is dropped and our own command is used.

2. *Public versus private settings.* `VITE_OPENAI_API_KEY` is copied into the
   website's JavaScript at build time, so every visitor can read it. That is why
   `browser-ai-key` is a blocker, and why the env tab labels each setting
   "public · built into the website" or "kept on the server".

**Database files.** A `data.db` or `backup.sql` in the zip is real data, often
people's emails and password hashes. It is still deployed, because an app may
need its starting data, but its contents are never put into an AI request
(`isDataFile` in `config.ts`), and the `database-file` check says so by name and
size only. For Postgres, MongoDB and MySQL, the address the code reads, such as
`DATABASE_URL`, must be typed before Deploy: without it, the app would deploy and
then crash on its first query.

**Why Blueprints are a download, not a deploy.** Render creates Blueprints only
from its dashboard, CLI or MCP server, not through the REST API we use. So we
read the file to deploy the web service correctly, and hand the student a
render.yaml they can use themselves later.

**Explaining this to a judge (3-4 sentences).** "AI projects fail on free hosts
for predictable reasons: memory, wiped disks, leaked keys and wrong ports. Our
rules recognise the AI stack from the dependencies and run five extra checks
before deploying, each pointing at a file and line. If the project has a
render.yaml we follow it, but every command still passes our allowlist and
secrets are never read from the file. Every backend also gets a render.yaml to
download, so the student isn't locked in to our tool."

---

## The new website design

**Design tokens.** Every colour lives once, in `client/src/index.css`:
`--color-accent: #c9f26b;`. A button never says `#c9f26b`; it says
`bg-accent` (`components/ui/Button.tsx`). Change the token and every button,
chip and tick changes together, and nobody can slip in a slightly different
green.

**Two looks from one set of data.** `screens/ResultsScreen.tsx` reads
`plan.readiness.verdict`. `not_ready` shows the coral ring and "Fix these
first"; anything else shows the lime ring and the three cards. Same plan, same
component, one `if`.

**Server-Sent Events and cancelling.** The server keeps one connection open
and writes events down it (`step`, `explanation_delta`, `plan`).
`lib/analysis.ts` listens with `EventSource`. Cancel does two things: an
`AbortController` stops the upload request mid-flight, and `close()` hangs up
the stream (an EventSource can't take an AbortController, so it has its own
off switch).

**Why it looks consistent.** One accent colour that always means "go" or "OK";
amber only for warnings, coral only for blockers. One border colour, three
radii (22, 14, 12), one 16px gap between cards. No shadows or gradients, so
nothing competes with the content.

## Deploying the website to Vercel

The order matters, because each step needs the one before it:

1. **Backend to Render.** Only now does the backend have an address.
2. **Website to Vercel**, with that address set first. Vite and React bake it
   into the files while building, so it can't be added afterwards.
3. **Backend restarts** knowing the website's address (`FRONTEND_URL`). This is
   CORS: a browser only lets a page call another site if that site allows it.

Vercel needs no GitHub repo: we upload the files straight to its API.

Whose account? A visitor can click **Connect Vercel** and use their own. For a
demo, the server can use its own token instead. Either way the token stays on
the server and never reaches the browser or the logs.

Secrets: a website's code is public, so when there is a backend, only names
like `VITE_...` or `NEXT_PUBLIC_...` are given to the website.

## Live logs and beginner explanations (`server/deploy/logs/`)

### The problem it solves

A beginner can't read a build log. Two hundred lines of `Collecting`,
`Downloading` and a Python traceback mean nothing to them. So during a deploy we
show five plain steps instead, keep the real log one click away, and when it
fails we say what went wrong and exactly how to fix it.

### What each file does

| File | What it does |
|---|---|
| `logs/render.ts` | Reads a Render service's logs, a page at a time |
| `logs/vercel.ts` | Reads a Vercel deployment's build events (ready for the Vercel adapter) |
| `logs/clean.ts` | Removes colour codes, hides secrets, drops repeated lines |
| `logs/stages.ts` | Turns log lines into the five friendly steps, by rules |
| `logs/known-errors.ts` | 19 failures we recognise, each with a plain fix |
| `logs/diagnose.ts` | Rules first, then one AI call, then a safe fallback |
| `logs/session.ts` | Ties cleaning, steps and storage together for one service |
| `client/src/components/DeployView.tsx` | The cards, steps and timers |
| `client/src/components/DeployOutcome.tsx` | The failure card and the success card |
| `client/src/components/DeployLogs.tsx` | The dark "Show technical logs" panel |

### How we get the logs from Render and Vercel

Neither platform pushes logs to us, so we **ask** for them every 2.5 seconds.

- **Render:** `GET /v1/logs` with the service id, `type=build` and `type=app`,
  `direction=forward` (oldest first) and a `startTime`. Each reply gives us the
  new lines. Next time we ask from the newest line we saw. A line we've already
  seen is recognised by its id and dropped.
- **Vercel:** `GET /v3/deployments/{id}/events?builds=1&since=...` returns
  build events. We keep only those with text (`stdout`, `stderr`, `command`).
- When the deploy ends, we ask **one last time**, because the final error line
  often arrives a moment after Render reports the failure.

Every line then goes through `clean.ts` before it is stored or sent anywhere:
colour codes are stripped, our secret patterns are hidden, and so are the exact
values of every environment variable we set for that deploy.

### The five steps

```text
Getting your code ready → Installing packages → Building → Starting your server → Live
```

`stages.ts` is a list of patterns. `Cloning from` means step 1. `pip install`
or `added 64 packages` means step 2, and the count is put in the message. The
steps only move forward, so a stray line can never send the screen backwards.

### Why rules come before AI

- **Speed:** the steps update on every line. An AI call takes seconds; a
  pattern takes microseconds.
- **Cost:** a deploy prints hundreds of lines. Rules are free; AI is not.
- **Reliability:** `ModuleNotFoundError: No module named 'flask_cors'` always
  means the same thing. A rule answers it the same way every time, even with no
  API key and no internet.

The AI is used for one thing only: **one call per failed deploy**, to explain
it in simpler words and, when it can, show the corrected code. If the rules
already recognised the problem, the AI is told so, and builds on it.

### How the diagnosis is checked

The AI's answer is never trusted as it is:

1. **Shape:** it must pass the Zod schema: a headline, at most 3 short
   sentences, at most 4 fix steps, and an optional code fix.
2. **Files:** every file it names must be a real, readable file in the upload.
   Secret files such as `.env` don't count. Otherwise the file is dropped.
3. **Code fix:** the "before" code must really be in that file, and both sides
   must be 30 lines or fewer. Otherwise the code fix is dropped.
4. **Secrets:** the log and code snippets were redacted before they were sent,
   and the answer is redacted again before it is shown.
5. **Fallback:** if the AI fails, is rate-limited, or answers nonsense, the
   rules' answer is shown. If no rule matched either, a friendly message and the
   last error lines are shown. A failure is never left unexplained.

The answer is cached by a hash of the log, so the same failure never costs a
second AI call.

### The deploy screen gets live updates with SSE (for the viva)

1. Clicking Deploy sends one POST; the server replies at once with a deployment id.
2. The page then opens an `EventSource` to `/api/deployments/<id>/stream`, a connection that stays open.
3. As the deploy runs, the server writes events into it: `stage`, `log`, `diagnosis`, `summary`, and finally `deploy_done`.
4. React adds each event to the page's state, so the steps, timer and logs update without refreshing.
5. Everything is also saved in the deployment record, so after a refresh the stream simply replays it from the start.

### Explaining this part to a judge (3-4 sentences)

While Render builds the app, we read its logs every few seconds and translate
them into five plain steps with simple rules, so it's instant and free. If the
deploy fails, a library of 19 known problems usually names the cause and the
exact fix straight away. Then one AI call, checked against the real files,
explains it like you would to a first-year student and can show the corrected
code. Secrets are removed before anything is stored, shown or sent to the AI.

---

## Deploying to Render, start to finish (`server/deploy/`)

### Why Render needs a detour

Vercel takes a folder of files over its API, so a frontend can go straight from
an upload to a live site. Render cannot: it only deploys from a **Git
repository** or a **Docker image**. So the server creates the repository
itself on a hidden bot account, pushes only the backend folder, and points
Render at it. The user never sees GitHub or Render. See
[the GitHub bridge](#the-github-bridge-serverdeploygithubts) for how that push
works.

### What each file does

| File | What it does |
|---|---|
| `server/deploy/github.ts` | Creates the private repo and uploads one folder into it |
| `server/deploy/render.ts` | Creates the Render service, watches the deploy, reads the logs |
| `server/deploy/logs/` | Live logs, friendly steps and the failure diagnosis (see below) |
| `server/deploy/deployAll.ts` | Runs the whole thing in the right order |
| `server/deploy/records.ts` | One JSON file per deployment, so cleanup can find what we made |
| `server/deploy/routes.ts` | `POST /deploy` and the event stream the page follows |
| `server/analyzer/dockerfile.ts` | Writes a Dockerfile when the backend needs system packages |
| `client/src/lib/deployment.ts` | Starts the deploy and follows its stream |
| `client/src/components/DeployView.tsx` | The progress screen |

### The deploy lifecycle, and why we poll

Creating a service returns almost immediately, but the service is **not** ready.
Render then works through four states of its own:

```text
create  ─►  build            ─►  start            ─►  live
(instant)   (installs deps,      (runs the start      (answering
             ~40s for pip)        command, ~20s)       requests)
```

Nothing calls us back when a stage finishes: Render has no webhook pointed at a
laptop. So we **poll** — ask "what is the status now?" every 5 seconds — until
the answer is `live` or one of the failure statuses. Polling is the right tool
here because the wait is minutes long, the state only changes a handful of
times, and a dropped poll costs nothing: the next one gets the truth.

There is a fifth state the docs don't mention: a free service **sleeps** when
nobody uses it. So once Render says `live`, we ask the site itself for a reply,
retrying for up to 90 seconds, and report "waking up" while it starts. Without
that, a working deploy looks broken on the first visit.

### Why the order matters (backend → frontend → CORS)

For a full-stack project the three steps cannot be reordered, and each one is
blocked by something the previous step produces:

1. **Backend first.** Its address (`https://something.onrender.com`) does not
   exist until Render has created the service. Nothing can be told the address
   before it exists.
2. **Frontend second, with that address.** Vite and Create React App replace
   `VITE_API_URL` and friends with their values **at build time**, baking them
   into the JavaScript. So the backend URL has to be known *before* the frontend
   is built. Setting it afterwards changes nothing.
3. **Back to the backend for CORS.** A browser refuses a response from another
   address unless that backend says the site is allowed. The site's address only
   exists after step 2, so the backend has to be told and restarted last.

This is a dependency chain, not a preference: each step consumes a URL the one
before it created. That is also why `local-storage` and `cors-localhost` are
readiness blockers — they break exactly this chain.

Today steps 2 and 3 report themselves as "not deployed" rather than running,
because the Vercel adapter isn't built yet. The order is already in
`deployAll.ts`, so adding it later is filling in a gap, not a rewrite.

### What a Dockerfile is, and when we write one

A Dockerfile is a recipe for building a tiny, self-contained computer image:
start from a base system, install things, copy the code in, and say which
command to run. Render can read one and build it.

Most backends don't need one. Render already knows how to install Python and
Node packages, so a plain Flask or Express app just works. But some packages
need **system** software that `pip` cannot install:

| Package | Needs |
|---|---|
| `opencv-python` | `libgl1`, graphics libraries |
| `pytesseract` | `tesseract-ocr`, the OCR engine itself |
| `ffmpeg-python`, `moviepy` | `ffmpeg`, the video tool |
| `dlib`, `face-recognition` | `cmake` and a C++ compiler |

When the analyzer sees one of those in `requirements.txt`, it generates a
Dockerfile that installs the system package first, then the Python ones, and
ends with the plan's own start command. The service is created with runtime
`docker` so Render builds the image. We never run Docker on our own machine.

Two safety points worth saying out loud in a viva: the AI never writes the
Dockerfile — it comes from a template — and the apt packages come from a fixed
allowlist, so a package name in someone's uploaded file can never turn into a
command we run.

### The complete journey, zip to live link

1. The browser uploads a zip. `extract.ts` unpacks it safely and holds back
   `.env` and key files.
2. `scan.ts` lists the files; `evidence.ts` reads the manifests and works out
   the frameworks, the database, the start command and the app variable.
3. `rules.ts` decides what goes where: Vercel for frontends, Render for
   backends, Neon for Postgres. Clear projects cost 0 AI tokens.
4. 13 readiness checks read the code for things that work locally and break when
   hosted, each with a file, a line and a fix.
5. The page streams all of that live, plus a short AI explanation, over
   Server-Sent Events.
6. The user clicks Deploy. The server works the plan out again itself and
   refuses if anything is a blocker.
7. The backend folder is pushed to a fresh private GitHub repo: blobs, then a
   tree, then a commit, then the branch moves.
8. Render is asked for a free web service built from that repo, with the plan's
   own build and start commands.
9. We poll every 5 seconds through build and start, then ask the live URL for a
   reply, waiting out the free tier's sleep.
10. The page shows the live link. If it failed instead, the build log is read,
    turned into one plain sentence, and shown with the last lines underneath.

### Explaining this part to a judge (3-4 sentences)

Render can only deploy from a Git repository, so the server acts as a bridge: it
creates a private repo on a hidden bot account, pushes just the backend folder
with GitHub's Git Data API, then asks Render for a free service built from it,
polling until the deploy is live and waiting out the free tier's sleep. The
order is forced by the data: the backend's URL has to exist before the frontend
can be built with it, because Vite bakes env vars in at build time, and the
frontend's URL has to exist before the backend's CORS rule can allow it. When a
deploy fails we read the last 150 log lines and explain them in one sentence,
using pattern matching first and the AI only if that doesn't recognise it. Every
command sent to Render is checked against the same allowlist the analyzer uses,
and the Dockerfile we generate for OpenCV-style projects comes from a template
with a fixed package allowlist, never from the model.

---

## The GitHub bridge (`server/deploy/github.ts`)

### The problem it solves

Vercel accepts a folder of files over its API, so a frontend can be deployed
straight from an upload. Render cannot: it only deploys from a **Git repository**
or a **Docker image**. There is no "here is a zip" option.

So we build the missing repository ourselves. For every backend deploy, the
server creates a private repo on a hidden bot account, uploads just that
backend's folder into it, and later points Render at it. The person who uploaded
the zip never sees GitHub and never needs an account there.

### What each file does

| File | What it does |
|---|---|
| `server/deploy/github.ts` | `pushProjectToGitHub()` creates the repo and uploads the folder; `deleteRepo()` removes one afterwards |
| `server/deploy/github.test.ts` | 20 tests against a fake `fetch`, so nothing touches the real GitHub |
| `server/push-test-cli.ts` | `npm run push-test -- <folder>` does one real push and prints the URL |

### The Git Data API, for a beginner

Normally you run `git add`, `git commit`, `git push`. We have no `git` command
here — just HTTP requests. So we build a commit by hand, out of the four things
Git is actually made of.

Picture Git as a filing system with four kinds of object:

1. **Blob** — the contents of one file, and nothing else. A blob has no name and
   no folder. It is just bytes. We upload one blob per file, and GitHub replies
   with a `sha`: a 40-character fingerprint of those exact bytes.
2. **Tree** — a folder listing. It maps names to blobs: "`app.py` is blob
   `a1b2…`, `requirements.txt` is blob `c3d4…`". Trees can point at other trees,
   which is how nested folders work. This is where filenames live.
3. **Commit** — a snapshot. It points at one tree (the whole project at that
   moment), at its parent commit (what came before), and carries a message.
4. **Ref** — a named bookmark that points at one commit. `refs/heads/main` *is*
   the `main` branch. Nothing more.

So our push is those four steps in order, and the order is forced: a tree can't
be built until its blobs have SHAs, a commit can't be made until the tree
exists, and the branch can't move until the commit exists.

```text
app.py bytes ──► POST /git/blobs  ──► blob sha
req.txt bytes ─► POST /git/blobs  ──► blob sha
                        │
                        ▼
              POST /git/trees  (names + blob shas)  ──► tree sha
                        │
                        ▼
              POST /git/commits (tree sha + parent) ──► commit sha
                        │
                        ▼
              PATCH /git/refs/heads/main (commit sha)
                        │
                        ▼
                  main now points at our commit
```

Two details that are easy to trip over:

- **The repo is created with `auto_init: true`.** A truly empty repository has no
  commit, so there is no parent to attach to and no `refs/heads/main` to move.
  `auto_init` makes GitHub add a first commit (with a README), which gives us
  something to build on.
- **`base_tree`.** We pass the first commit's tree as `base_tree`, which means
  "start from that folder listing and apply my changes". Without it we would be
  declaring the repo contains *only* our files, and the README would vanish.

### Safety, which matters more than the plumbing

The file list comes from the analyzer's existing `scanProject`, so the push
inherits the rules already written and tested: `node_modules`, `.git`, `dist`,
`build`, `.next`, `__pycache__`, `venv` and `.venv` are skipped, symlinks are
skipped, and every file `isSecretFile` recognises — `.env`, `*.pem`, SSH keys,
`credentials.json` — never leaves the machine. `.env.example` is allowed,
because a template holds no real values. If the folder has no `.gitignore` we
write one, so a careless later commit can't add secrets either.

Files over 95 MB are refused by name before any upload starts, because GitHub's
blob API rejects them anyway and failing early gives a clearer message.

### Two things worth understanding

- **Idempotency and fingerprints.** A blob's SHA is a hash of its contents, so
  uploading the same file twice gives the same SHA and costs nothing extra. Git
  stores contents, not files; names are a separate layer on top. That is why the
  blob step has no filenames in it at all.
- **Why the token is injected, not imported.** `pushProjectToGitHub` takes an
  optional `fetchImpl`, exactly like the AI providers take a transport. Tests
  pass a fake one and assert the real request bodies, so the whole push is
  covered without a network call, a token, or a repo left behind. No error
  message ever includes the token.

### Explaining this part to a judge (3-4 sentences)

Render can only deploy from a Git repository, never from an uploaded zip, so we
build the repository ourselves: the server creates a private repo on a hidden
bot account and uploads only the backend folder using GitHub's Git Data API,
one blob per file, then a tree, then a commit, then it moves the branch. The
file list is produced by the same scanner the analyzer already uses, so
`node_modules`, build output and every secret file are excluded by code that was
already tested, and anything over 95 MB is refused by name. The user never sees
GitHub. Every test runs against an injected fake `fetch`, so the suite never
touches the network and never needs a token.

---

## Live streaming analysis (`server/analyzer/stream.ts`, `client/src/lib/analysis.ts`)

### The problem it solves

The analysis takes a few seconds, and an AI explanation takes longer. A spinner
for ten seconds feels broken. So instead of making the browser wait for one big
answer, the server sends each result the moment it has it, and the page fills in
as it arrives.

### Server-Sent Events, in one minute

SSE is the simplest way for a server to push updates to a browser. The browser
opens a normal GET request, and the server just never closes it. It writes
little blocks of text:

```
event: step
data: {"stage":"scan","status":"done","detail":"Found 142 files"}

```

Two lines, then a blank line. That's the whole protocol. The browser's built-in
`EventSource` turns each block into an event you can listen to. Compared with
WebSockets it is one direction only (server to browser), needs no extra library,
and survives ordinary HTTP proxies.

Our five event types:

| Event | Carries |
|---|---|
| `step` | which stage is running or done, plus a detail line |
| `explanation_delta` | the next piece of the explanation text |
| `readiness` | the verdict, score and findings |
| `plan` | the full final plan |
| `error` | one friendly sentence |

### What each new file does

| File | What it does |
|---|---|
| `ai/provider.ts` | now also declares `streamText`, so any provider can produce text in pieces |
| `ai/gemini.ts` | calls `:streamGenerateContent?alt=sse` and forwards each piece |
| `ai/anthropic.ts` | implements `streamText` as one non-streamed call |
| `ai/mock.ts` | `MOCK_AI=true`: canned text and canned JSON for offline demos |
| `ai/summarize.ts` | the beginner-friendly explanation that streams out |
| `ai/enrich.ts` | one JSON call that only **adds** explanation text |
| `analyze.ts` | gained an `onStep` callback; it reports stages but knows nothing about SSE |
| `stream.ts` | the order of events, the 20s timeout, the 2-call budget, the fallback |
| `routes.ts` | the SSE route, and a cheap replay of a saved analysis |
| `client/src/lib/analysis.ts` | opens the `EventSource` and collects the events into one state object |

### How the data flows

```
browser                          server
  |  POST /upload  ------------->  extract the zip, return an id
  |  <----------------  { projectId }
  |
  |  GET /analyze/stream  ------>  streamAnalysis()
  |  <-- step   extract/scan/detect/readiness     (from analyze.ts onStep)
  |  <-- explanation_delta x N                    (AI call 1, streamed)
  |  <-- readiness                                (deterministic checks)
  |  <-- plan                                     (after AI call 2 merges in)
  |                                server closes the stream
```

The page is built from those events: a steps list, a card that types itself out,
a readiness card, and the hosting cards.

### Two things worth understanding

**1. One budget, enforced in one place.** An upload may spend at most
`LIMITS.aiCallsPerUpload` (2) AI calls. If the rules are unsure, the
recommendation call takes one of the two and the enrichment call is skipped,
because a correct plan matters more than prettier wording. The cap lives in
`config.ts`, not scattered through the code.

**2. The AI can only ever add text.** The enrichment call is given the findings
and may return a `plainExplanation` for each. The merge copies severity, title
and fix from the rules' own findings, so there is no code path where the AI can
delete a blocker or call it a warning. That is a safety property of the shape of
the code, not of the prompt, which is why it can be trusted.

### Explaining this part to a judge (3-4 sentences)

"Analysis takes a few seconds and an AI explanation takes longer, so instead of
one long wait we stream the results over Server-Sent Events: each stage reports
as it finishes, the explanation types itself out word by word, and the readiness
verdict and plan arrive as soon as they exist. If the AI is unavailable, rate
limited, slow or returns malformed JSON, the page still gets the full
rule-based readiness and plan, and simply says the AI wasn't available. The AI
is also only allowed to add explanation text: severities and fixes come from
deterministic checks, so it cannot talk you into deploying something broken."

---

## Deploy readiness (`server/analyzer/readiness/`)

### The problem it solves

Code that runs fine with `npm run dev` can still break the moment it is hosted.
Your laptop and the server are different places: different folders, different
file-name rules, and no `node_modules` until the host installs one. The
readiness layer looks for exactly those differences and reports each one with a
file, a line, how bad it is, and how to fix it.

### What each file does

| File | What it does | Why it exists |
|---|---|---|
| `types.ts` | Defines `Finding` (one problem) and `Check` (`id` + `run`) | One shared vocabulary, so every check looks the same |
| `context.ts` | Reads the project **once**: source lines, each `package.json`, imports parsed by `@babel/parser`, env-var uses | Checks should compare facts, not re-read files. Reading once keeps it fast and consistent |
| `checks/*.ts` | One check per file | Small, independent, easy to test and easy to add to |
| `checks/index.ts` | The registry: a list of every check | Adding check #8 is one file plus one line |
| `verdict.ts` | Turns findings into `verdict` + `score` | One place decides what "ready" means |
| `index.ts` | Builds the context, runs every check, sorts, caps | The single door `analyze.ts` knocks on |

### The seven checks

| Check | What it catches | Severity |
|---|---|---|
| `hardcoded-localhost` | Frontend calling `http://localhost:5000`. Ignores comments and vite proxy config | blocker |
| `import-case` | `./button` when the file is `Button.jsx`. Works on Windows, fails on Linux | blocker |
| `missing-dependency` | A package imported but absent from `package.json`. Knows scoped names, subpaths, Node built-ins, and aliases | blocker |
| `build-script` | A frontend with no `build` script, or an output folder that doesn't match `vercel.json` | blocker |
| `env-vars` | Wrong prefix for the framework (`VITE_`, `REACT_APP_`, `NEXT_PUBLIC_`); also a variable used but missing from `.env.example` | blocker / warning |
| `spa-refresh-404` | React Router with no `vercel.json` rewrite, so refreshing `/about` 404s | warning (auto-fixable) |
| `machine-paths` | `C:\Users\...` or `/Users/...` baked into the code | blocker |

### Verdict and score

```
any blocker        -> "not_ready"
only warnings      -> "ready_with_warnings"
nothing            -> "ready"

score = 100 - (25 x blockers) - (5 x warnings), never below 0
```

A blocker means "this will break". A warning means "it deploys, but something
behaves badly".

### How the data flows

```
zip -> extract -> scan (list files)        <- already existed
                    |
                    v
                 evidence (framework, database, env vars)   <- already existed
                    |
       +------------+-------------------+
       |                                |
       v                                v
   rules (where to deploy)        readiness context (built once)
       |                                |
       |                                v
       |                          7 checks -> findings
       |                                |
       |                                v
       |                            verdict + score
       +------------+-------------------+
                    v
              buildPlan  ->  plan.readiness  ->  API  ->  website
```

Nothing was rebuilt. Readiness is a new branch hanging off the same scan and
evidence the analyzer already produced.

---

## Two concepts worth understanding

**1. Build a context once, then run many small rules over it.**
The slow part is reading files. So we read once into a `ReadinessContext` and
every check just looks at that object in memory. This is why the whole readiness
pass takes milliseconds and costs zero AI tokens, and why adding a new check
can't make the analyzer slower in any way that matters. It is the same idea as
preparing all your ingredients before you start cooking.

**2. A parser understands code; a regex only matches text.**
To find imports we use `@babel/parser`, which turns the file into a tree
(an AST: abstract syntax tree) of real language structures. That is how we know
`import type { X }` disappears at build time, that `require("x")` is an import
too, and the exact line each one sits on. A plain text search would also match
the word "axios" inside a comment or a string. We still use simple text search
where text is all that matters, such as finding `C:\Users\`.

---

## Explaining this to a judge (3-4 sentences)

"Most student projects work on localhost and fail the moment you deploy them,
usually for boring reasons: a hardcoded localhost URL, a package missing from
package.json, or a filename whose capitals only matter on Linux. So before we
deploy anything, we run seven deterministic checks over the uploaded code and
return a readiness verdict with a score, and for each problem the exact file,
line and fix. It is all plain Python-style rules in TypeScript, no AI, so it
costs nothing, runs in milliseconds, and never invents a problem that isn't
really in the code. The AI is used only for explaining the project, and even
then every file path it mentions is checked against the real upload."

---

## Earlier layers, in one line each

- **`extract.ts`** — unzips safely: blocks path traversal, zip bombs, symlinks,
  and withholds `.env` and key files so they are never read.
- **`scan.ts` / `evidence.ts`** — lists files and works out the frameworks,
  database and env vars from manifests.
- **`rules.ts`** — picks the platform per part: Vercel for frontends, Render for
  long-running servers, Neon for Postgres. Costs 0 tokens.
- **`ai/`** — swappable AI providers (Gemini by default, free key). Used only
  when the rules are unsure, or when the user asks for a deeper explanation.
- **`explain.ts`** — builds the stack, file purposes, numbered reasoning and
  deployment order from the rules alone.
- **`readiness/`** — seven deterministic checks for code that works locally and
  breaks once hosted. See the section above.
- **`client/src/components/`** — the page, split up: the steps list, the three
  cards (explanation, readiness, hosting), the buttons, and the detailed
  sections underneath.
