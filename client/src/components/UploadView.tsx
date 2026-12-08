import { useRef, useState, type DragEvent } from "react";

// The first screen: drop a zip, or pick one.

export function UploadView({ error, onFile }: { error?: string | null; onFile: (file: File) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files[0];
    if (file) onFile(file);
  };

  return (
    <>
      <h1 className="max-w-2xl font-display text-5xl leading-[1.02] font-extrabold tracking-tight sm:text-7xl">
        See where your project should go live.
      </h1>
      <p className="mt-5 max-w-xl text-lg text-muted">
        Upload a project zip. We read it, check what would break once it is hosted, and say where each
        part should run.
      </p>

      <div
        data-testid="dropzone"
        onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        className={`mt-10 border-2 border-dashed px-6 py-14 text-center transition-colors sm:py-20 ${dragging ? "border-route bg-route-soft" : "border-line bg-sheet"}`}
      >
        <p className="font-display text-2xl font-bold">Drop your zip here</p>
        <button
          type="button"
          onClick={() => input.current?.click()}
          className="mt-5 cursor-pointer bg-route px-6 py-3 font-medium text-white hover:bg-ink"
        >
          Choose zip file
        </button>
        <p className="mt-4 text-sm text-muted">Up to 100 MB. Your .env files are never read.</p>
        <input
          ref={input}
          type="file"
          accept=".zip,application/zip"
          aria-label="Project zip file"
          className="sr-only"
          tabIndex={-1}
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) onFile(file);
          }}
        />
      </div>

      {error && <p role="alert" className="mt-4 font-medium text-bad">{error}</p>}
    </>
  );
}
