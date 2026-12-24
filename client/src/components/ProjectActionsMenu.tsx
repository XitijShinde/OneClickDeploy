import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { setSavedProjectId } from "../lib/analysis";
import { saveUpdateTarget } from "../lib/previousProject";
import { Button, Spinner } from "./ui";

export type ProjectModalKind = "redeploy" | "rename" | "archive" | "restore" | "delete" | null;

export type ProjectActionCallbacks = {
  onRedeploy: () => Promise<void>;
  onRename: (newName: string) => Promise<void>;
  onArchive: () => Promise<void>;
  onRestore: () => Promise<void>;
  onDeleteVercel: (confirmName: string) => Promise<void>;
  onSync?: () => Promise<void>;
};

/** Opens the upload page, set to update this project instead of making a new one. */
export function useUploadNewVersion(project: { id: string; name: string }) {
  const navigate = useNavigate();
  return () => {
    setSavedProjectId(null); // Otherwise the last upload would open instead.
    saveUpdateTarget({ id: project.id, name: project.name });
    navigate("/");
  };
}

export function ProjectActionsMenu({
  projectId,
  projectName,
  liveUrl,
  hasVercel,
  hasRender,
  isArchived,
  isDeletedOnProvider,
  busy,
  callbacks,
}: {
  projectId: string;
  projectName: string;
  liveUrl?: string | null;
  hasVercel: boolean;
  hasRender: boolean;
  isArchived: boolean;
  isDeletedOnProvider: boolean;
  busy: boolean;
  callbacks: ProjectActionCallbacks;
}) {
  const uploadNewVersion = useUploadNewVersion({ id: projectId, name: projectName });
  const [menuOpen, setMenuOpen] = useState(false);
  const [modal, setModal] = useState<ProjectModalKind>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointer = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const openModal = (kind: ProjectModalKind) => {
    setMenuOpen(false);
    setModal(kind);
  };

  return (
    <>
      <div ref={menuRef} className="relative">
        <button
          type="button"
          onClick={() => setMenuOpen((prev) => !prev)}
          disabled={busy}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label={`Actions for ${projectName}`}
          className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border border-line bg-surface-1 text-muted transition-colors hover:border-line-strong hover:text-text disabled:cursor-not-allowed disabled:opacity-50"
        >
          <span aria-hidden="true" className="text-base leading-none tracking-tighter">⋯</span>
        </button>

        {menuOpen && (
          <div
            role="menu"
            className="absolute right-0 z-30 mt-2 w-56 rounded-row border border-line-strong bg-surface-1 p-1.5 shadow-lg"
          >
            <Link
              role="menuitem"
              to={`/dashboard/projects/${encodeURIComponent(projectId)}`}
              onClick={() => setMenuOpen(false)}
              className="flex w-full items-center rounded-md px-3 py-2 text-left text-xs text-text transition-colors hover:bg-surface-2"
            >
              View details &amp; history
            </Link>

            {liveUrl && (
              <a
                role="menuitem"
                href={liveUrl}
                target="_blank"
                rel="noreferrer noopener"
                onClick={() => setMenuOpen(false)}
                className="flex w-full items-center rounded-md px-3 py-2 text-left text-xs text-text transition-colors hover:bg-surface-2"
              >
                Open live website
              </a>
            )}

            {hasVercel && callbacks.onSync && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  void callbacks.onSync?.();
                }}
                className="flex w-full cursor-pointer items-center rounded-md px-3 py-2 text-left text-xs text-text transition-colors hover:bg-surface-2"
              >
                Refresh status from Vercel
              </button>
            )}

            {!isArchived && !isDeletedOnProvider && (
              <button
                type="button"
                role="menuitem"
                onClick={uploadNewVersion}
                className="flex w-full cursor-pointer items-center rounded-md px-3 py-2 text-left text-xs text-accent transition-colors hover:bg-surface-2"
              >
                Upload new version
              </button>
            )}

            {hasVercel && !isArchived && !isDeletedOnProvider && (
              <button
                type="button"
                role="menuitem"
                onClick={() => openModal("redeploy")}
                className="flex w-full cursor-pointer items-center rounded-md px-3 py-2 text-left text-xs text-text transition-colors hover:bg-surface-2"
              >
                Rebuild same code
              </button>
            )}

            <div className="my-1 h-px bg-line" role="separator" />

            <button
              type="button"
              role="menuitem"
              onClick={() => openModal("rename")}
              className="flex w-full cursor-pointer items-center rounded-md px-3 py-2 text-left text-xs text-text transition-colors hover:bg-surface-2"
            >
              Rename project
            </button>

            {isArchived ? (
              <button
                type="button"
                role="menuitem"
                onClick={() => openModal("restore")}
                className="flex w-full cursor-pointer items-center rounded-md px-3 py-2 text-left text-xs text-text transition-colors hover:bg-surface-2"
              >
                Restore to dashboard
              </button>
            ) : (
              <button
                type="button"
                role="menuitem"
                onClick={() => openModal("archive")}
                className="flex w-full cursor-pointer items-center rounded-md px-3 py-2 text-left text-xs text-warn-text transition-colors hover:bg-surface-2"
              >
                Archive from dashboard
              </button>
            )}

            {hasVercel && !isDeletedOnProvider && (
              <>
                <div className="my-1 h-px bg-line" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => openModal("delete")}
                  className="flex w-full cursor-pointer items-center rounded-md px-3 py-2 text-left text-xs text-bad-text transition-colors hover:bg-bad-bg"
                >
                  Delete hosted Vercel project…
                </button>
              </>
            )}
          </div>
        )}
      </div>

      {modal && (
        <ProjectActionModal
          kind={modal}
          projectName={projectName}
          hasRender={hasRender}
          onClose={() => setModal(null)}
          callbacks={callbacks}
        />
      )}
    </>
  );
}

export function ProjectActionModal({
  kind,
  projectName,
  hasRender,
  onClose,
  callbacks,
}: {
  kind: Exclude<ProjectModalKind, null>;
  projectName: string;
  hasRender: boolean;
  onClose: () => void;
  callbacks: ProjectActionCallbacks;
}) {
  const [nameInput, setNameInput] = useState(projectName);
  const [confirmInput, setConfirmInput] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !submitting) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, submitting]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);
    if (kind === "rename") {
      const trimmed = nameInput.trim();
      if (!trimmed || trimmed.length > 120) {
        setFormError("Enter a project name between 1 and 120 characters.");
        return;
      }
    }
    if (kind === "delete" && confirmInput.trim() !== projectName) {
      setFormError(`Type "${projectName}" exactly to confirm deletion.`);
      return;
    }

    setSubmitting(true);
    try {
      if (kind === "redeploy") await callbacks.onRedeploy();
      else if (kind === "rename") await callbacks.onRename(nameInput.trim());
      else if (kind === "archive") await callbacks.onArchive();
      else if (kind === "restore") await callbacks.onRestore();
      else if (kind === "delete") await callbacks.onDeleteVercel(confirmInput.trim());
      onClose();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Action failed. Please try again.");
    } finally {
      setSubmitting(false);
    }
  };

  const title =
    kind === "redeploy"
      ? "Rebuild same code"
      : kind === "rename"
        ? "Rename project"
        : kind === "archive"
          ? "Archive from dashboard"
          : kind === "restore"
            ? "Restore project"
            : "Delete hosted Vercel project";

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="project-action-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink/80 p-4 backdrop-blur-sm"
    >
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-md rounded-card border border-line-strong bg-surface-1 p-6 shadow-2xl"
      >
        <h2 id="project-action-title" className="text-lg font-medium tracking-tight text-text">
          {title}
        </h2>

        {kind === "redeploy" && (
          <div className="mt-3 space-y-2 text-sm text-muted">
            <p>
              Trigger a fresh Vercel build from the existing deployment for{" "}
              <span className="font-medium text-text">{projectName}</span>.
            </p>
            <p className="rounded-row border border-line bg-surface-2 px-3 py-2 text-xs text-muted">
              This uses the code already stored on Vercel. If you changed your code, choose "Upload new version" instead.
            </p>
          </div>
        )}

        {kind === "rename" && (
          <div className="mt-3 space-y-3">
            <p className="text-xs text-muted">
              Changes the display name inside OneClick Deploy only. Your hosted Vercel project name and URL stay unchanged.
            </p>
            <div>
              <label htmlFor="rename-project-input" className="mb-1.5 block text-xs text-muted">
                Project name
              </label>
              <input
                id="rename-project-input"
                type="text"
                autoFocus
                maxLength={120}
                value={nameInput}
                onChange={(event) => setNameInput(event.target.value)}
                disabled={submitting}
                className="h-10 w-full rounded-row border border-line bg-surface-2 px-3.5 text-sm text-text focus:border-accent"
              />
            </div>
          </div>
        )}

        {kind === "archive" && (
          <div className="mt-3 space-y-2 text-sm text-muted">
            <p>
              Hide <span className="font-medium text-text">{projectName}</span> from your active dashboard.
            </p>
            <p className="rounded-row border border-warn-line bg-warn-bg px-3 py-2 text-xs text-warn-text">
              Archiving does not delete or stop your hosted website. Deployment history is kept and you can restore the project anytime from the Archived filter.
            </p>
          </div>
        )}

        {kind === "restore" && (
          <p className="mt-3 text-sm text-muted">
            Restore <span className="font-medium text-text">{projectName}</span> back to your active dashboard list.
          </p>
        )}

        {kind === "delete" && (
          <div className="mt-3 space-y-3">
            <div className="rounded-row border border-bad-line bg-bad-bg px-3.5 py-2.5 text-xs leading-relaxed text-bad-text">
              This permanently deletes the hosted project on Vercel along with all of its deployments and associated Vercel domains. Your live website will become unavailable.
              {hasRender && (
                <span className="mt-1.5 block font-medium">
                  Your Render backend will NOT be deleted by this action.
                </span>
              )}
            </div>
            <p className="text-xs text-muted">
              OneClick Deploy keeps your historical deployment records for audit purposes. Type{" "}
              <code className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-text">
                {projectName}
              </code>{" "}
              to confirm.
            </p>
            <div>
              <label htmlFor="delete-confirm-input" className="sr-only">
                Confirm project name
              </label>
              <input
                id="delete-confirm-input"
                type="text"
                autoFocus
                autoComplete="off"
                placeholder={projectName}
                value={confirmInput}
                onChange={(event) => setConfirmInput(event.target.value)}
                disabled={submitting}
                className="h-10 w-full rounded-row border border-bad-line bg-surface-2 px-3.5 font-mono text-sm text-text placeholder:text-dim focus:border-bad"
              />
            </div>
          </div>
        )}

        {formError && (
          <p role="alert" className="mt-3 rounded-row border border-bad-line bg-bad-bg px-3 py-2 text-xs text-bad-text">
            {formError}
          </p>
        )}

        <div className="mt-5 flex flex-wrap justify-end gap-2.5">
          <Button type="button" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          {kind === "delete" ? (
            <Button
              type="submit"
              disabled={submitting || confirmInput.trim() !== projectName}
              className="border-bad-line bg-bad-bg text-bad-text hover:border-bad"
            >
              {submitting && <Spinner />}
              <span>Delete on Vercel</span>
            </Button>
          ) : (
            <Button type="submit" look="primary" disabled={submitting}>
              {submitting && <Spinner />}
              <span>
                {kind === "redeploy"
                  ? "Rebuild"
                  : kind === "rename"
                    ? "Save name"
                    : kind === "archive"
                      ? "Archive project"
                      : "Restore project"}
              </span>
            </Button>
          )}
        </div>
      </form>
    </div>
  );
}
