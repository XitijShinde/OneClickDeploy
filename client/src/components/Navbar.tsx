import { useEffect, useRef, useState } from "react";
import { Link, NavLink, useNavigate } from "react-router-dom";
import { useAuth, userInitials, type AppUser } from "../lib/auth";
import { SnowButton } from "./Snow";
import { Logo } from "./ui";

function Avatar({ user, size = "sm" }: { user: AppUser; size?: "sm" | "lg" }) {
  const [imgFailed, setImgFailed] = useState(false);
  const dims = size === "lg" ? "h-12 w-12 text-base" : "h-8 w-8 text-xs";

  if (user.avatarUrl && !imgFailed) {
    return (
      <img
        src={user.avatarUrl}
        alt={user.name}
        referrerPolicy="no-referrer"
        onError={() => setImgFailed(true)}
        className={`${dims} shrink-0 rounded-full border border-line object-cover`}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className={`${dims} flex shrink-0 items-center justify-center rounded-full border border-line-strong bg-surface-2 font-mono font-medium text-text`}
    >
      {userInitials(user)}
    </span>
  );
}

export { Avatar };

const navLinkClass = ({ isActive }: { isActive: boolean }) =>
  `text-sm transition-colors ${isActive ? "font-medium text-text" : "text-muted hover:text-text"}`;

export function Navbar({ onHomeClick }: { onHomeClick?: () => void }) {
  const { user, loading, signOut } = useAuth();
  const navigate = useNavigate();
  const [menuOpen, setMenuOpen] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenuOpen(false);
        setMobileOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  const handleLogout = async () => {
    setMenuOpen(false);
    setMobileOpen(false);
    await signOut();
    navigate("/", { replace: true });
  };

  return (
    <header className="relative z-40 border-b border-line bg-bg">
      <div className="mx-auto flex h-16 w-full max-w-[1320px] items-center justify-between gap-4 px-5 sm:px-8">
        <Link
          to="/"
          onClick={onHomeClick}
          className="rounded-[8px] focus-visible:outline-2 focus-visible:outline-accent"
        >
          <Logo />
        </Link>

        <SnowButton />

        {/* Desktop navigation */}
        <nav aria-label="Main navigation" className="hidden items-center gap-6 md:flex">
          <NavLink to="/" end onClick={onHomeClick} className={navLinkClass}>
            Home
          </NavLink>
          <NavLink to="/dashboard" className={navLinkClass}>
            Dashboard
          </NavLink>

          {loading ? (
            <span className="h-9 w-24 rounded-full border border-line bg-surface-1" aria-hidden="true" />
          ) : user ? (
            <div ref={menuRef} className="relative">
              <button
                type="button"
                onClick={() => setMenuOpen((open) => !open)}
                aria-expanded={menuOpen}
                aria-haspopup="menu"
                aria-label="Open profile menu"
                className="flex cursor-pointer items-center gap-2.5 rounded-full border border-line bg-surface-1 py-1 pr-3 pl-1 text-sm transition-colors hover:border-line-strong"
              >
                <Avatar user={user} />
                <span className="max-w-[140px] truncate">{user.name}</span>
              </button>

              {menuOpen && (
                <div
                  role="menu"
                  aria-label="Account options"
                  className="absolute top-[calc(100%+8px)] right-0 z-50 w-60 rounded-card border border-line-strong bg-surface-1 p-2"
                >
                  <div className="border-b border-line px-3 py-2.5">
                    <p className="truncate text-sm font-medium text-text">{user.name}</p>
                    {user.email && <p className="truncate font-mono text-xs text-muted">{user.email}</p>}
                  </div>
                  <div className="mt-1.5 flex flex-col gap-0.5">
                    <Link
                      role="menuitem"
                      to="/dashboard"
                      onClick={() => setMenuOpen(false)}
                      className="rounded-row px-3 py-2 text-sm text-text transition-colors hover:bg-surface-2"
                    >
                      Dashboard
                    </Link>
                    <Link
                      role="menuitem"
                      to="/dashboard/accounts"
                      onClick={() => setMenuOpen(false)}
                      className="rounded-row px-3 py-2 text-sm text-text transition-colors hover:bg-surface-2"
                    >
                      Connected Accounts
                    </Link>
                    <Link
                      role="menuitem"
                      to="/profile"
                      onClick={() => setMenuOpen(false)}
                      className="rounded-row px-3 py-2 text-sm text-text transition-colors hover:bg-surface-2"
                    >
                      Profile
                    </Link>
                    <button
                      role="menuitem"
                      type="button"
                      onClick={handleLogout}
                      className="w-full cursor-pointer rounded-row px-3 py-2 text-left text-sm text-bad-text transition-colors hover:bg-surface-2"
                    >
                      Logout
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <Link
              to="/login"
              className="inline-flex h-9 items-center justify-center rounded-full border border-line-strong bg-surface-1 px-4 text-sm font-medium text-text transition-colors hover:border-accent"
            >
              Login / Sign Up
            </Link>
          )}
        </nav>

        {/* Mobile menu button */}
        <button
          type="button"
          onClick={() => setMobileOpen((open) => !open)}
          aria-expanded={mobileOpen}
          aria-label={mobileOpen ? "Close navigation menu" : "Open navigation menu"}
          className="inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border border-line bg-surface-1 text-text md:hidden"
        >
          <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
            {mobileOpen ? (
              <path d="M5 5l10 10M15 5L5 15" />
            ) : (
              <path d="M3 6h14M3 10h14M3 14h14" />
            )}
          </svg>
        </button>
      </div>

      {/* Mobile drawer */}
      {mobileOpen && (
        <nav
          aria-label="Mobile navigation"
          className="border-t border-line bg-surface-1 px-5 py-4 md:hidden"
        >
          <div className="flex flex-col gap-3">
            <Link
              to="/"
              onClick={() => {
                setMobileOpen(false);
                onHomeClick?.();
              }}
              className="text-sm text-text"
            >
              Home
            </Link>
            <Link
              to="/dashboard"
              onClick={() => setMobileOpen(false)}
              className="text-sm text-text"
            >
              Dashboard
            </Link>
            {user ? (
              <>
                <div className="flex items-center gap-3 border-t border-line pt-3">
                  <Avatar user={user} />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-text">{user.name}</p>
                    {user.email && <p className="truncate font-mono text-xs text-muted">{user.email}</p>}
                  </div>
                </div>
                <Link
                  to="/dashboard/accounts"
                  onClick={() => setMobileOpen(false)}
                  className="text-sm text-muted"
                >
                  Connected Accounts
                </Link>
                <Link
                  to="/profile"
                  onClick={() => setMobileOpen(false)}
                  className="text-sm text-muted"
                >
                  Profile
                </Link>
                <button
                  type="button"
                  onClick={handleLogout}
                  className="w-fit cursor-pointer text-sm text-bad-text"
                >
                  Logout
                </button>
              </>
            ) : (
              <Link
                to="/login"
                onClick={() => setMobileOpen(false)}
                className="mt-1 inline-flex h-10 w-fit items-center justify-center rounded-full border border-line-strong bg-bg px-4 text-sm font-medium text-text"
              >
                Login / Sign Up
              </Link>
            )}
          </div>
        </nav>
      )}
    </header>
  );
}
