import { useEffect, useState } from "react";

// Vite only exposes variables that start with VITE_ and bakes them in at BUILD time.
const API_URL = (import.meta.env.VITE_API_URL || "").replace(/\/$/, "");

function frontendPlatform() {
  const host = window.location.hostname;
  if (host === "localhost" || host === "127.0.0.1") return { label: "Local computer", ok: false };
  if (host.endsWith(".vercel.app")) return { label: "Vercel", ok: true };
  return { label: "Unknown host", ok: false };
}

export default function App() {
  const front = frontendPlatform();
  const [backend, setBackend] = useState({ state: "loading" });
  const [hits, setHits] = useState(null);
  const [hitError, setHitError] = useState("");

  async function check() {
    if (!API_URL) {
      setBackend({ state: "missing" });
      return;
    }
    setBackend({ state: "loading" });
    const t0 = performance.now();
    try {
      const r = await fetch(`${API_URL}/api/ping`);
      const data = await r.json();
      setBackend({ state: "ok", data, ms: Math.round(performance.now() - t0) });
      setHits(data.hits);
    } catch {
      setBackend({ state: "error" });
    }
  }

  useEffect(() => { check(); }, []);

  async function sendHit() {
    setHitError("");
    try {
      const r = await fetch(`${API_URL}/api/hit`, { method: "POST" });
      const data = await r.json();
      setHits(data.hits);
    } catch {
      setHitError("The click did not reach the backend.");
    }
  }

  const onRender = backend.state === "ok" && backend.data.platform === "Render";
  const allGood = front.ok && onRender;
  const pointsToLocalhost = API_URL.includes("localhost") && front.label !== "Local computer";

  return (
    <main>
      <h1>Deploy Check</h1>
      <p className="sub">One page that tells you if your frontend and backend are really deployed and talking.</p>

      <div className={"banner " + (allGood ? "good" : "wait")}>
        {allGood
          ? "Both parts are live and connected. Your deployment works."
          : "Not fully live yet. Read the three cards below to see what is missing."}
      </div>

      <section className="card">
        <h2>1. Frontend</h2>
        <p>Served from <code>{window.location.host}</code></p>
        <p className={front.ok ? "good" : "bad"}>
          {front.ok ? "Running on Vercel" : `Running on: ${front.label}`}
        </p>
      </section>

      <section className="card">
        <h2>2. Backend</h2>
        <p>Looking for it at <code>{API_URL || "(not set)"}</code></p>
        {backend.state === "loading" && <p>Checking… (a free Render server can take about a minute to wake up)</p>}
        {backend.state === "missing" && (
          <p className="bad">VITE_API_URL is missing. In Vercel add it with your Render link, then redeploy the frontend.</p>
        )}
        {backend.state === "error" && (
          <>
            <p className="bad">Could not reach the backend.</p>
            <ul>
              <li>Is the Render service live? Open its link in a new tab.</li>
              <li>Is VITE_API_URL exactly your Render link, with https:// and no slash at the end?</li>
              <li>Did you set FRONTEND_URL on Render to this page's address (CORS)?</li>
              <li>On the free plan, wait one minute and press the button below.</li>
            </ul>
          </>
        )}
        {pointsToLocalhost && <p className="bad">VITE_API_URL still points to localhost. A deployed page cannot reach your laptop.</p>}
        {backend.state === "ok" && (
          <>
            <p className={onRender ? "good" : "bad"}>
              {onRender ? "Running on Render" : `Running on: ${backend.data.platform}`}
              {backend.data.service ? ` (${backend.data.service})` : ""}
            </p>
            <p className="meta">
              Answered in {backend.ms} ms · Node {backend.data.node} · up {backend.data.uptimeSeconds}s
              <br />
              CORS allows: {backend.data.corsLockedTo}
            </p>
          </>
        )}
        <button className="ghost" onClick={check}>Check again</button>
      </section>

      <section className="card">
        <h2>3. Round trip</h2>
        <p>Click to send a message from this page to the backend. The number is stored on the server.</p>
        <button onClick={sendHit} disabled={backend.state !== "ok"}>Send a hit</button>
        <p className="big">{hits === null ? "–" : hits}</p>
        {hitError && <p className="bad">{hitError}</p>}
        <p className="meta">The free server forgets this number when it restarts.</p>
      </section>
    </main>
  );
}
