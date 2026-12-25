<div align="center">

<img src="client/public/favicon.svg" alt="OneClickDeploy logo" width="96" />

# OneClickDeploy

**Drop a project zip. Get a live link.**

OneClickDeploy reads your code, catches what would break after `localhost`,<br />
picks the right host for each part, and deploys it, all explained in plain English.

![React](https://img.shields.io/badge/React_19-20232A?style=flat-square&logo=react&logoColor=61DAFB)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)
![Express](https://img.shields.io/badge/Express_5-000000?style=flat-square&logo=express&logoColor=white)
![Tailwind CSS](https://img.shields.io/badge/Tailwind_4-06B6D4?style=flat-square&logo=tailwindcss&logoColor=white)
![Supabase](https://img.shields.io/badge/Supabase-3FCF8E?style=flat-square&logo=supabase&logoColor=white)
![Node](https://img.shields.io/badge/Node-22+-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white)

[Features](#features) · [Screenshots](#screenshots) · [How it works](#how-it-works) · [Getting started](#getting-started) · [Security](#security)

<br />

<img src="docs/images/home.webp" alt="The OneClickDeploy home page, where you drop a project zip" width="100%" />

</div>

## Why

"Works on my laptop" is not a deployment strategy. Student and beginner projects often fail on their first deploy for the same few reasons: a hardcoded `localhost`, a fixed port, a missing package, a file name with the wrong capital letter. The error log rarely says so clearly.

OneClickDeploy finds these problems **before** you deploy, and explains the ones that still happen **after**.

## Features

- **Understands your project.** Detects frameworks, databases, commands and settings from the code itself.
- **19 readiness checks.** Every problem comes with the file, the line and the fix.
- **One click, two hosts.** The backend goes to Render and the website to Vercel, already connected to each other.
- **Your own site name.** Pick `my-notes` and get `my-notes.vercel.app`, checked while you type.
- **Logs a beginner can read.** Five clear steps, with the raw log one click away.
- **Failures explained.** 26 known errors are recognised instantly; AI helps with the rest.
- **Same link for updates.** Upload a changed zip and update the project you already have.
- **Dashboard.** Your projects, their history and their live links in one place.

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/images/results.webp" alt="Results page with a score, the chosen hosts and the checks that passed" /></td>
    <td width="50%"><img src="docs/images/fixes.webp" alt="A project that isn't ready, with the exact line to fix" /></td>
  </tr>
  <tr>
    <td align="center"><b>Analysis</b><br />Score, hosts, links and commands</td>
    <td align="center"><b>Problems found early</b><br />The exact line and how to fix it</td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/diagnosis.webp" alt="A failed build explained, with the code before and after the fix" /></td>
    <td width="50%"><img src="docs/images/dashboard.webp" alt="The dashboard with deployed projects and their status" /></td>
  </tr>
  <tr>
    <td align="center"><b>Failures explained</b><br />What happened, where, and the change to make</td>
    <td align="center"><b>Dashboard</b><br />Every project and its live links</td>
  </tr>
</table>

<sub>Screenshots use sample projects.</sub>

## What it can deploy

| Type | Supported | Runs on |
|---|---|---|
| **Websites** | HTML, React, Vite, Next.js | Vercel |
| **Node.js backends** | Express and similar servers | Render |
| **Python backends** | Flask, FastAPI, Django | Render |
| **AI and ML apps** | Chatbots, RAG, scikit-learn, Streamlit, Gradio | Render |
| **Full-stack projects** | A website and a backend in one zip | Vercel and Render |
| **Databases** | PostgreSQL, MongoDB, MySQL | Yours: paste its connection string |

## How it works

```mermaid
flowchart LR
    A[Project zip] --> B[Safe extraction]
    B --> C[Rules detect the stack]
    C --> D[19 readiness checks]
    D --> E{Ready?}
    E -- No --> F[Show the fixes]
    E -- Yes --> G[Backend on Render]
    G --> H[Website on Vercel]
    H --> I[Live links]
    G -. build fails .-> J[Plain-English diagnosis]
    H -. build fails .-> J
```

**Rules first, AI second.** Fixed rules detect the project and run the checks, so the results are predictable. AI writes the explanations and helps only when the rules are unsure. If the AI is unavailable, everything except its explanations still works.

**The order matters.** The backend goes first, because its address is built into the website. The backend then restarts with the website's address, so it accepts requests from it.

**Why GitHub is involved.** Render deploys from Git, so the server copies the backend into a private repository first.

### Tech stack

| Part | Built with |
|---|---|
| Website | React 19, Vite, Tailwind CSS 4, TypeScript |
| Server | Node.js, Express 5, Zod, Server-Sent Events |
| Sign-in and data | Supabase (Google or email code, Postgres) |
| AI | Google Gemini by default, or Anthropic |
| Tests | Vitest, 370+ tests that never touch the network |

## Getting started

You need [Node.js](https://nodejs.org) 22 or newer.

```bash
git clone https://github.com/XitijShinde/OneClickDeploy.git
cd OneClickDeploy
npm install
cp .env.example .env
npm run dev
```

Open **http://localhost:5173** and try one of the sample projects. Analysis works straight away. For written explanations, add a free [Gemini key](https://aistudio.google.com/apikey) as `GEMINI_API_KEY`.

<details>
<summary><b>Set up deploying</b></summary>

<br />

Every setting is explained in [`.env.example`](.env.example).

**1. Supabase, for sign-in and the dashboard**
1. Create a project and run the four files in [`supabase/migrations`](supabase/migrations) in order, in the SQL Editor.
2. Copy the project URL, the anon key and the service role key into `.env`. The service role key must stay on the server.
3. Under **Authentication → URL Configuration**, add `http://localhost:5173/auth/callback` as a redirect URL.
4. Turn on the Google provider. For email codes, put `{{ .Token }}` in the **Magic Link** and **Confirm signup** templates.

**2. GitHub and Render, for backends**
1. Create a GitHub token with the `repo` scope. Set `GITHUB_TOKEN` and `GITHUB_OWNER`.
2. Create a Render API key. Set `RENDER_API_KEY` and `RENDER_OWNER_ID`.

**3. Vercel, for websites**
1. Create a Vercel integration with the redirect URL `<APP_URL>/api/integrations/vercel/callback`.
2. Set the three `VERCEL_INTEGRATION_*` values, `SESSION_SECRET` and `TOKEN_ENCRYPTION_KEY`.

Each user then connects their own Vercel account from the website.

</details>

<details>
<summary><b>Run it in production</b></summary>

<br />

One Node process serves both the website and the API:

```bash
npm ci
npm run build
NODE_ENV=production npx tsx --env-file=.env server/index.ts
```

Put it behind HTTPS, set `APP_URL` and `FRONTEND_URL` to your public address, and add that address in Supabase and in your Vercel integration.

</details>

### Commands

| Command | What it does |
|---|---|
| `npm run dev` | Start the website and the API |
| `npm test` | Run the tests |
| `npm run typecheck` | Check the types |
| `npm run build` | Build the website |
| `npm run analyze -- <folder or zip>` | Analyze a project from the terminal |
| `npm run cleanup-deploys` | Delete old test deployments |

## Project structure

```text
client/            Website: screens, pages and components
server/
  analyzer/        Extraction, detection, readiness checks and AI
  deploy/          GitHub, Render, Vercel, logs and diagnosis
  auth/  db/       Sign-in and Supabase access
  projects/        Dashboard actions
shared/plan.ts     The plan format used by both sides
supabase/          Database migrations
test-projects/     Small sample projects used by the tests
```

## Security

- **Uploaded code is never run on our server.** It is only read, and it is built on the hosting platforms.
- **`.env` files are withheld** at upload. They are never sent to an AI or pushed to GitHub.
- **Secrets are removed** from code sent to an AI and from the logs.
- **Commands are allowlisted.** Neither an uploaded file nor an AI answer can add a new one.
- **AI answers are validated** against a schema, and file paths that don't exist are dropped.
- **Vercel tokens are encrypted** with AES-256-GCM before they are saved.

## Current limits

- Databases aren't created for you yet.
- Free Render backends sleep when unused, so the first visit can take about a minute.
- Large deep learning models may not fit the free 512 MB of memory.
- Background workers, cron jobs and custom domains aren't supported.

## Contributing

Issues and pull requests are welcome. Create a branch, add tests for your change, and run `npm test` and `npm run typecheck` before you open the pull request.

## Authors

Built as a final-year project by **[Kshitij Shinde](https://github.com/XitijShinde)** and **[Rushikesh Patil](https://github.com/rushikeshh-dev)**.
