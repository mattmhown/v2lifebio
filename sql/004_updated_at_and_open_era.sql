-- Life Bio v2 — maintenance migration. Run AFTER 001, 002, 003.
-- Idempotent: safe to run again.
--
-- 1. updated_at is maintained by the database on every UPDATE (v2 shipped
--    without v1's touch trigger, so edits never moved it; thin-stub
--    rotation and arc_index.last_moment_at depend on it).
-- 2. The latest seeded era is open-ended ("Ages 35–present", end_year
--    NULL) so the current year always has an era. Only applied when the
--    row still holds its original seed values, so owner edits survive.

create or replace function touch_updated_at()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

create or replace trigger trg_eras_touch_updated_at
  before update on eras
  for each row execute function touch_updated_at();

create or replace trigger trg_arcs_touch_updated_at
  before update on arcs
  for each row execute function touch_updated_at();

create or replace trigger trg_sessions_touch_updated_at
  before update on sessions
  for each row execute function touch_updated_at();

create or replace trigger trg_moments_touch_updated_at
  before update on moments
  for each row execute function touch_updated_at();

-- Triggers fire regardless of EXECUTE; nobody needs to call it directly.
revoke execute on function touch_updated_at() from public;

do $$
declare
  r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke execute on function touch_updated_at() from %I', r);
    end if;
  end loop;
end;
$$;

update eras
set title = 'Ages 35–present',
    end_year = null
where id = 'e5a00000-0000-4000-8000-000000000010'
  and title = 'Ages 35–38'
  and end_year = 2026;
