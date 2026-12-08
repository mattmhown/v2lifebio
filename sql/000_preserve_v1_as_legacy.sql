-- Life Bio v2 — preserve the v1 archive before the v2 schema is applied.
--
-- Run ONCE, before 001, on a project that still holds the v1 schema.
-- Moves every v1 object, unchanged, from public into schema "legacy":
--   tables    sessions, eras, entries, entry_eras, discovery_targets
--   views     entry_index, era_index
--   functions life_bio_entries_search, life_bio_touch_updated_at,
--             search_entries, category_counts, set_entry_eras,
--             commit_extraction (v1 signature: uuid, jsonb)
-- ALTER ... SET SCHEMA keeps every row, index, constraint, foreign key and
-- trigger exactly as it is. NOTHING IS DELETED. This frees the public
-- names "sessions" and "eras" for v2. The raw v1 transcripts stay in
-- legacy.sessions as the source for backend/scripts/reseed_v2.py (which
-- reads the identical data/legacy/sessions_rows.csv export).
--
-- "legacy" is not exposed through the Data API, and anon/authenticated
-- get no privileges on it. Re-running is a no-op once public.entries is
-- gone.

do $$
begin
  if to_regclass('public.entries') is null then
    raise notice 'v1 schema not found in public: nothing to preserve';
    return;
  end if;

  if to_regclass('public.moments') is not null then
    raise exception
      'public.moments exists: v2 is already applied; refusing to move v1';
  end if;

  create schema if not exists legacy;

  alter table public.sessions          set schema legacy;
  alter table public.eras              set schema legacy;
  alter table public.entries           set schema legacy;
  alter table public.entry_eras        set schema legacy;
  alter table public.discovery_targets set schema legacy;

  alter view public.entry_index set schema legacy;
  alter view public.era_index   set schema legacy;

  alter function public.life_bio_entries_search()                 set schema legacy;
  alter function public.life_bio_touch_updated_at()               set schema legacy;
  alter function public.search_entries(text, uuid, text, integer) set schema legacy;
  alter function public.category_counts()                         set schema legacy;
  alter function public.set_entry_eras(uuid, uuid[])              set schema legacy;
  alter function public.commit_extraction(uuid, jsonb)            set schema legacy;

  -- The v1 functions resolve table names through search_path; pin it to
  -- legacy so the triggers on the moved tables keep working.
  alter function legacy.life_bio_entries_search()                 set search_path = legacy, public, extensions, pg_temp;
  alter function legacy.life_bio_touch_updated_at()               set search_path = legacy, public, extensions, pg_temp;
  alter function legacy.search_entries(text, uuid, text, integer) set search_path = legacy, public, extensions, pg_temp;
  alter function legacy.category_counts()                         set search_path = legacy, public, extensions, pg_temp;
  alter function legacy.set_entry_eras(uuid, uuid[])              set search_path = legacy, public, extensions, pg_temp;
  alter function legacy.commit_extraction(uuid, jsonb)            set search_path = legacy, public, extensions, pg_temp;

  revoke all on schema legacy from public;

  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on schema legacy from anon;
    revoke all on all tables in schema legacy from anon;
    revoke execute on all functions in schema legacy from anon;
  end if;

  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on schema legacy from authenticated;
    revoke all on all tables in schema legacy from authenticated;
    revoke execute on all functions in schema legacy from authenticated;
  end if;
end;
$$;
