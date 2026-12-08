export function Logo({ name = "oneclickdeploy" }: { name?: string | null }) {
  return (
    <span className="flex items-center gap-3">
      <span aria-hidden="true" className="flex h-7 w-7 items-center justify-center rounded-[8px] bg-accent">
        <span className="h-2.5 w-2.5 rounded-full bg-ink" />
      </span>
      {name && <span className="text-[17px] font-medium tracking-tight">{name}</span>}
    </span>
  );
}
