import { useCallback, useEffect, useState } from "react";

// Updating a project that was deployed before. Two ways in: the dashboard's
// "Upload new version", which picks the project first, or the server noticing
// that a fresh upload looks like one of the user's own projects.

export type PreviousProject = {
  id: string;
  name: string;
  lastDeployedAt?: string | null;
  liveUrl?: string | null;
};

// "update" keeps the old link, "new" makes a new one, null means not asked yet.
export type UpdateChoice = "update" | "new" | null;

const TARGET_KEY = "ocd_update_target";

/** Remembers the project picked in the dashboard, across the trip to the upload page. */
export function saveUpdateTarget(target: PreviousProject | null) {
  try {
    if (target) window.sessionStorage.setItem(TARGET_KEY, JSON.stringify(target));
    else window.sessionStorage.removeItem(TARGET_KEY);
  } catch {
    // Without storage, the check after the upload still finds the project.
  }
}

function savedUpdateTarget(): PreviousProject | null {
  try {
    return JSON.parse(window.sessionStorage.getItem(TARGET_KEY) ?? "null") as PreviousProject | null;
  } catch {
    return null;
  }
}

export function usePreviousProject(projectId: string | null, userId: string | null, getAccessToken: () => Promise<string | null>) {
  const [target, setTarget] = useState(savedUpdateTarget);
  const [found, setFound] = useState<PreviousProject | null>(null);
  const [choice, setChoice] = useState<UpdateChoice>(null);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    setFound(null);
    setChoice(null);
    setChecking(false);
    if (!projectId || !userId || target) return;

    let current = true;
    setChecking(true);
    const check = async () => {
      try {
        const token = await getAccessToken();
        const response = await fetch(`/api/projects/${projectId}/previous`, {
          headers: { Authorization: `Bearer ${token ?? ""}` },
          credentials: "same-origin",
        });
        const data = response.ok ? ((await response.json()) as { previous: PreviousProject | null }) : null;
        if (current) setFound(data?.previous ?? null);
      } catch {
        // Not being able to check only means we don't ask.
      } finally {
        if (current) setChecking(false);
      }
    };
    void check();
    return () => {
      current = false;
    };
  }, [projectId, userId, target, getAccessToken]);

  const clear = useCallback(() => {
    saveUpdateTarget(null);
    setTarget(null);
  }, []);

  return {
    target,
    previous: target ?? found,
    choice: choice ?? (target ? ("update" as const) : null),
    setChoice,
    checking,
    clear,
  };
}
