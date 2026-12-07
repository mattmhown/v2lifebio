-- Life Bio v2 — seed: 10 contiguous, non-overlapping Eras (1988-2026,
-- verified against OWNER_BIRTH_YEAR = 1988: zero gaps, zero overlaps) and
-- 6 Core Arcs. Deterministic UUIDs so backend/scripts/reseed_v2.py and any
-- tooling can reference the same IDs. Idempotent: safe to re-run.

-- Eras (curated v1 descriptions preserved for eras 1-5, canonical spellings).

insert into eras (id, title, start_year, end_year, description, baseline_status)
values
  ('e5a00000-0000-4000-8000-000000000001',
   'Ages 0–5: Early Childhood', 1988, 1993,
   'Born in Mooroolbark, Victoria; moved as a baby to Coldstream near the Yarra Valley, Victoria.',
   'baselined'),
  ('e5a00000-0000-4000-8000-000000000002',
   'Ages 5–10: Childhood', 1993, 1998,
   'Living in Coldstream, Victoria, before moving to a new house in Chirnside Park around the start of high school or Year 8.',
   'baselined'),
  ('e5a00000-0000-4000-8000-000000000003',
   'Ages 10–15: Early Teens and High School Start', 1998, 2003,
   'Moved to Chirnside Park, Victoria around age 13 or 14, around the start of high school or Year 8; remained living there until about age 20.',
   'pending'),
  ('e5a00000-0000-4000-8000-000000000004',
   'Ages 15–18: Later High School', 2003, 2006,
   'Living in Chirnside Park; left school at the end of Year 11 (age 17) and started an electrical apprenticeship with Charles Morris Electrical Services.',
   'pending'),
  ('e5a00000-0000-4000-8000-000000000005',
   'Ages 18–23: Apprenticeship, Electrician Work, and Early Business', 2006, 2011,
   'Moved out around age 20 to rent a room in Croydon; completed four-year electrical apprenticeship around age 21; worked as an electrician and BMS technician with Schneider Electric; bought street sweepers and started Shine Tech Services.',
   'baselined'),
  ('e5a00000-0000-4000-8000-000000000006',
   'Ages 23–28', 2011, 2016, '', 'pending'),
  ('e5a00000-0000-4000-8000-000000000007',
   'Ages 28–31', 2016, 2019, '', 'pending'),
  ('e5a00000-0000-4000-8000-000000000008',
   'Ages 31–33', 2019, 2021, '', 'pending'),
  ('e5a00000-0000-4000-8000-000000000009',
   'Ages 33–35', 2021, 2023, '', 'pending'),
  ('e5a00000-0000-4000-8000-000000000010',
   'Ages 35–38', 2023, 2026, '', 'pending')
on conflict (id) do update
set title = excluded.title,
    start_year = excluded.start_year,
    end_year = excluded.end_year,
    description = excluded.description,
    baseline_status = excluded.baseline_status;

-- Core Arcs (kind = 'core'), replacing v1's hardcoded CATEGORIES enum.

insert into arcs (id, slug, title, kind, description, sort_order)
values
  ('a2c00000-0000-4000-8000-000000000001',
   'family', 'Family', 'core',
   'Parents, siblings, grandparents, household life, origins, and traditions', 1),
  ('a2c00000-0000-4000-8000-000000000002',
   'friendships', 'Friendships', 'core',
   'Mates, social circles, communities, and shared adventures', 2),
  ('a2c00000-0000-4000-8000-000000000003',
   'relationships', 'Relationships', 'core',
   'Romantic partners, dating, living together, love, and breakups', 3),
  ('a2c00000-0000-4000-8000-000000000004',
   'career', 'Career & Business', 'core',
   'Schooling, trades, jobs, businesses, projects, craft, and money', 4),
  ('a2c00000-0000-4000-8000-000000000005',
   'beliefs', 'Beliefs & Identity', 'core',
   'Principles, worldview, values, faith, perspective shifts, and self-understanding', 5),
  ('a2c00000-0000-4000-8000-000000000006',
   'health', 'Health & Mind', 'core',
   'Physical health, neurodivergence, stress, habits, fitness, and recovery', 6)
on conflict (id) do update
set slug = excluded.slug,
    title = excluded.title,
    kind = excluded.kind,
    description = excluded.description,
    sort_order = excluded.sort_order;
