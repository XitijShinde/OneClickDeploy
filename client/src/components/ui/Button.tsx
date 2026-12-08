import type { ReactNode } from "react";

// Three looks: primary (lime, the one action that matters), ghost (bordered,
// everything else) and inverse (ink on the off-white verdict card).

const LOOKS = {
  primary: "bg-accent text-ink hover:bg-text disabled:bg-surface-2 disabled:text-dim",
  ghost: "border border-line text-text hover:border-line-strong disabled:text-dim",
  inverse: "bg-ink text-accent hover:text-text disabled:text-dim",
} as const;

const SIZES = {
  md: "h-10 px-4 text-sm",
  lg: "h-12 px-6 text-[15px]",
} as const;

type Props = {
  children: ReactNode;
  look?: keyof typeof LOOKS;
  size?: keyof typeof SIZES;
  onClick?: () => void;
  disabled?: boolean;
  title?: string;
  className?: string;
  type?: "button" | "submit";
};

export function Button({ children, look = "ghost", size = "md", onClick, disabled, title, className = "", type = "button" }: Props) {
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={`inline-flex cursor-pointer items-center justify-center gap-2 rounded-full font-medium whitespace-nowrap transition-colors disabled:cursor-not-allowed ${LOOKS[look]} ${SIZES[size]} ${className}`}
    >
      {children}
    </button>
  );
}

// A link that looks like a button, for "Open" and live URLs.
export function ButtonLink({ children, href, look = "ghost", size = "md", className = "" }: Omit<Props, "onClick" | "disabled" | "type"> & { href: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      className={`inline-flex items-center justify-center gap-2 rounded-full font-medium whitespace-nowrap transition-colors ${LOOKS[look]} ${SIZES[size]} ${className}`}
    >
      {children}
    </a>
  );
}
