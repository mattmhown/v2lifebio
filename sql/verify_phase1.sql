-- Phase 1 acceptance verification. Run in the Supabase SQL editor AFTER
-- 001, 002, 003. Each block maps to one acceptance criterion; every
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
  jsonb_typeof((get_bootstrap_payload() -> 'thin_stubs')) as stubs_type;
-- EXPECT: 10 | 6 | array | array | array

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
-- EXPECT: score ~2.25x the same query with p_era_id/p_arc_id null.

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

-- ===== Cleanup =====
delete from sessions where id = '22222222-2222-4222-8222-222222222222';
delete from moments where id = '11111111-1111-4111-8111-111111111111';
