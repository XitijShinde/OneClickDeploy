import { Link, useNavigate } from "react-router-dom";
import { Avatar } from "../components/Navbar";
import { Button, Card, Chip } from "../components/ui";
import { useAuth } from "../lib/auth";

export function ProfilePage() {
  const { user, signOut } = useAuth();
  const navigate = useNavigate();

  if (!user) return null;

  const handleLogout = async () => {
    await signOut();
    navigate("/", { replace: true });
  };

  return (
    <main className="mx-auto flex w-full max-w-[720px] flex-1 flex-col gap-6 px-5 py-10 sm:px-8">
      <div className="flex items-center justify-between gap-3">
        <Link to="/dashboard" className="text-sm text-muted transition-colors hover:text-text">
          ← Back to dashboard
        </Link>
      </div>

      <Card className="p-6 sm:p-8">
        <div className="flex flex-wrap items-center gap-4 border-b border-line pb-6">
          <Avatar user={user} size="lg" />
          <div className="min-w-0 flex-1">
            <h1 className="text-2xl font-medium tracking-tight text-text">{user.name}</h1>
            {user.email && <p className="font-mono text-sm text-muted">{user.email}</p>}
          </div>
        </div>

        <dl className="mt-6 space-y-4 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-4">
            <dt className="text-muted">Sign-in methods</dt>
            <dd className="flex flex-wrap gap-2">
              {user.providers.length > 0 ? (
                user.providers.map((provider) => (
                  <Chip key={provider} tone="ok">
                    {provider}
                  </Chip>
                ))
              ) : (
                <Chip tone="neutral">Passwordless</Chip>
              )}
            </dd>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <dt className="text-muted">Account ID</dt>
            <dd className="font-mono text-xs text-muted">{user.id}</dd>
          </div>
        </dl>

        <div className="mt-8 flex justify-end border-t border-line pt-5">
          <Button onClick={handleLogout}>Logout</Button>
        </div>
      </Card>
    </main>
  );
}
