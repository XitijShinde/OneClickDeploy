import { Icon } from "./Icon";

// Two rings turning in opposite directions around a breathing block.
export function OrbitLoader({ size = 300 }: { size?: number }) {
  return (
    <div className="relative" style={{ width: size, height: size }} aria-hidden="true">
      <div className="absolute inset-0 animate-orbit-reverse rounded-full border border-dashed border-line-strong" />
      <div className="absolute inset-[34px] animate-orbit rounded-full border border-line-strong">
        <span className="absolute top-0 left-1/2 flex h-[30px] w-[30px] -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-ok-tint">
          <span className="h-[18px] w-[18px] rounded-full bg-accent" />
        </span>
      </div>
      <div className="absolute inset-[92px] flex animate-breathe items-center justify-center rounded-[30px] bg-text text-ink">
        <Icon name="cube" size={38} />
      </div>
    </div>
  );
}
