import type { PreviousProject, UpdateChoice } from "../lib/previousProject";
import { Button } from "./ui";

/** Asks whether an upload replaces a project the user already has. */
export function PreviousProjectBanner({
  previous,
  choice,
  onChoose,
}: {
  previous: PreviousProject;
  choice: UpdateChoice;
  onChoose: (choice: UpdateChoice) => void;
}) {
  const when = previous.lastDeployedAt
    ? `, last on ${new Date(previous.lastDeployedAt).toLocaleDateString(undefined, { day: "numeric", month: "short" })}`
    : "";
  const text =
    choice === "update"
      ? `This will update "${previous.name}" and keep the same link. Settings you leave blank keep their old values.`
      : choice === "new"
        ? `This will be a new project with a new link. "${previous.name}" stays as it is.`
        : `You've deployed "${previous.name}" before${when}. Is this a new version of it?`;

  return (
    <div
      role="group"
      aria-label="Update or deploy as new"
      className="flex flex-wrap items-center justify-between gap-3 rounded-row border border-accent bg-surface-1 px-4 py-3 text-sm text-text"
    >
      <span>{text}</span>
      <span className="flex flex-wrap gap-2">
        {choice !== "update" && (
          <Button look={choice === null ? "primary" : undefined} onClick={() => onChoose("update")}>
            Update existing project
          </Button>
        )}
        {choice !== "new" && <Button onClick={() => onChoose("new")}>Deploy as new project</Button>}
      </span>
    </div>
  );
}
