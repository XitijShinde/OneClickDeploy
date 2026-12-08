import { useId, useState, type ReactNode } from "react";
import { Icon } from "./Icon";

// A row that opens to show more. The header stays a real button.
export function Collapsible({
  header,
  children,
  defaultOpen = false,
  open: controlled,
  onToggle,
  className = "",
}: {
  header: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
  open?: boolean;
  onToggle?: (open: boolean) => void;
  className?: string;
}) {
  const [own, setOwn] = useState(defaultOpen);
  const open = controlled ?? own;
  const id = useId();

  const toggle = () => {
    setOwn(!open);
    onToggle?.(!open);
  };

  return (
    <div className={className}>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        aria-controls={id}
        className="flex w-full cursor-pointer items-center gap-3 text-left"
      >
        <span className="min-w-0 flex-1">{header}</span>
        <Icon name="chevron" size={14} className={`text-muted transition-transform ${open ? "rotate-90" : ""}`} />
      </button>
      {open && (
        <div id={id} className="animate-rise">
          {children}
        </div>
      )}
    </div>
  );
}
