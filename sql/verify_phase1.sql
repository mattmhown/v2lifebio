-- Phase 1 acceptance verification. Run in the Supabase SQL editor AFTER
-- 001, 002, 003, 004. Each block maps to one acceptance criterion; every
-- result must match its comment.

-- ===== Setup: one test moment covering Chirnside Park / Wantirna / Nikki =====
with era_1 as (select id from eras where start_year = 1988),
     arc_rel as (select id from arcs where slug = 'relationships'),
     arc_car as (select id from arcs where slug = 'career')
insert into moments (id, title, body, is_turning_point, date_text, year_start,
                     year_end, people, places, tags, anchors, source_session_id)
select '11111111-1111-4111-8111-111111111111',
       'Buying the Wantirna house with Nikki',
       'Nikki''s family moved her into my Wantirna house after I had given her a key. Around the same time I was still living in Chirnside Park before the move.',
       true, 'around age 23', 2011, 2011,
       '{Nikki}', '{Wantirna, Chirnside Park}', '{house}',
       '[{"session_id": null, "turn": 0, "quote": "given her a key"}]'::jsonb,
       null
where not exists (
  select 1 from moments where id = '11111111-1111-4111-8111-111111111111');

insert into moment_eras (moment_id, era_id)
select '11111111-1111-4111-8111-111111111111', id from eras where start_year = 2011
on conflict do nothing;

insert into moment_arcs (moment_id, arc_id)
select '11111111-1111-4111-8111-111111111111', id from arcs where slug = 'relationships'
on conflict do nothing;

-- ===== A1: bootstrap payload =====
select
  jsonb_array_length((get_bootstrap_payload() -> 'eras')) as eras_10_expected,
  jsonb_array_length((get_bootstrap_payload() -> 'arcs')) as arcs_6_expected,
  jsonb_typeof((get_bootstrap_payload() -> 'era_arc_matrix')) as matrix_type,
  jsonb_typeof((get_bootstrap_payload() -> 'recent_sessions')) as recent_type,
  jsonb_typeof((get_bootstrap_payload() -> 'pending_sessions')) as pending_type,
  jsonb_typeof((get_bootstrap_payload() -> 'thin_stubs')) as stubs_type;
-- EXPECT: 10 | 6 | array | array | array | array

-- ===== A2: hybrid fuzzy search — STT typo 'Churnside' finds 'Chirnside Park' =====
select title
from jsonb_to_recordset(search_moments_hybrid('Churnside', null, null, null,
      false, true, 30))
      as r(id uuid, title text);
-- EXPECT: 'Buying the Wantirna house with Nikki' is returned (trigram >= 0.45).

-- ===== A3: multi-word OR ranking (conversational phrase, strict=false) =====
select title, score
from jsonb_to_recordset(search_moments_hybrid(
       'buying my Wantirna house and living with Nikki', null, null, null,
       false, false, 30))
       as r(id uuid, title text, score float)
order by score desc limit 5;
-- EXPECT: the Wantirna/Nikki moment ranks first; no zero-result AND collapse.

-- ===== A4: dossier boost — exact Era x Arc cell outranks archive-wide =====
select title, score
from jsonb_to_recordset(search_moments_hybrid(
       'Wantirna house Nikki', null,
       (select id from eras where start_year = 2011),
       (select id from arcs where slug = 'relationships'),
       false, false, 30))
       as r(id uuid, title text, score float);
-- EXPECT: score = (A3-style text score + 1) x 2.25 — the linked floor plus
-- the exact Era x Arc boost.

-- ===== A5: strict filtering =====
select count(*) as strict_arc_matches
from jsonb_to_recordset(search_moments_hybrid('', null,
       null, (select id from arcs where slug = 'relationships'),
       true, true, 100))
       as r(id uuid);
-- EXPECT: only moments linked to the relationships arc (>= 1).

-- ===== A6: save_session soft-ref durability =====
select save_session(
  '22222222-2222-4222-8222-222222222222',
  'live',
  'rebuild test',
  '99999999-9999-4999-8999-999999999999',   -- nonexistent era
  '88888888-8888-4888-8888-888888888888',   -- nonexistent arc
  '77777777-7777-4777-8777-777777777777',   -- nonexistent moment
  now() - interval '10 minutes',
  now(),
  '[{"i":0,"speaker":"user","text":"saved despite dead refs"}]'::jsonb,
  array[
    '11111111-1111-4111-8111-111111111111',  -- real moment
    '66666666-6666-4666-8666-666666666666'   -- nonexistent moment
  ]::uuid[]
) ->> 'recalled_moment_ids';
-- EXPECT: only the real moment id survives (silent intersection), and the
-- row saves with the dead focus_* ids set to NULL (soft refs: never an FK
-- rejection, never a dangling pointer).

-- ===== A7: save_session idempotency =====
select (save_session(
  '22222222-2222-4222-8222-222222222222',
  'record',
  'retry',
  null, null, null,
  now() - interval '10 minutes',
  now(),
  '[{"i":0,"speaker":"user","text":"retry"}]'::jsonb,
  '{}'
)) ->> 'topic_directive';
-- EXPECT: 'rebuild test' — the existing row is returned unchanged.

-- ===== A8: commit_extraction guard =====
select commit_extraction(
  '22222222-2222-4222-8222-222222222222',
  '{"summary": "x", "era_proposals": [], "moments": [], "baseline_era_refs": []}'::jsonb
);
-- EXPECT: this row was never committed, so it returns
-- {"committed": true, "created_moment_ids": []}.

-- ===== A9: set_moment_links drops dead ids and replaces links =====
select set_moment_links(
  '11111111-1111-4111-8111-111111111111',
  array[(select id from eras where start_year = 1988)]::uuid[],
  array[]::uuid[]
);
-- EXPECT: {"era_count": 1, "arc_count": 0}; the 2011 era link is replaced.

-- ===== A10: dossier mode returns era-linked moments with no text match =====
select title
from jsonb_to_recordset(search_moments_hybrid(
       'Ages 0–5', array['ages'], (select id from eras where start_year = 1988),
       null, false, false, 30))
       as r(title text);
-- EXPECT: 'Buying the Wantirna house with Nikki' (linked to 1988 by A9) is
-- returned although its text never says "ages".

-- ===== A11: an era proposal that duplicates an existing span reuses it =====
select save_session(
  '44444444-4444-4444-8444-444444444444', 'live', 'proposal test',
  null, null, null, now(), now(),
  '[{"i":0,"speaker":"user","text":"x"}]'::jsonb, '{}') ->> 'status';
select commit_extraction(
  '44444444-4444-4444-8444-444444444444',
  '{"summary": "x", "era_proposals": [{"temp_id": "p1", "title": "Dup",
    "start_year": 2011, "end_year": 2016, "description": null}],
    "moments": [], "baseline_era_refs": []}'::jsonb
) ->> 'committed';
select count(*) as eras_2011_2016 from eras where start_year = 2011 and end_year = 2016;
-- EXPECT: 'saved', then 'true' and 1 — no duplicate-key failure, no
-- second era.

-- ===== A12: updated_at moves on UPDATE (004 trigger) =====
update moments set updated_at = now() - interval '1 day'
where id = '11111111-1111-4111-8111-111111111111';
update moments set title = title
where id = '11111111-1111-4111-8111-111111111111';
select updated_at > now() - interval '1 minute' as updated_at_touched
from moments where id = '11111111-1111-4111-8111-111111111111';
-- EXPECT: true

-- ===== A13: the current year always has an era (004 / 003) =====
select count(*) as eras_covering_this_year
from eras
where start_year <= extract(year from now())::int
  and (end_year is null or end_year >= extract(year from now())::int);
-- EXPECT: >= 1

-- ===== A14: thin_stubs are ordered SHORTEST body first (plan 4.1.3) =====
insert into moments (id, title, body) values
  ('aaaa1111-1111-4111-8111-111111111111', 'Long stub', repeat('x', 200)),
  ('aaaa2222-2222-4222-8222-222222222222', 'Short stub', 'tiny')
on conflict (id) do nothing;
update moments set updated_at = now() - interval '5 days'
where id = 'aaaa1111-1111-4111-8111-111111111111';
select jsonb_path_query_array(get_bootstrap_payload(), '$.thin_stubs[*].title')
       as stub_order;
-- EXPECT: "Short stub" first, "Long stub" after it — length, not updated_at.

-- ===== A15: recent_momentum comes from the last committed session's links =====
select save_session(
  '33333333-3333-4333-8333-333333333333', 'live', 'momentum',
  null, null, null, now() - interval '9 minutes', now(),
  '[{"i":0,"speaker":"user","text":"I started Shine Tech"}]'::jsonb, '{}'
) ->> 'status';
select commit_extraction(
  '33333333-3333-4333-8333-333333333333',
  jsonb_build_object(
    'summary', 'momentum test',
    'era_proposals', '[]'::jsonb,
    'baseline_era_refs', '[]'::jsonb,
    'moments', jsonb_build_array(jsonb_build_object(
      'title', 'Street sweepers',
      'body', 'I bought two street sweepers.',
      'is_turning_point', true,
      'era_refs', jsonb_build_array((select id from eras where start_year = 2006)),
      'arc_refs', jsonb_build_array((select id from arcs where slug = 'career')),
      'anchors', jsonb_build_array(
        jsonb_build_object('turn', 0, 'quote', 'Shine Tech'))
    ))
  )
) ->> 'committed';
select
  (select title from eras
   where id = ((get_bootstrap_payload() -> 'recent_momentum' ->> 'era_id')::uuid))
    as momentum_era,
  (select title from arcs
   where id = ((get_bootstrap_payload() -> 'recent_momentum' ->> 'arc_id')::uuid))
    as momentum_arc;
-- EXPECT: 'Ages 18–23: ...' | 'Career & Business' — derived from the committed
-- moment's own era/arc links, never from sessions.focus_*.

-- ===== A16: baseline_era_refs may name an APPROVED era proposal =====
select save_session(
  '55555555-5555-4555-8555-555555555555', 'live', 'proposal baseline',
  null, null, null, now(), now(),
  '[{"i":0,"speaker":"user","text":"x"}]'::jsonb, '{}'
) ->> 'status';
select commit_extraction(
  '55555555-5555-4555-8555-555555555555',
  '{"summary": "x",
    "era_proposals": [{"temp_id": "p9", "title": "Ancestry",
                       "start_year": 1890, "end_year": 1920,
                       "description": null}],
    "moments": [], "baseline_era_refs": ["p9"]}'::jsonb
) ->> 'committed';
select title, baseline_status from eras where start_year = 1890;
-- EXPECT: 'Ancestry' | 'baselined' — the temp_id resolved through era_map.

-- ===== Cleanup =====
delete from sessions where id in ('22222222-2222-4222-8222-222222222222',
                                  '33333333-3333-4333-8333-333333333333',
                                  '44444444-4444-4444-8444-444444444444',
                                  '55555555-5555-4555-8555-555555555555');
delete from moments where id in ('11111111-1111-4111-8111-111111111111',
                                 'aaaa1111-1111-4111-8111-111111111111',
                                 'aaaa2222-2222-4222-8222-222222222222');
delete from moments where source_session_id is null
  and title in ('Street sweepers');
delete from eras where start_year = 1890 and end_year = 1920;
