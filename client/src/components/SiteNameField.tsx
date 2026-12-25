import type { useSiteName } from "../lib/siteName";
import { Button, Icon } from "./ui";

/** Lets the user pick the name in their links before deploying. */
export function SiteNameField({ site }: { site: ReturnType<typeof useSiteName> }) {
  const bad = site.status === "invalid" || site.status === "taken";
  const message = {
    blank: "Left blank, we'll pick a name for you.",
    invalid: "Use 3 to 36 letters, numbers and single hyphens, like my-notes-app.",
    checking: "Checking if it's free…",
    free: "Looks free",
    taken: site.problem ?? "That name is already taken.",
    unknown: "We'll check this name when you deploy.",
  }[site.status];

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 rounded-row border border-line bg-surface-1 px-4 py-2.5 text-sm">
      <label htmlFor="site-name" className="font-medium">
        Site name
      </label>
      <input
        id="site-name"
        value={site.name}
        onChange={(event) => site.setName(event.target.value)}
        maxLength={36}
        spellCheck={false}
        autoComplete="off"
        autoCapitalize="none"
        aria-invalid={bad}
        aria-describedby="site-name-status"
        className={`h-9 w-60 rounded-row border bg-surface-2 px-3 font-mono text-sm ${bad ? "border-bad-line" : "border-line focus:border-line-strong"}`}
      />
      <span id="site-name-status" role="status" className={`flex items-center gap-1.5 ${bad ? "text-bad-text" : "text-muted"}`}>
        {site.status === "free" && <Icon name="check" size={14} className="text-accent" />}
        {message}
      </span>
      {site.status === "taken" && <Button onClick={site.pickAnother}>Suggest one</Button>}
      {!bad && site.status !== "blank" && <span className="font-mono text-xs text-muted sm:ml-auto">{site.addresses.join("  ·  ")}</span>}
    </div>
  );
}
