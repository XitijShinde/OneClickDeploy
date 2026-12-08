import { useState, type ReactNode } from "react";

export const PLATFORM_NAMES = { vercel: "Vercel", render: "Render", neon: "Neon" } as const;
export const ROLE_NAMES = { frontend: "Frontend", backend: "Backend", database: "Database" } as const;

// A card for the three new panels at the top of the results.
export function Card({ title, lead, children, id }: { title: string; lead?: string; children: ReactNode; id?: string }) {
  return (
    <section id={id} className="mt-8 border border-line bg-sheet px-4 py-5 sm:px-6 sm:py-6">
      <h2 className="font-display text-2xl font-bold">{title}</h2>
      {lead && <p className="mt-1 text-muted">{lead}</p>}
      <div className="mt-4">{children}</div>
    </section>
  );
}

// A plain section, used by the detailed sections further down the page.
export function Section({ title, lead, children }: { title: string; lead?: string; children: ReactNode }) {
  return (
    <section className="mt-12">
      <h2 className="mb-3 font-display text-2xl font-bold">{title}</h2>
      {lead && <p className="mb-4 max-w-3xl text-muted">{lead}</p>}
      {children}
    </section>
  );
}

export function Command({ label, value }: { label: string; value: string | null }) {
  if (!value) return null;
  return (
    <div className="sm:grid sm:grid-cols-[6rem_1fr] sm:gap-3">
      <dt className="text-sm text-muted">{label}</dt>
      <dd className="font-mono text-sm">{value}</dd>
    </div>
  );
}

export function PathList({ paths }: { paths: string[] }) {
  if (paths.length === 0) return null;
  return (
    <ul className="mt-2 flex flex-wrap gap-2">
      {paths.map((path) => (
        <li key={path} className="bg-route-soft px-2 py-0.5 font-mono text-xs">{path}</li>
      ))}
    </ul>
  );
}

export function PurposeList({ items }: { items: { path: string; purpose: string }[] }) {
  return (
    <dl className="max-w-3xl divide-y divide-line border-y border-line">
      {items.map((item) => (
        <div key={item.path} className="py-2 sm:grid sm:grid-cols-[14rem_1fr] sm:gap-4">
          <dt className="font-mono text-sm">{item.path}</dt>
          <dd className="text-sm text-muted sm:text-base">{item.purpose}</dd>
        </div>
      ))}
    </dl>
  );
}

export function PrimaryButton({
  children,
  onClick,
  disabled,
  title,
}: {
  children: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  title?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className="cursor-pointer bg-route px-6 py-3 font-medium text-white hover:bg-ink disabled:cursor-not-allowed disabled:bg-line disabled:text-muted"
    >
      {children}
    </button>
  );
}

export function SecondaryButton({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="cursor-pointer border border-line bg-sheet px-6 py-3 font-medium hover:border-route hover:text-route"
    >
      {children}
    </button>
  );
}

// Copies text to the clipboard and says so for a moment.
export function CopyButton({ text, label = "Copy", dark = false }: { text: string; label?: string; dark?: boolean }) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Some browsers block the clipboard; the text can still be selected by hand.
    }
  };

  return (
    <button
      type="button"
      onClick={copy}
      className={`cursor-pointer border px-2 py-0.5 text-xs ${dark ? "border-muted text-line hover:text-sheet" : "border-line bg-sheet hover:border-route hover:text-route"}`}
    >
      {copied ? "Copied" : label}
    </button>
  );
}
