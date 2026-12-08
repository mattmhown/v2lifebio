-- Life Bio v2 — 4 read views + 5 atomic RPCs.
-- Every common UI read and transactional write is a single PostgREST
-- round-trip. No view or RPC below touches chapters, themes, or any other
-- deferred synthesis concept.
--
-- Re-runnable: every object is CREATE OR REPLACE, so an existing project
-- picks up changes by running this file again.

-- ============================================================ views

create or replace view era_index
with (security_invoker = true) as
select
  e.id, e.title, e.start_year, e.end_year, e.description,
  e.baseline_status, e.created_at, e.updated_at,
  count(me.moment_id)::int as moment_count
from eras e
left join moment_eras me on me.era_id = e.id
group by e.id;

create or replace view arc_index
with (security_invoker = true) as
select
  a.id, a.slug, a.title, a.kind, a.description, a.start_year, a.end_year,
  a.sort_order, a.created_at, a.updated_at,
  count(ma.moment_id)::int as moment_count,
  max(m.updated_at) as last_moment_at
from arcs a
left join moment_arcs ma on ma.arc_id = a.id
left join moments m on m.id = ma.moment_id
group by a.id;

create or replace view moment_index
with (security_invoker = true) as
select
  m.id, m.title, m.body, m.is_turning_point, m.date_text,
  m.year_start, m.year_end, m.people, m.places, m.tags, m.anchors,
  m.source_session_id, m.created_at, m.updated_at,
  coalesce((
    select jsonb_agg(
             jsonb_build_object('id', e.id, 'title', e.title,
                                'start_year', e.start_year, 'end_year', e.end_year)
             order by e.start_year asc nulls last, e.title asc)
    from moment_eras me
    join eras e on e.id = me.era_id
    where me.moment_id = m.id
  ), '[]'::jsonb) as eras,
  coalesce((
    select jsonb_agg(
             jsonb_build_object('id', a.id, 'slug', a.slug, 'title', a.title,
                                'kind', a.kind)
             order by (a.kind = 'storyline'), a.sort_order asc, a.title asc)
    from moment_arcs ma
    join arcs a on a.id = ma.arc_id
    where ma.moment_id = m.id
  ), '[]'::jsonb) as arcs
from moments m;

-- Session list rows without the (large) transcript body.
create or replace view session_index
with (security_invoker = true) as
select
  s.id, s.mode, s.status, s.topic_directive, s.focus_era_id,
  s.focus_arc_id, s.focus_moment_id, s.started_at, s.ended_at, s.summary,
  s.process_error, s.created_at, s.updated_at, s.recalled_moment_ids,
  jsonb_array_length(s.transcript) as turn_count
from sessions s;

-- ============================================================ helpers

create or replace function is_uuid(value text)
returns boolean
language sql
immutable
set search_path = public, extensions, pg_temp
as $$
  select value ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
$$;

-- ============================================================ bootstrap

-- One HTTP call returns everything the app shell needs at startup.
create or replace function get_bootstrap_payload()
returns jsonb
language sql
stable
set search_path = public, extensions, pg_temp
as $$
  select jsonb_build_object(
    'eras', coalesce((
      select jsonb_agg(to_jsonb(e) order by
               e.start_year asc nulls last,
               e.end_year asc nulls last,
               e.title asc)
      from era_index e
    ), '[]'::jsonb),
    'arcs', coalesce((
      select jsonb_agg(to_jsonb(a) order by
               (a.kind = 'storyline'),
               a.sort_order asc,
               a.title asc)
      from arc_index a
    ), '[]'::jsonb),
    'era_arc_matrix', coalesce((
      select jsonb_agg(to_jsonb(x) order by x.era_id, x.arc_id)
      from (
        select me.era_id, ma.arc_id,
               count(distinct me.moment_id)::int as moment_count
        from moment_eras me
        join moment_arcs ma on ma.moment_id = me.moment_id
        group by me.era_id, ma.arc_id
        having count(distinct me.moment_id) > 0
      ) x
    ), '[]'::jsonb),
    'recent_sessions', coalesce((
      select jsonb_agg(to_jsonb(s) order by s.created_at desc)
      from (
        select * from session_index
        order by created_at desc
        limit 12
      ) s
    ), '[]'::jsonb),
    -- Every session still awaiting proofing, however old: the Proofing
    -- queue must never lose one behind the 12-row recent list.
    'pending_sessions', coalesce((
      select jsonb_agg(to_jsonb(s) order by s.created_at desc)
      from session_index s
      where s.status in ('saved', 'extracted', 'failed')
    ), '[]'::jsonb),
    'thin_stubs', coalesce((
      select jsonb_agg(to_jsonb(t))
      from (
        select m.id, m.title, m.date_text, m.body,
          coalesce((
            select jsonb_agg(jsonb_build_object(
                     'id', e.id, 'title', e.title,
                     'start_year', e.start_year, 'end_year', e.end_year)
                     order by e.start_year asc nulls last)
            from moment_eras me
            join eras e on e.id = me.era_id
            where me.moment_id = m.id
          ), '[]'::jsonb) as eras,
          coalesce((
            select jsonb_agg(jsonb_build_object(
                     'id', a.id, 'slug', a.slug, 'title', a.title, 'kind', a.kind)
                     order by (a.kind = 'storyline'), a.sort_order asc, a.title asc)
            from moment_arcs ma
            join arcs a on a.id = ma.arc_id
            where ma.moment_id = m.id
          ), '[]'::jsonb) as arcs
        from moments m
        where length(m.body) < 220
        -- Shortest first: the thinnest stub is the one worth a session
        -- (plan 4.1 rule 3). updated_at only breaks ties.
        order by length(m.body) asc, m.updated_at asc
        limit 8
      ) t
    ), '[]'::jsonb),
    -- Recent momentum (plan 4.1 rule 5): the era and arc the LAST
    -- COMMITTED session actually produced moments in. Derived from the
    -- moment links, not from sessions.focus_*, so an open-ended session
    -- that ranged over a chapter still yields a "Continue:" card.
    'recent_momentum', coalesce((
      with last_session as (
        select s.id
        from sessions s
        where s.status = 'committed'
        order by s.ended_at desc nulls last, s.created_at desc
        limit 1
      ),
      session_moments as (
        select m.id
        from moments m
        join last_session ls on m.source_session_id = ls.id
      )
      select jsonb_build_object(
        'session_id', (select id from last_session),
        'era_id', (
          select me.era_id
          from moment_eras me
          join session_moments sm on sm.id = me.moment_id
          group by me.era_id
          order by count(*) desc, me.era_id
          limit 1
        ),
        'arc_id', (
          select ma.arc_id
          from moment_arcs ma
          join session_moments sm on sm.id = ma.moment_id
          group by ma.arc_id
          order by count(*) desc, ma.arc_id
          limit 1
        )
      )
      from last_session
    ), '{}'::jsonb)
  );
$$;

-- ============================================================ hybrid search

-- search_moments_hybrid(
--   p_query text, p_tokens text[], p_era_id uuid, p_arc_id uuid,
--   p_turning_point_only boolean, p_strict_filter boolean, p_limit int
-- ) -> jsonb array of moment_index rows plus a "score" field.
--
-- p_tokens expects pre-cleaned deduplicated lowercase tokens (len >= 3,
-- stopwords stripped in Python). When null, SQL falls back to splitting
-- p_query. A BLANK request (blank p_query and no p_tokens) lists
-- chronologically; a non-blank request whose tokens are all unusable
-- (too short / stopwords) returns [] rather than an unrelated dump.
-- p_strict_filter = true  -> Search UI: hard era/arc/turning-point filters.
-- p_strict_filter = false -> Context dossier: archive-wide search with a
--   1.5x boost per matching era/arc (2.25x exact Era x Arc). Moments
--   LINKED to the targeted era/arc are candidates even with no text hit,
--   and score (text + 1) x boost, so they outrank weak fuzzy matches
--   elsewhere while strong topic matches still rank first.
create or replace function search_moments_hybrid(
  p_query text default '',
  p_tokens text[] default null,
  p_era_id uuid default null,
  p_arc_id uuid default null,
  p_turning_point_only boolean default false,
  p_strict_filter boolean default true,
  p_limit int default 30
)
returns jsonb
language plpgsql
stable
set search_path = public, extensions, pg_temp
as $$
declare
  raw_tokens   text[];
  clean_tokens text[];
  tsq          tsquery;
  empty_query  boolean;
begin
  select coalesce(array_agg(distinct tok), '{}')
    into raw_tokens
  from unnest(coalesce(
        p_tokens,
        string_to_array(lower(coalesce(p_query, '')), ' ')
      )) as u(tok);

  select coalesce(array_agg(distinct tok), '{}')
    into clean_tokens
  from (
    select regexp_replace(lower(trim(tok)), '[^[:alnum:]]', '', 'g') as tok
    from unnest(raw_tokens) as u(tok)
  ) s
  where length(tok) >= 3
    and tok not in (
      'the','and','for','with','that','this','was','were','has','had','have',
      'his','her','him','she','they','them','their','you','your','but','not',
      'all','when','then','than','from','into','about','just','like','some',
      'what','who','how','why','where','which','there','here','been','being',
      'are','our','out','get','got','one','two','also','because','while'
    );

  empty_query := coalesce(btrim(p_query), '') = ''
                 and coalesce(array_length(p_tokens, 1), 0) = 0;

  if not empty_query and coalesce(array_length(clean_tokens, 1), 0) = 0 then
    return '[]'::jsonb;
  end if;

  if empty_query then
    return coalesce(jsonb_agg(to_jsonb(m) order by m.ord), '[]'::jsonb)
    from (
      select mi.*, row_number() over (
               order by mi.year_start asc nulls last, mi.created_at desc
             ) as ord
      from moment_index mi
      where (p_era_id is null or exists (
               select 1 from moment_eras me
               where me.moment_id = mi.id and me.era_id = p_era_id))
        and (p_arc_id is null or exists (
               select 1 from moment_arcs ma
               where ma.moment_id = mi.id and ma.arc_id = p_arc_id))
        and (not p_turning_point_only or mi.is_turning_point)
      order by mi.year_start asc nulls last, mi.created_at desc
      limit greatest(p_limit, 1)
    ) m;
  end if;

  tsq := to_tsquery('english', array_to_string(clean_tokens, ' | '));

  -- OR-joined tsquery (never strict AND on conversational topic phrases)
  -- plus per-token trigram similarity so STT typos like 'Churnside' still
  -- reach 'Chirnside Park'.
  return coalesce(
    jsonb_agg(
      to_jsonb(m)
      order by m.score desc,
             m.year_start asc nulls last,
             m.created_at desc
    ),
    '[]'::jsonb
  )
  from (
    select
      mi.*,
      (
        h.text_score
        + case when not p_strict_filter and (h.era_hit or h.arc_hit)
               then 1.0 else 0.0 end
      )
      * case
          when p_strict_filter then 1.0
          else (case when h.era_hit then 1.5 else 1.0 end)
             * (case when h.arc_hit then 1.5 else 1.0 end)
        end
      as score
    from moment_index mi
    join moments mm on mm.id = mi.id
    cross join lateral (
      select
        coalesce(ts_rank_cd(mm.search_tsv, tsq), 0) * 3.0
          + coalesce((
              select sum(word_similarity(tok, mm.search_trgm))
              from unnest(clean_tokens) as u(tok)
              where word_similarity(tok, mm.search_trgm) >= 0.45
            ), 0) as text_score,
        (
          mm.search_tsv @@ tsq
          or exists (
            select 1
            from unnest(clean_tokens) as u(tok)
            where word_similarity(tok, mm.search_trgm) >= 0.45
          )
        ) as text_hit,
        (p_era_id is not null and exists (
          select 1 from moment_eras me
          where me.moment_id = mm.id and me.era_id = p_era_id)) as era_hit,
        (p_arc_id is not null and exists (
          select 1 from moment_arcs ma
          where ma.moment_id = mm.id and ma.arc_id = p_arc_id)) as arc_hit
    ) h
    where (h.text_hit or (not p_strict_filter and (h.era_hit or h.arc_hit)))
      and (not p_turning_point_only or mi.is_turning_point)
      and (
        not p_strict_filter
        or ((p_era_id is null or h.era_hit) and (p_arc_id is null or h.arc_hit))
      )
    order by score desc, mi.year_start asc nulls last, mi.created_at desc
    limit greatest(p_limit, 1)
  ) m;
end;
$$;

-- ============================================================ save_session

-- Durability-first idempotent save. Never rejects because an era, arc, or
-- moment referenced by focus_* was deleted (they are soft refs), and
-- recalled ids are silently intersected against live moments.
create or replace function save_session(
  p_session_id         uuid,
  p_mode               text,
  p_topic_directive    text default '',
  p_focus_era_id       uuid default null,
  p_focus_arc_id       uuid default null,
  p_focus_moment_id    uuid default null,
  p_started_at         timestamptz default now(),
  p_ended_at           timestamptz default now(),
  p_transcript         jsonb default '[]'::jsonb,
  p_recalled_moment_ids uuid[] default '{}'
)
returns jsonb
language plpgsql
set search_path = public, extensions, pg_temp
as $$
declare
  existing      sessions;
  valid_recalls uuid[];
  inserted      sessions;
begin
  select * into existing from sessions where id = p_session_id;
  if found then
    return to_jsonb(existing);
  end if;

  select coalesce(array_agg(distinct m.id), '{}')
    into valid_recalls
  from unnest(p_recalled_moment_ids) as u(mid)
  join moments m on m.id = u.mid;

  insert into sessions (
    id, mode, topic_directive, focus_era_id, focus_arc_id, focus_moment_id,
    started_at, ended_at, transcript, recalled_moment_ids
  ) values (
    p_session_id, p_mode, coalesce(p_topic_directive, ''),
    -- Soft refs: silently null ids whose row no longer exists so the
    -- save can never reject (and never stores dangling pointers).
    (select e.id from eras e where e.id = p_focus_era_id),
    (select a.id from arcs a where a.id = p_focus_arc_id),
    (select m.id from moments m where m.id = p_focus_moment_id),
    -- Clamp: a device clock jump must never make the save reject.
    p_started_at, greatest(p_ended_at, p_started_at),
    coalesce(p_transcript, '[]'::jsonb), valid_recalls
  )
  on conflict (id) do nothing;

  select * into inserted from sessions where id = p_session_id;
  return to_jsonb(inserted);
end;
$$;

-- ============================================================ moment links

-- A NULL array leaves that link set untouched; an array (even '{}')
-- replaces it. Editing eras can therefore never wipe arcs, and vice versa.
create or replace function set_moment_links(
  p_moment_id uuid,
  p_era_ids   uuid[] default null,
  p_arc_ids   uuid[] default null
)
returns jsonb
language plpgsql
set search_path = public, extensions, pg_temp
as $$
declare
  era_count int;
  arc_count int;
begin
  if not exists (select 1 from moments where id = p_moment_id) then
    raise exception 'MOMENT_NOT_FOUND';
  end if;

  if p_era_ids is not null then
    delete from moment_eras
    where moment_id = p_moment_id and era_id <> all(p_era_ids);

    insert into moment_eras (moment_id, era_id)
    select p_moment_id, e.id
    from unnest(p_era_ids) as u(eid)
    join eras e on e.id = u.eid
    on conflict do nothing;
  end if;

  if p_arc_ids is not null then
    delete from moment_arcs
    where moment_id = p_moment_id and arc_id <> all(p_arc_ids);

    insert into moment_arcs (moment_id, arc_id)
    select p_moment_id, a.id
    from unnest(p_arc_ids) as u(aid)
    join arcs a on a.id = u.aid
    on conflict do nothing;
  end if;

  select count(*) into era_count from moment_eras where moment_id = p_moment_id;
  select count(*) into arc_count from moment_arcs where moment_id = p_moment_id;

  return jsonb_build_object(
    'moment_id', p_moment_id,
    'era_count', era_count,
    'arc_count', arc_count
  );
end;
$$;

-- ============================================================ commit

create or replace function commit_extraction(
  p_session_id uuid,
  p_extraction jsonb
)
returns jsonb
language plpgsql
set search_path = public, extensions, pg_temp
as $$
declare
  session_row  sessions;
  created_ids  uuid[] := '{}';
  era_map      jsonb  := '{}'::jsonb;
  proposal     jsonb;
  new_era_id   uuid;
  span_start   int;
  span_end     int;
  moment       jsonb;
  new_moment_id uuid;
  anchor       jsonb;
  clean_anchors jsonb;
  ref          text;
  mapped       text;
  moment_people text[];
  moment_places text[];
begin
  select * into session_row from sessions where id = p_session_id for update;
  if not found then
    raise exception 'SESSION_NOT_FOUND';
  end if;
  if session_row.status = 'committed' then
    raise exception 'SESSION_ALREADY_COMMITTED';
  end if;

  -- Approved era proposals (rare once the 10 eras are seeded).
  for proposal in
    select * from jsonb_array_elements(
      coalesce(p_extraction->'era_proposals', '[]'::jsonb))
  loop
    if coalesce(proposal->>'temp_id', '') = '' then
      continue;
    end if;

    span_start := case when (proposal->>'start_year') ~ '^\d{4}$'
                       then (proposal->>'start_year')::int end;
    span_end   := case when (proposal->>'end_year') ~ '^\d{4}$'
                       then (proposal->>'end_year')::int end;

    -- A proposal whose span already exists links to that era instead of
    -- violating idx_eras_span and rolling back the whole commit.
    new_era_id := null;
    if span_start is not null and span_end is not null then
      select e.id into new_era_id
      from eras e
      where e.start_year = span_start and e.end_year = span_end;
    end if;

    if new_era_id is null then
      insert into eras (title, start_year, end_year, description)
      values (
        coalesce(proposal->>'title', 'Untitled era'),
        span_start,
        span_end,
        coalesce(proposal->>'description', '')
      )
      returning id into new_era_id;
    end if;

    era_map := era_map || jsonb_build_object(proposal->>'temp_id', new_era_id);
  end loop;

  -- Moments + verified links.
  for moment in
    select * from jsonb_array_elements(
      coalesce(p_extraction->'moments', '[]'::jsonb))
  loop
    select coalesce(array_agg(distinct trim(value)), '{}')
      into moment_people
    from jsonb_array_elements_text(coalesce(moment->'people', '[]'::jsonb))
    where length(trim(value)) > 0;

    select coalesce(array_agg(distinct trim(value)), '{}')
      into moment_places
    from jsonb_array_elements_text(coalesce(moment->'places', '[]'::jsonb))
    where length(trim(value)) > 0;

    insert into moments (
      title, body, is_turning_point, date_text, year_start, year_end,
      people, places, tags, anchors, source_session_id
    ) values (
      coalesce(moment->>'title', 'Untitled moment'),
      coalesce(moment->>'body', ''),
      coalesce((moment->>'is_turning_point')::boolean, false),
      nullif(trim(coalesce(moment->>'date_text', '')), ''),
      case when (moment->>'year_start') ~ '^\d{4}$'
           then (moment->>'year_start')::int end,
      case when (moment->>'year_end') ~ '^\d{4}$'
           then (moment->>'year_end')::int end,
      moment_people,
      moment_places,
      coalesce((
        select array_agg(distinct trim(value))
        from jsonb_array_elements_text(coalesce(moment->'tags', '[]'::jsonb))
        where length(trim(value)) > 0
      ), '{}'),
      '[]'::jsonb,
      p_session_id
    )
    returning id into new_moment_id;

    created_ids := array_append(created_ids, new_moment_id);

    clean_anchors := '[]'::jsonb;
    for anchor in
      select * from jsonb_array_elements(
        coalesce(moment->'anchors', '[]'::jsonb))
    loop
      if coalesce(anchor->>'quote', '') = ''
         or coalesce(anchor->>'turn', '') = '' then
        continue;
      end if;
      clean_anchors := clean_anchors || jsonb_build_object(
        'session_id', p_session_id,
        'turn', (anchor->>'turn')::int,
        'quote', anchor->>'quote'
      );
    end loop;

    update moments
    set anchors = clean_anchors
    where id = new_moment_id;

    -- Era links verified against live eras (proposals resolve via era_map).
    for ref in
      select distinct trim(value)
      from jsonb_array_elements_text(coalesce(moment->'era_refs', '[]'::jsonb))
    loop
      mapped := ref;
      if era_map ? ref then
        mapped := era_map->>ref;
      end if;
      if is_uuid(mapped) then
        insert into moment_eras (moment_id, era_id)
        select new_moment_id, e.id from eras e where e.id = mapped::uuid
        on conflict do nothing;
      end if;
    end loop;

    -- Arc links verified against live arcs; unknown ids are dropped silently.
    for ref in
      select distinct trim(value)
      from jsonb_array_elements_text(coalesce(moment->'arc_refs', '[]'::jsonb))
    loop
      if is_uuid(ref) then
        insert into moment_arcs (moment_id, arc_id)
        select new_moment_id, a.id from arcs a where a.id = ref::uuid
        on conflict do nothing;
      end if;
    end loop;
  end loop;

  -- Baseline the eras this session completed. A ref may name an approved
  -- era proposal (temp_id), which era_map has just resolved to a real id,
  -- so ticking a proposed era in Proofing baselines the era it creates.
  for ref in
    select distinct trim(value)
    from jsonb_array_elements_text(
      coalesce(p_extraction->'baseline_era_refs', '[]'::jsonb))
  loop
    mapped := ref;
    if era_map ? ref then
      mapped := era_map->>ref;
    end if;
    if is_uuid(mapped) then
      update eras
      set baseline_status = 'baselined', updated_at = now()
      where id = mapped::uuid;
    end if;
  end loop;

  update sessions
  set status = 'committed',
      extraction = p_extraction,
      summary = nullif(trim(coalesce(p_extraction->>'summary', '')), ''),
      process_error = null,
      updated_at = now()
  where id = p_session_id;

  return jsonb_build_object(
    'committed', true,
    'created_moment_ids', to_jsonb(created_ids)
  );
end;
$$;

-- ============================================================ access

-- Only the backend (secret key -> service_role) may call these RPCs. The
-- anon/authenticated Data API roles get nothing. Roles are checked first
-- so the file also applies on plain Postgres.
revoke execute on all functions in schema public from public;

do $$
declare
  r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on all tables in schema public from %I', r);
      execute format('revoke execute on all functions in schema public from %I', r);
      execute format('alter default privileges in schema public revoke all on tables from %I', r);
      execute format('alter default privileges in schema public revoke execute on functions from %I', r);
    end if;
  end loop;

  if exists (select 1 from pg_roles where rolname = 'service_role') then
    -- pg_trgm (word_similarity) lives in schema "extensions".
    grant usage on schema extensions to service_role;
    grant usage on schema public to service_role;
    grant select, insert, update, delete on all tables in schema public to service_role;
    grant execute on all functions in schema public to service_role;
  end if;
end;
$$;
