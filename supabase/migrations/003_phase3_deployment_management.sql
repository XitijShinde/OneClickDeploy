-- Phase 3: Deployment Management, Redeployment, Archival, Deletion, Sync & Durable OAuth Replay Protection
-- Review carefully before running manually in the Supabase SQL Editor.
-- Do NOT execute automatically against production/live databases.
--
-- Design & security model:
--   - Non-destructive migration: preserves ALL existing Phase 2 and Phase 3A
--     rows in public.projects, public.deployments, and public.hosting_accounts.
--   - Existing historical project names / provider_resource_id values are NOT
--     assumed to be stable Vercel project IDs (prj_...); vercel_project_id
--     starts NULL and is backfilled only from verified Vercel API responses.
--   - public.oauth_nonces stores single-use OAuth nonces with PRIMARY KEY
--     uniqueness for atomic cross-instance replay protection. Direct browser
--     access (anon & authenticated) is completely DENIED.
--   - public.deployment_operations stores sanitized audit records (no secrets)
--     and idempotency keys. Authenticated users can SELECT only their own rows;
--     only the Express backend (service_role) may write.
--   - public.hosting_accounts.refresh_locked_until coordinates token refreshes
--     across concurrent instances.

begin;

-- ---------------------------------------------------------------------------
-- 1. Extend public.projects with safe lifecycle and provider identity fields
-- ---------------------------------------------------------------------------
alter table public.projects
  add column if not exists vercel_project_id text,
  add column if not exists vercel_project_name text,
  add column if not exists vercel_team_id text,
  add column if not exists vercel_hosting_account_id uuid references public.hosting_accounts(id) on delete set null,
  add column if not exists archived_at timestamptz,
  add column if not exists provider_deleted_at timestamptz,
  add column if not exists provider_state text not null default 'unknown',
  add column if not exists last_synced_at timestamptz,
  add column if not exists active_operation text,
  add column if not exists active_operation_started_at timestamptz;

-- Add CHECK constraints safely (idempotent via pg_constraint checks).
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'projects_vercel_project_id_len'
  ) then
    alter table public.projects
      add constraint projects_vercel_project_id_len
      check (vercel_project_id is null or char_length(vercel_project_id) <= 200);
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'projects_vercel_project_name_len'
  ) then
    alter table public.projects
      add constraint projects_vercel_project_name_len
      check (vercel_project_name is null or char_length(vercel_project_name) <= 200);
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'projects_vercel_team_id_len'
  ) then
    alter table public.projects
      add constraint projects_vercel_team_id_len
      check (vercel_team_id is null or char_length(vercel_team_id) <= 200);
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'projects_provider_state_check'
  ) then
    alter table public.projects
      add constraint projects_provider_state_check
      check (provider_state in ('unknown', 'active', 'missing', 'deleted'));
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'projects_active_operation_check'
  ) then
    alter table public.projects
      add constraint projects_active_operation_check
      check (active_operation is null or active_operation in ('redeploy', 'delete'));
  end if;
end $$;

create index if not exists projects_user_archived_updated_idx
  on public.projects (user_id, archived_at, updated_at desc);

create index if not exists projects_vercel_project_id_idx
  on public.projects (vercel_project_id)
  where vercel_project_id is not null;

create index if not exists projects_user_provider_state_idx
  on public.projects (user_id, provider_state);

-- ---------------------------------------------------------------------------
-- 2. Extend public.deployments with redeploy lineage, sync, and idempotency
-- ---------------------------------------------------------------------------
alter table public.deployments
  add column if not exists trigger_type text not null default 'upload',
  add column if not exists source_deployment_id uuid references public.deployments(id) on delete set null,
  add column if not exists vercel_project_id text,
  add column if not exists team_id text,
  add column if not exists provider_deleted_at timestamptz,
  add column if not exists last_synced_at timestamptz,
  add column if not exists idempotency_key text;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'deployments_trigger_type_check'
  ) then
    alter table public.deployments
      add constraint deployments_trigger_type_check
      check (trigger_type in ('upload', 'redeploy'));
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'deployments_vercel_project_id_len'
  ) then
    alter table public.deployments
      add constraint deployments_vercel_project_id_len
      check (vercel_project_id is null or char_length(vercel_project_id) <= 200);
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'deployments_team_id_len'
  ) then
    alter table public.deployments
      add constraint deployments_team_id_len
      check (team_id is null or char_length(team_id) <= 200);
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'deployments_idempotency_key_len'
  ) then
    alter table public.deployments
      add constraint deployments_idempotency_key_len
      check (idempotency_key is null or char_length(idempotency_key) <= 128);
  end if;
end $$;

create unique index if not exists deployments_project_idempotency_unique_idx
  on public.deployments (project_id, idempotency_key)
  where idempotency_key is not null;

create index if not exists deployments_provider_status_created_idx
  on public.deployments (provider, status, created_at desc);

-- Safe compatibility note:
-- Existing rows where provider = 'vercel' and provider_resource_id is set
-- intentionally keep vercel_project_id = NULL because historical values hold
-- project slugs/names rather than verified Vercel prj_... identifiers.

-- ---------------------------------------------------------------------------
-- 3. Extend public.hosting_accounts with durable refresh lock timestamp
-- ---------------------------------------------------------------------------
alter table public.hosting_accounts
  add column if not exists refresh_locked_until timestamptz;

-- ---------------------------------------------------------------------------
-- 4. Durable atomic OAuth replay protection (internal, server-only)
-- ---------------------------------------------------------------------------
create table if not exists public.oauth_nonces (
  nonce text primary key check (char_length(nonce) between 16 and 128),
  user_id uuid references auth.users(id) on delete cascade,
  provider text not null check (provider in ('vercel', 'render')),
  expires_at timestamptz not null,
  consumed_at timestamptz not null default now()
);

create index if not exists oauth_nonces_expires_idx
  on public.oauth_nonces (expires_at);

alter table public.oauth_nonces enable row level security;
revoke all on table public.oauth_nonces from public, anon, authenticated;
grant all on table public.oauth_nonces to service_role;

-- ---------------------------------------------------------------------------
-- 5. Sanitized deployment operations audit log & idempotency records
-- ---------------------------------------------------------------------------
create table if not exists public.deployment_operations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  project_id uuid references public.projects(id) on delete set null,
  provider text not null default 'vercel' check (provider in ('vercel', 'render')),
  operation text not null check (
    operation in (
      'redeploy',
      'rename',
      'archive',
      'restore',
      'delete_provider',
      'sync',
      'connect_account',
      'disconnect_local',
      'disconnect_revoke'
    )
  ),
  status text not null check (status in ('started', 'succeeded', 'failed', 'skipped')),
  idempotency_key text check (idempotency_key is null or char_length(idempotency_key) <= 128),
  detail text check (detail is null or char_length(detail) <= 300),
  created_at timestamptz not null default now(),
  completed_at timestamptz
);

create unique index if not exists deployment_operations_idempotency_unique_idx
  on public.deployment_operations (user_id, project_id, operation, idempotency_key)
  where idempotency_key is not null;

create index if not exists deployment_operations_user_created_idx
  on public.deployment_operations (user_id, created_at desc);

create index if not exists deployment_operations_project_created_idx
  on public.deployment_operations (project_id, created_at desc)
  where project_id is not null;

alter table public.deployment_operations enable row level security;
revoke all on table public.deployment_operations from public, anon, authenticated;
grant select on table public.deployment_operations to authenticated;
grant all on table public.deployment_operations to service_role;

drop policy if exists "deployment_operations_select_own" on public.deployment_operations;
create policy "deployment_operations_select_own"
  on public.deployment_operations
  for select
  to authenticated
  using (auth.uid() = user_id);

-- Defense-in-depth note:
-- public.projects and public.deployments already have RLS enabled with SELECT
-- only granted to authenticated users (and NO insert/update/delete grants).
-- public.hosting_accounts remains completely closed to anon and authenticated.
-- This migration does not weaken or drop any existing RLS policy or grant.

commit;
