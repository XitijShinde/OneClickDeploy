import { useCallback, useEffect, useState } from "react";
import type { Plan } from "../../../shared/plan";

// The name the user picks for their links. The server has the final say; these
// rules only give an answer while typing.

export type SiteNameStatus = "blank" | "invalid" | "checking" | "free" | "taken" | "unknown";

const VALID = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_LENGTH = 36;
const TYPING_PAUSE_MS = 500;

/** "My Notes (1)" becomes "my-notes-1", a safe part of a web address. */
export function toSiteName(text: string, max = MAX_LENGTH): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, max).replace(/-+$/, "");
}

const withSuffix = (name: string) => `${toSiteName(name, MAX_LENGTH - 5) || "site"}-${Math.random().toString(36).slice(2, 6).padEnd(4, "0")}`;

function suggestedName(projectName: string): string {
  const name = toSiteName(projectName);
  return name.length >= 3 ? name : withSuffix(name);
}

// Kept for the trip to the sign-in page and back.
const keyFor = (projectId: string | null) => `ocd_site_name_${projectId ?? ""}`;
function savedName(projectId: string | null): string | null {
  try {
    return window.sessionStorage.getItem(keyFor(projectId));
  } catch {
    return null;
  }
}

export function useSiteName(plan: Plan, projectId: string | null, userId: string | null, vercelConnected: boolean, getAccessToken: () => Promise<string | null>) {
  const [saved] = useState(() => savedName(projectId));
  const [name, setNameState] = useState(() => saved ?? suggestedName(plan.projectName));
  const [typed, setTyped] = useState(saved !== null);
  const [answer, setAnswer] = useState<{ name: string; status: SiteNameStatus; problem?: string } | null>(null);

  const frontend = plan.services.some((service) => service.role === "frontend" && service.platform === "vercel");
  const backend = plan.services.some((service) => service.role === "backend" && service.platform === "render");
  const valid = name.length >= 3 && name.length <= MAX_LENGTH && VALID.test(name);

  useEffect(() => {
    setAnswer(null);
    if (!valid || !userId) return;
    let current = true;
    const check = async () => {
      let result: { free?: boolean | null; problem?: string } = {};
      try {
        const token = await getAccessToken();
        const query = new URLSearchParams({ name, frontend: frontend ? "1" : "0", backend: backend ? "1" : "0" });
        const response = await fetch(`/api/site-name?${query}`, { headers: { Authorization: `Bearer ${token ?? ""}` }, credentials: "same-origin" });
        if (response.ok) result = (await response.json()) as typeof result;
      } catch {
        // Not being able to check doesn't stop a deploy. The server asks again.
      }
      if (!current) return;
      // Nobody chose the suggested name, so swap it quietly instead of asking.
      if (result.free === false && !typed) setNameState(withSuffix(name));
      else setAnswer({ name, status: result.free === false ? "taken" : result.free ? "free" : "unknown", problem: result.problem });
    };
    const timer = setTimeout(() => void check(), typed ? TYPING_PAUSE_MS : 0);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [name, typed, valid, userId, vercelConnected, frontend, backend, getAccessToken]);

  const setName = useCallback(
    (value: string) => {
      const next = value.toLowerCase().replace(/[\s_]+/g, "-");
      setNameState(next);
      setTyped(true);
      try {
        window.sessionStorage.setItem(keyFor(projectId), next);
      } catch {
        // Without storage, signing in only resets the name.
      }
    },
    [projectId],
  );

  const status: SiteNameStatus =
    name === "" ? "blank" : !valid ? "invalid" : !userId ? "unknown" : answer?.name === name ? answer.status : "checking";

  return {
    name,
    setName,
    status,
    problem: status === "taken" ? answer?.problem : undefined,
    pickAnother: () => setName(withSuffix(name)),
    addresses: [
      ...(frontend ? [`${name}.vercel.app`] : []),
      ...(backend ? [`${name}${frontend ? "-api" : ""}.onrender.com`] : []),
    ],
    blocksDeploy: status === "invalid" || status === "checking" || status === "taken",
  };
}
