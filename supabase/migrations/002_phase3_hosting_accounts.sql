-- Phase 3A: Persistent Hosting Account Connections
-- Review carefully before running in Supabase SQL Editor.
-- Non-destructive migration: creates public.hosting_accounts only.
--
-- Security model:
--   - Credentials are encrypted by the Express backend using AES-256-GCM and the
--     server-only TOKEN_ENCRYPTION_KEY before storage. Plaintext OAuth tokens
--     are NEVER stored in this table.
--   - Direct browser access (anon AND authenticated roles) to
--     public.hosting_accounts is DENIED (no SELECT/INSERT/UPDATE/DELETE grants)
--     so encrypted credential ciphertexts and internal metadata can never be
--     fetched or mutated via direct Supabase REST calls from the browser.
--   - The Express backend accesses this table exclusively via the server-only
--     SUPABASE_SERVICE_ROLE_KEY after verifying the caller's Supabase access
--     token, enforcing user_id ownership checks on every query, and projecting
--     only safe non-secret metadata to API responses.

create extension if not exists pgcrypto;

create table if not exists public.hosting_accounts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  -- Supports future providers (e.g., render, netlify, cloudflare) without
  -- implementing their OAuth flows now.
  provider text not null check (provider in ('vercel', 'render')),
  provider_account_id text check (provider_account_id is null or char_length(provider_account_id) <= 200),
  account_name text not null check (char_length(trim(account_name)) between 1 and 200),
  installation_id text check (installation_id is null or char_length(installation_id) <= 200),
  team_id text check (team_id is null or char_length(team_id) <= 200),
  is_team boolean not null default false,
  -- AES-256-GCM ciphertext (<iv_b64url>.<tag_b64url>.<ciphertext_b64url>).
  -- NULL when the account has been disconnected.
  encrypted_access_token text check (encrypted_access_token is null or char_length(encrypted_access_token) <= 4000),
  encrypted_refresh_token text check (encrypted_refresh_token is null or char_length(encrypted_refresh_token) <= 4000),
  token_expires_at timestamptz,
  -- 'connected' | 'disconnected' | 'expired' | 'invalid'
  status text not null check (status in ('connected', 'disconnected', 'expired', 'invalid')),
  last_error text check (last_error is null or char_length(last_error) <= 300),
  connected_at timestamptz,
  disconnected_at timestamptz,
  last_used_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint hosting_accounts_user_provider_unique unique (user_id, provider)
);

-- Lookup indexes for authenticated account queries and installation matching.
create index if not exists hosting_accounts_user_idx
  on public.hosting_accounts (user_id);

create index if not exists hosting_accounts_provider_status_idx
  on public.hosting_accounts (provider, status);

create index if not exists hosting_accounts_installation_idx
  on public.hosting_accounts (provider, installation_id)
  where installation_id is not null;

-- Reuse the updated_at trigger function created in Phase 2 (create safely if absent).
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

drop trigger if exists set_hosting_accounts_updated_at on public.hosting_accounts;
create trigger set_hosting_accounts_updated_at
  before update on public.hosting_accounts
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Row Level Security (RLS) & Least-Privilege Grants
--
-- Deny ALL direct browser access so encrypted_access_token and
-- encrypted_refresh_token are never exposed to client-side Supabase queries.
-- Authoritative reads (safe columns only) and writes go through Express using
-- SUPABASE_SERVICE_ROLE_KEY after verifying Supabase Auth JWTs.
-- ---------------------------------------------------------------------------
alter table public.hosting_accounts enable row level security;

revoke all on table public.hosting_accounts from public, anon, authenticated;
grant all on table public.hosting_accounts to service_role;
