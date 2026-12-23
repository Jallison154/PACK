-- Admin security (016). Run before deploying the matching admin-api Edge Function.

-- These columns are "on delete set null" but were also "not null", so deleting
-- anyone with audit entries or support notes failed.
alter table public.admin_audit_log alter column admin_user_id drop not null;
alter table public.support_notes alter column author_user_id drop not null;

-- Sign a user out everywhere. The Auth admin API can only do this with the user's
-- own token, which staff never have. Refresh tokens are removed with the sessions.
create or replace function public.revoke_user_sessions(target_user uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  delete from auth.sessions where user_id = target_user;
$$;

-- Supabase grants new functions to anon and authenticated by default.
revoke all on function public.revoke_user_sessions(uuid) from public, anon, authenticated;
grant execute on function public.revoke_user_sessions(uuid) to service_role;
