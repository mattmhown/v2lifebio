-- Life Bio v2 — bring the v1 raw transcripts into the v2 sessions table.
--
-- Run after 000-004. Copies every COMMITTED v1 session from
-- legacy.sessions (moved there, unchanged, by 000) into public.sessions
-- through save_session, so each lands exactly as a freshly recorded v2
-- session would: status 'saved', raw transcript only, ready for the normal
-- Sessions -> Process -> Proofing -> Commit flow (or the interactive
-- backend/scripts/reseed_v2.py replay, which picks up the same rows).
--
-- The mapping is reseed_v2.remap_row, line for line:
--   id, started_at, ended_at   kept (original UUIDs and timestamps)
--   mode                       'live' (v1 discovery and interview were
--                              both conversations with Rubi)
--   transcript                 turns with no text dropped, i renumbered
--                              0..n-1, speaker and text kept (text trimmed),
--                              stopped_early kept only when true
--   topic_directive            from the v1 focus category
--   focus_arc_id               work -> career, family -> family,
--                              beliefs -> beliefs, people -> relationships
--
-- Not copied: v1 extraction, summary and entries. v2 moments are re-made
-- from these transcripts by v2 extraction; the v1 entries stay readable in
-- legacy.entries. Discarded and never-committed v1 sessions stay in legacy.
--
-- Idempotent: save_session returns an existing row untouched, so a
-- re-run never duplicates or overwrites a session, even one already
-- processed or committed in v2. NOTHING IS DELETED.

do $$
declare
  legacy_row record;
  arc_slug   text;
  imported   int := 0;
  present    int := 0;
begin
  if to_regclass('legacy.sessions') is null then
    raise notice 'legacy.sessions not found: no v1 transcripts to import';
    return;
  end if;

  for legacy_row in
    select
      s.id,
      s.focus ->> 'category' as category,
      s.started_at,
      coalesce(s.ended_at, s.started_at) as ended_at,
      coalesce((
        select jsonb_agg(
                 jsonb_build_object(
                   'i', q.n - 1,
                   'speaker', coalesce(q.turn ->> 'speaker', 'user'),
                   'text', q.clean
                 )
                 || case when q.turn -> 'stopped_early' = 'true'::jsonb
                         then '{"stopped_early": true}'::jsonb
                         else '{}'::jsonb end
                 order by q.n)
        from (
          select
            t.turn,
            c.clean,
            row_number() over (order by t.ord)::int as n
          from jsonb_array_elements(coalesce(s.transcript, '[]'::jsonb))
                 with ordinality as t(turn, ord)
          cross join lateral (
            select regexp_replace(
                     coalesce(t.turn ->> 'text', ''), '^\s+|\s+$', '', 'g'
                   ) as clean
          ) c
          where length(c.clean) > 0
        ) q
      ), '[]'::jsonb) as transcript
    from legacy.sessions s
    where s.status = 'committed'
    order by s.started_at
  loop
    if exists (select 1 from public.sessions where id = legacy_row.id) then
      present := present + 1;
      continue;
    end if;

    arc_slug := case legacy_row.category
      when 'work'    then 'career'
      when 'family'  then 'family'
      when 'beliefs' then 'beliefs'
      when 'people'  then 'relationships'
    end;

    perform public.save_session(
      p_session_id          => legacy_row.id,
      p_mode                => 'live',
      p_topic_directive     => case legacy_row.category
                                 when 'work'    then 'Work, craft, and business'
                                 when 'family'  then 'Family and origins'
                                 when 'people'  then 'People and relationships'
                                 when 'beliefs' then 'Beliefs, values, and perspective'
                                 else 'Life map overview'
                               end,
      p_focus_era_id        => null,
      p_focus_arc_id        => (select a.id from public.arcs a
                                where a.slug = arc_slug),
      p_focus_moment_id     => null,
      p_started_at          => legacy_row.started_at,
      p_ended_at            => legacy_row.ended_at,
      p_transcript          => legacy_row.transcript,
      p_recalled_moment_ids => '{}'::uuid[]
    );
    imported := imported + 1;
  end loop;

  raise notice 'v1 transcripts: % imported, % already present',
    imported, present;
end;
$$;
