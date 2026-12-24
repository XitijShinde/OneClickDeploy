-- Phase 3 Security Hardening (M2): Stable Vercel Provider Account Identity
-- Review carefully before running manually in the Supabase SQL Editor.
-- Do NOT execute automatically against production/live databases.
--
-- Why this additive migration exists:
--   public.hosting_accounts has UNIQUE (user_id, provider), so disconnecting
--   Personal Vercel Account A and connecting Personal Vercel Account B reuses
--   the same local hosting_accounts.id UUID with team_id = NULL on both.
--   Storing the provider's stable account/user ID on public.projects lets the
--   backend detect personal-to-personal account switches before redeploy,
--   sync, or destructive deletion.
--
-- Compatibility:
--   Existing legacy rows intentionally keep vercel_provider_account_id = NULL.
--   We NEVER guess or blindly backfill historical account identities.

begin;

alter table public.projects
  add column if not exists vercel_provider_account_id text;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'projects_vercel_provider_account_id_len'
  ) then
    alter table public.projects
      add constraint projects_vercel_provider_account_id_len
      check (vercel_provider_account_id is null or char_length(vercel_provider_account_id) <= 200);
  end if;
end $$;

create index if not exists projects_vercel_provider_account_idx
  on public.projects (vercel_provider_account_id)
  where vercel_provider_account_id is not null;

commit;
