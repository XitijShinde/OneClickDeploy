import { createContext, useContext, type ReactNode } from "react";
import { Logo, Stepper } from "./ui";

// The logo goes back to the upload page. App supplies what "go home" means.
export const HomeContext = createContext<(() => void) | null>(null);

// The bar on every screen after Upload: where you are, and what you can do.
export function TopBar({
  step,
  title,
  meta,
  actions,
}: {
  step: number;
  title: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
}) {
  const goHome = useContext(HomeContext);
  return (
    <header className="mx-auto grid w-full max-w-[1320px] grid-cols-1 items-center gap-4 px-8 py-5 lg:grid-cols-[1fr_auto_1fr]">
      <div className="flex min-w-0 items-center gap-3">
        {goHome ? (
          <button
            type="button"
            onClick={goHome}
            aria-label="Back to upload"
            title="Back to upload"
            className="cursor-pointer rounded-[8px]"
          >
            <Logo name={null} />
          </button>
        ) : (
          <Logo name={null} />
        )}
        <span aria-hidden="true" className="text-dim">
          /
        </span>
        <span className="truncate text-[17px] font-medium tracking-tight">
          {title}
        </span>
        {meta && (
          <span className="hidden truncate font-mono text-xs text-muted xl:inline">
            {meta}
          </span>
        )}
      </div>
      <Stepper current={step} />
      <div className="flex flex-wrap items-center gap-3 lg:flex-nowrap lg:justify-end">
        {actions}
      </div>
    </header>
  );
}
