import { Link, useNavigate } from "react-router-dom";
import { Avatar } from "../components/Navbar";
import { Button, Card, Icon } from "../components/ui";
import { useAuth } from "../lib/auth";

export function DashboardPage() {
  const { user, signOut } = useAuth();
  const navigate = useNavigate();

  if (!user) return null;

  const handleLogout = async () => {
    await signOut();
    navigate("/", { replace: true });
  };

  return (
    <main className="mx-auto flex w-full max-w-[1120px] flex-1 flex-col gap-6 px-5 py-10 sm:px-8">
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-card border border-line bg-surface-1 p-6 sm:p-8">
        <div className="flex items-center gap-4">
          <Avatar user={user} size="lg" />
          <div className="min-w-0">
            <p className="font-mono text-[11px] tracking-[0.12em] text-muted uppercase">
              Dashboard
            </p>
            <h1 className="mt-1 text-2xl font-medium tracking-tight text-text sm:text-3xl">
              Welcome, {user.name}
            </h1>
            {user.email && (
              <p className="mt-0.5 truncate font-mono text-sm text-muted">{user.email}</p>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <Link
            to="/"
            className="inline-flex h-10 items-center justify-center gap-2 rounded-full bg-accent px-5 text-sm font-medium text-ink transition-colors hover:bg-text"
          >
            <Icon name="plus" size={15} />
            <span>New Deployment</span>
          </Link>
          <Button onClick={handleLogout}>Logout</Button>
        </div>
      </div>

      <Card className="p-6 sm:p-8">
        <div className="flex items-baseline justify-between gap-3">
          <h2 className="text-lg font-medium tracking-tight text-text">My Projects</h2>
          <span className="font-mono text-xs text-muted">Phase 1</span>
        </div>

        <div className="mt-6 flex flex-col items-center justify-center rounded-row border border-dashed border-line-strong bg-surface-2 px-6 py-16 text-center">
          <span className="flex h-12 w-12 items-center justify-center rounded-row border border-line bg-surface-1 text-muted">
            <Icon name="cube" size={20} />
          </span>
          <p className="mt-4 text-base font-medium text-text">No deployments yet.</p>
          <p className="mt-1 max-w-sm text-sm text-muted">
            Upload a project zip from the deployment page to analyze it and launch it to Vercel or Render.
          </p>
          <Link
            to="/"
            className="mt-6 inline-flex h-10 items-center justify-center gap-2 rounded-full border border-line-strong bg-surface-1 px-4 text-sm font-medium text-text transition-colors hover:border-accent"
          >
            <span>Go to New Deployment</span>
            <Icon name="arrow" size={15} />
          </Link>
        </div>
      </Card>
    </main>
  );
}
