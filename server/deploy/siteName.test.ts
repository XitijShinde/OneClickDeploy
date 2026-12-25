import { describe, expect, it } from "vitest";
import type { FetchLike } from "./github.js";
import { deployToRender } from "./render.js";
import { addressNote, addressesFor, checkSiteName, validSiteName } from "./siteName.js";

const both = { frontend: true, backend: true };
const render = { apiKey: "k", ownerId: "tea-1", pollMs: 0 };
const vercel = { token: "t", ownedByServer: false };

/** Hosts where nothing exists, except what the test adds. */
function hosts(extra: Record<string, () => Response | Promise<Response>> = {}): FetchLike {
  return async (url) => {
    const found = Object.entries(extra).find(([part]) => url.includes(part));
    if (found) return found[1]();
    if (url.includes("api.vercel.com")) return new Response("{}", { status: 404 });
    if (url.includes("api.render.com")) return new Response("[]");
    return new Response("", { status: 404, headers: url.includes("vercel.app") ? { "x-vercel-error": "DEPLOYMENT_NOT_FOUND" } : { "x-render-routing": "no-server" } });
  };
}
const check = (extra?: Parameters<typeof hosts>[0], parts = both) => checkSiteName("notes", parts, { vercel, render, fetchImpl: hosts(extra) });

describe("the site name", () => {
  it("only accepts names that work in a web address", () => {
    expect(["my-notes", "abc", "app2"].map(validSiteName)).toEqual(["my-notes", "abc", "app2"]);
    for (const bad of ["", "ab", "My-Notes", "a--b", "-notes", "notes-", "a.b.evil.com", "x/../y", "a".repeat(37), 5, null, ["abc"]]) expect(validSiteName(bad)).toBeNull();
  });

  it("gives one address per part", () => {
    expect(addressesFor("notes", both)).toEqual(["notes.vercel.app", "notes-api.onrender.com"]);
    expect(addressesFor("notes", { frontend: false, backend: true })).toEqual(["notes.onrender.com"]);
    expect(addressesFor("notes", { frontend: true, backend: false })).toEqual(["notes.vercel.app"]);
  });

  it("is free when both hosts say nothing is there", async () => {
    expect(await check()).toEqual({ free: true, addresses: ["notes.vercel.app", "notes-api.onrender.com"] });
  });

  it("is taken when either address is in use, even by a sleeping backend", async () => {
    expect((await check({ "notes.vercel.app": () => new Response("hi") })).problem).toContain("notes.vercel.app");
    // The app's own 404 page doesn't mean the address is free.
    expect((await check({ "notes-api.onrender.com": () => new Response("", { status: 404 }) })).free).toBe(false);
    const slow = () => Promise.reject(Object.assign(new Error("slow"), { name: "TimeoutError" }));
    expect((await check({ "notes-api.onrender.com": slow })).free).toBe(false);
  });

  it("is taken when the account already has a project with that name", async () => {
    const project = { "/v9/projects/notes": () => new Response(JSON.stringify({ id: "prj_1", name: "notes" })) };
    expect((await check(project)).problem).toContain("already have a project");
    const service = { "/services?name=": () => new Response(JSON.stringify([{ service: { id: "srv-1", name: "notes-api" } }])) };
    expect((await check(service)).free).toBe(false);
  });

  it("doesn't claim to know when a host can't be reached", async () => {
    expect((await check({ "notes.vercel.app": () => Promise.reject(new Error("offline")) })).free).toBeNull();
    expect((await check({ "api.vercel.com": () => new Response("{}", { status: 500 }) })).free).toBeNull();
  });

  it("explains a different address, and stays quiet otherwise", () => {
    expect(addressNote("https://notes-x1.vercel.app", "notes.vercel.app")).toContain("notes.vercel.app wasn't available");
    expect(addressNote("https://notes.vercel.app/", "notes.vercel.app")).toBe("");
    expect(addressNote("https://notes.vercel.app", undefined)).toBe("");
  });

  it("never takes over another project's service after a dropped connection", async () => {
    let posts = 0;
    const fetchImpl: FetchLike = async (url, init) => {
      if (init?.method === "POST") {
        if (++posts === 1) throw new Error("dropped");
        return new Response(JSON.stringify({ message: "name already in use" }), { status: 400 });
      }
      return new Response(JSON.stringify([{ service: { id: "srv-other", name: "notes", repo: "https://github.com/bot/someone-else" } }]));
    };
    const request = { name: "notes", repoUrl: "https://github.com/bot/mine", branch: "main", rootDir: "", runtime: "node" as const, buildCommand: null, startCommand: "npm start", envVars: {} };
    await expect(deployToRender(request, undefined, { ...render, wakeTimeoutMs: 0, fetchImpl })).rejects.toThrow("name already in use");
  });
});
