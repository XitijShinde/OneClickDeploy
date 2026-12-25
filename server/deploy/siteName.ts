import type { FetchLike } from "./github.js";
import { findServiceByName, type RenderOptions } from "./render.js";
import { getProject } from "./vercel.js";
import type { VercelAuth } from "./vercelAuth.js";

// The name a user picks for their links. One name gives both addresses:
// "notes" becomes notes.vercel.app and notes-api.onrender.com.

export type SiteParts = { frontend: boolean; backend: boolean };

export type NameCheck = {
  free: boolean | null; // Null when we couldn't find out.
  addresses: string[];
  problem?: string;
};

const TIMEOUT_MS = 6_000;

/** The name if it can be part of a web address, or null. */
export function validSiteName(value: unknown): string | null {
  if (typeof value !== "string" || value.length < 3 || value.length > 36) return null;
  return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(value) ? value : null;
}

/** A website and its backend can't share a name, so the backend gets "-api". */
export function renderNameFor(name: string, parts: SiteParts): string {
  return parts.frontend ? `${name}-api` : name;
}

export function addressesFor(name: string, parts: SiteParts): string[] {
  return [
    ...(parts.frontend ? [`${name}.vercel.app`] : []),
    ...(parts.backend ? [`${renderNameFor(name, parts)}.onrender.com`] : []),
  ];
}

// Both hosts answer an unused address with their own "nothing here" reply.
// Anything else, even an error or a slow answer, means somebody has it.
async function isAddressFree(address: string, fetchImpl: FetchLike): Promise<boolean | null> {
  try {
    const response = await fetchImpl(`https://${address}`, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
    void response.body?.cancel().catch(() => {});
    if (response.status !== 404) return false;
    return address.endsWith(".vercel.app")
      ? response.headers.get("x-vercel-error") === "DEPLOYMENT_NOT_FOUND"
      : response.headers.get("x-render-routing") === "no-server";
  } catch (error) {
    // A sleeping Render backend holds the request while it wakes up.
    return error instanceof Error && error.name === "TimeoutError" ? false : null;
  }
}

/**
 * Can this name be used? It is a good guess, not a promise: only the host
 * decides when the project is created. The account checks matter most, because
 * deploying to a Vercel project that already exists would replace that site.
 */
export async function checkSiteName(
  name: string,
  parts: SiteParts,
  options: { vercel?: VercelAuth | null; render?: RenderOptions; fetchImpl?: FetchLike } = {},
): Promise<NameCheck> {
  const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const addresses = addressesFor(name, parts);
  const vercel = parts.frontend ? options.vercel : null;

  const [ownProject, ownService, ...free] = await Promise.all([
    vercel ? getProject(vercel.token, name, vercel.teamId, fetchImpl).then(Boolean, () => null) : false,
    parts.backend ? findServiceByName(renderNameFor(name, parts), { fetchImpl, ...options.render }).then(Boolean, () => null) : false,
    ...addresses.map((address) => isAddressFree(address, fetchImpl)),
  ]);

  if (ownProject) return { free: false, addresses, problem: `You already have a project called "${name}" on Vercel. Pick another name.` };
  const taken = addresses.find((address, index) => free[index] === false || (ownService && address.endsWith(".onrender.com")));
  if (taken) return { free: false, addresses, problem: `${taken} is already taken. Pick another name.` };
  return { free: [ownProject, ownService, ...free].includes(null) ? null : true, addresses };
}

/** Said when the host gave a different address from the one the user picked. */
export function addressNote(url: string | null | undefined, wanted: string | undefined): string {
  if (!url || !wanted || new URL(url).host === wanted) return "";
  return ` (${wanted} wasn't available, so the host picked this address)`;
}
