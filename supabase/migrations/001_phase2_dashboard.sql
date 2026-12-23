-- Phase 2: Personal Dashboard and Persistent Deployment Database
-- Review carefully before running in Supabase SQL Editor.
-- Non-destructive migration: creates public.projects and public.deployments only.
-- No uploaded ZIPs, source code, env secrets, or hosting access tokens are stored here.

-- Required for gen_random_uuid() (already enabled on Supabase PostgreSQL by default).
create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- 1. Projects table
-- One row per user-uploaded application project (reused across retries/redeploys
-- of the same app_project_id for the same user).
-- ---------------------------------------------------------------------------
create table if not exists public.projects (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  app_project_id uuid not null,
  name text not null check (char_length(trim(name)) between 1 and 120),
  framework text check (framework is null or char_length(framework) <= 100),
  project_type text not null check (project_type in ('frontend', 'backend', 'fullstack')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint projects_user_app_project_unique unique (user_id, app_project_id)
);

-- ---------------------------------------------------------------------------
-- 2. Deployments table
-- One row per hosting component (frontend on Vercel, backend on Render) per
-- deployment attempt. Full-stack projects share the same project_id and
-- app_deployment_id across both component rows.
-- ---------------------------------------------------------------------------
create table if not exists public.deployments (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete cascade,
  app_deployment_id text not null check (char_length(trim(app_deployment_id)) between 1 and 120),
  provider text not null check (provider in ('vercel', 'render')),
  component_type text not null check (component_type in ('frontend', 'backend')),
  provider_deployment_id text check (provider_deployment_id is null or char_length(provider_deployment_id) <= 200),
  provider_resource_id text check (provider_resource_id is null or char_length(provider_resource_id) <= 200),
  status text not null check (status in ('queued', 'building', 'deploying', 'live', 'failed', 'cancelled')),
  live_url text check (live_url is null or (char_length(live_url) <= 500 and live_url ~ '^https?://')),
  error_summary text check (error_summary is null or char_length(error_summary) <= 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  constraint deployments_unique_component_attempt unique (project_id, app_deployment_id, provider, component_type)
);

-- Prevent duplicate provider deployment IDs for the same hosting provider.
create unique index if not exists deployments_provider_deployment_unique_idx
  on public.deployments (provider, provider_deployment_id)
  where provider_deployment_id is not null;

-- ---------------------------------------------------------------------------
-- 3. Indexes for fast dashboard queries
-- ---------------------------------------------------------------------------
create index if not exists projects_user_updated_idx
  on public.projects (user_id, updated_at desc);

create index if not exists projects_user_name_idx
  on public.projects (user_id, lower(name));

create index if not exists deployments_project_created_idx
  on public.deployments (project_id, created_at desc);

create index if not exists deployments_provider_status_idx
  on public.deployments (provider, status);

-- ---------------------------------------------------------------------------
-- 4. Automatic updated_at triggers
-- ---------------------------------------------------------------------------
create or replace function public.set_updated_at()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists set_projects_updated_at on public.projects;
create trigger set_projects_updated_at
  before update on public.projects
  for each row execute function public.set_updated_at();

drop trigger if exists set_deployments_updated_at on public.deployments;
create trigger set_deployments_updated_at
  before update on public.deployments
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- 5. Row Level Security (RLS) and explicit least-privilege grants
--
-- Security model:
--   - Browser/authenticated users can ONLY SELECT their own projects and the
--     deployments belonging to their own projects.
--   - Browser/authenticated and anon users have NO INSERT, UPDATE, or DELETE
--     grants, so nobody can fabricate deployment statuses, provider IDs, or
--     change ownership directly through Supabase's REST API.
--   - All authoritative writes are performed exclusively by the Express
--     backend using the server-only SUPABASE_SERVICE_ROLE_KEY, after verifying
--     the caller's Supabase access token and enforcing ownership checks.
-- ---------------------------------------------------------------------------
alter table public.projects enable row level security;
alter table public.deployments enable row level security;

revoke all on table public.projects from public, anon, authenticated;
revoke all on table public.deployments from public, anon, authenticated;

grant select on table public.projects to authenticated;
grant select on table public.deployments to authenticated;

grant all on table public.projects to service_role;
grant all on table public.deployments to service_role;

drop policy if exists "projects_select_own" on public.projects;
create policy "projects_select_own"
  on public.projects
  for select
  to authenticated
  using (auth.uid() = user_id);

drop policy if exists "deployments_select_own" on public.deployments;
create policy "deployments_select_own"
  on public.deployments
  for select
  to authenticated
  using (
    exists (
      select 1
      from public.projects p
      where p.id = deployments.project_id
        and p.user_id = auth.uid()
    )
  );
