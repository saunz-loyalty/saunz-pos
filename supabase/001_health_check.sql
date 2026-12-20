-- SAUNz POS — Step 1: confirm the SQL editor and publishable-key RPC path work.
-- Run once in Supabase Dashboard → SQL Editor → New query → Run.
-- Safe to run again (CREATE OR REPLACE).

create extension if not exists pgcrypto;

create or replace function public.pos_health()
returns jsonb
language sql
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'ok', true,
    'app', 'SAUNz POS backend',
    'schemaVersion', 1,
    'serverTime', now(),
    'database', current_database()
  );
$$;

revoke all on function public.pos_health() from public;
grant execute on function public.pos_health() to anon, authenticated;
