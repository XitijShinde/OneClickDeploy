# One-Click Deploy

The analyzer scans a project zip, summarizes it, and recommends where to deploy it. It uses rules first and calls Claude only when the rules are unsure.

## Setup

1. Install Node.js 22 or newer.
2. Run `npm install`.
3. Copy `.env.example` to `.env`. Add a free `GEMINI_API_KEY` from
   https://aistudio.google.com/apikey to enable the AI analysis and the
   detailed explanation. Set `LLM_PROVIDER=anthropic` with `ANTHROPIC_API_KEY`
   to use Claude instead.

## Commands

- `npm test`: run the tests
- `npm run dev`: start the website at http://localhost:5173 and the API on port 3001
- `npm run analyze -- test-projects/fullstack-express`: analyze a folder or zip
- `npm run analyze -- my-project.zip --ai`: always ask Claude to write the summary

## API

- `POST /api/projects/upload`: send a zip in the `file` field. Returns `{ "projectId": "..." }`.
- `POST /api/projects/:id/analyze`: returns the plan. Add `?ai=always` to always use Claude.

The plan format is in `shared/plan.ts`.
