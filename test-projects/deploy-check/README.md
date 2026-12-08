# Deploy Check

A tiny two-part project to test that your platform really puts the **backend on Render** and the **frontend on Vercel** and connects them.

- `server/` is an Express API (needs a running server, so it goes to Render).
- `client/` is a React + Vite page (static files after the build, so it goes to Vercel).

The page shows three cards: where the frontend runs, where the backend runs, and a button that proves a message goes from the page to the server.

## Run on your laptop first
1. `cd server && npm install && npm start`  (runs on port 3000)
2. `cd client && npm install && cp .env.example .env && npm run dev`
3. Open the link Vite prints. Backend card should say "Local computer".

## What a correct deployment looks like
- Backend: Render, root folder `server`, build `npm install`, start `npm start`.
- Frontend: Vercel, root folder `client`, build `npm run build`, output `dist`, env var `VITE_API_URL` = your Render link (https, no trailing slash).
- Then on Render set `FRONTEND_URL` = your Vercel link and redeploy the backend.
- Open the Vercel link: the banner turns green and the cards say "Running on Vercel" and "Running on Render".

Deploy order matters: backend first (to get its link), then frontend, then FRONTEND_URL.
