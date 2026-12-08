-- Life Bio v2 — clean-slate schema (River Biographical Model)
-- Exactly 6 tables: eras, arcs, sessions, moments, moment_eras, moment_arcs.
-- No chapters, themes, moment_links, discovery_targets, owner_profile,
-- parent_entry_id, or eras.living_summary (all deferred to future synthesis).

-- Supabase keeps extensions out of the API-exposed public schema.
create schema if not exists extensions;
create extension if not exists pg_trgm with schema extensions;

-- 1. Ten contiguous chronological life blocks (1988-present). Never used for
--    overlapping topics or relationships — parallel storylines live in arcs.
create table eras (
  id              uuid primary key default gen_random_uuid(),
  title           text not null,
  start_year      int,
  end_year        int,
  description     text not null default '',
  baseline_status text not null default 'pending'
                    check (baseline_status in ('pending', 'baselined', 'skipped')),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  check (start_year is null or end_year is null or start_year <= end_year)
);

create unique index idx_eras_span
  on eras (start_year, end_year)
  where start_year is not null and end_year is not null;

-- 2. First-class parallel storylines (replaces v1's hardcoded CATEGORIES enum).
create table arcs (
  id          uuid primary key default gen_random_uuid(),
  slug        text,
  title       text not null,
  kind        text not null default 'storyline'
                check (kind in ('core', 'storyline')),
  description text not null default '',
  start_year  int,
  end_year    int,
  sort_order  int not null default 100,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  check (start_year is null or end_year is null or start_year <= end_year)
);

create unique index idx_arcs_kind_lower_title on arcs (kind, lower(title));
create unique index idx_arcs_slug on arcs (slug) where slug is not null;

-- 3. Immutable primary-source sessions.
--    IMPORTANT: focus_era_id, focus_arc_id, and focus_moment_id are
--    intentional soft references (NO foreign keys) so deleting an era, arc,
--    or moment can NEVER block saving a raw transcript.
create table sessions (
  id                  uuid primary key,
  mode                text not null check (mode in ('live', 'record')),
  status              text not null default 'saved'
                        check (status in ('saved', 'extracted', 'committed',
                                          'failed', 'discarded')),
  topic_directive     text not null default '',
  focus_era_id        uuid,
  focus_arc_id        uuid,
  focus_moment_id     uuid,
  started_at          timestamptz not null,
  ended_at            timestamptz not null,
  transcript          jsonb not null default '[]'::jsonb,
  recalled_moment_ids uuid[] not null default '{}',
  extraction          jsonb,
  summary             text,
  process_error       text,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  check (ended_at >= started_at)
);

create index idx_sessions_created on sessions (created_at desc);
create index idx_sessions_status on sessions (status);

-- 4. Structured biographical moments (replaces v1 entries).
--    Every element of anchors MUST store:
--      {"session_id": "<uuid>", "turn": <int>, "quote": "<exact verbatim substring>"}
create table moments (
  id                uuid primary key default gen_random_uuid(),
  title             text not null,
  body              text not null,
  is_turning_point  boolean not null default false,
  date_text         text,
  year_start        int,
  year_end          int,
  people            text[] not null default '{}',
  places            text[] not null default '{}',
  tags              text[] not null default '{}',
  anchors           jsonb not null default '[]'::jsonb,
  source_session_id uuid references sessions(id) on delete set null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  check (year_start is null or year_end is null or year_start <= year_end)
);

create or replace function immutable_array_to_string(text[], text)
returns text language sql immutable
set search_path = public, extensions, pg_temp
as $$
  select array_to_string($1, $2);
$$;

alter table moments
  add column search_tsv tsvector generated always as (
    setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
    setweight(to_tsvector('english', immutable_array_to_string(people, ' ')), 'A') ||
    setweight(to_tsvector('english', immutable_array_to_string(places, ' ')), 'A') ||
    setweight(to_tsvector('english', immutable_array_to_string(tags, ' ')), 'B') ||
    setweight(to_tsvector('english', coalesce(date_text, '')), 'C') ||
    setweight(to_tsvector('english', coalesce(body, '')), 'C')
  ) stored,
  add column search_trgm text generated always as (
    lower(
      coalesce(title, '') || ' ' ||
      immutable_array_to_string(people, ' ') || ' ' ||
      immutable_array_to_string(places, ' ') || ' ' ||
      immutable_array_to_string(tags, ' ') || ' ' ||
      left(coalesce(body, ''), 400)
    )
  ) stored;

create index idx_moments_tsv on moments using gin (search_tsv);
create index idx_moments_trgm on moments using gin (search_trgm extensions.gin_trgm_ops);
create index idx_moments_turning_point on moments (is_turning_point)
  where is_turning_point = true;
create index idx_moments_year_start on moments (year_start nulls last, created_at desc);
create index idx_moments_source_session on moments (source_session_id);

-- 5. Many-to-many era links (0 links is intentionally valid for timeless
--    beliefs & pre-birth ancestry).
create table moment_eras (
  moment_id uuid not null references moments(id) on delete cascade,
  era_id    uuid not null references eras(id) on delete cascade,
  primary key (moment_id, era_id)
);

create index idx_moment_eras_era on moment_eras (era_id);

-- 6. Many-to-many arc links (a moment can belong to multiple core and
--    storyline arcs).
create table moment_arcs (
  moment_id uuid not null references moments(id) on delete cascade,
  arc_id    uuid not null references arcs(id) on delete cascade,
  primary key (moment_id, arc_id)
);

create index idx_moment_arcs_arc on moment_arcs (arc_id);

-- Row Level Security on every table, with no policies: the Data API
-- anon/authenticated roles can read and write nothing. The backend uses
-- the secret key (service_role), which bypasses RLS.
alter table eras        enable row level security;
alter table arcs        enable row level security;
alter table sessions    enable row level security;
alter table moments     enable row level security;
alter table moment_eras enable row level security;
alter table moment_arcs enable row level security;
