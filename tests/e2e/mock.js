// Fixture data for the mocked api.php backend (see run.js).
const E = (n) => `e5a00000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const A = (n) => `a2c00000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;

const eras = [
  [1, 'Ages 0–5: Early Childhood', 1988, 1993, 'Born in Mooroolbark.', 'baselined', 2],
  [2, 'Ages 5–10: Childhood', 1993, 1998, 'Living in Coldstream.', 'baselined', 1],
  [3, 'Ages 10–15: Early Teens', 1998, 2003, 'Moved to Chirnside Park.', 'pending', 0],
  [4, 'Ages 15–18: Later High School', 2003, 2006, '', 'skipped', 0],
  [5, 'Ages 18–23: Apprenticeship', 2006, 2011, 'Electrical apprenticeship.', 'baselined', 3],
  [10, 'Ages 35–present', 2023, null, '', 'pending', 0],
].map(([n, title, s, e, d, b, c]) => ({
  id: E(n), title, start_year: s, end_year: e, description: d,
  baseline_status: b, moment_count: c,
}));

const arcs = [
  [1, 'family', 'Family', 'core', 3],
  [2, 'friendships', 'Friendships', 'core', 0],
  [3, 'relationships', 'Relationships', 'core', 0],
  [4, 'career', 'Career & Business', 'core', 2],
  [5, 'beliefs', 'Beliefs & Identity', 'core', 0],
  [6, 'health', 'Health & Mind', 'core', 1],
  [7, null, 'The band years', 'storyline', 1],
].map(([n, slug, title, kind, c], i) => ({
  id: A(n), slug, title, kind, description: '', start_year: kind === 'storyline' ? 2004 : null,
  end_year: kind === 'storyline' ? 2009 : null, sort_order: i + 1, moment_count: c,
  last_moment_at: null,
}));

const moment = (id, title, extra = {}) => ({
  id, title,
  body: `${title} — a longer body describing the scene in detail, the people around and how it felt.`,
  is_turning_point: false, date_text: 'around 1995', year_start: 1995, year_end: 1995,
  people: ['Mum', 'Dad'], places: ['Coldstream'], tags: ['house'],
  anchors: [{ session_id: 'b0000000-0000-4000-8000-000000000001', turn: 2, quote: 'the old house' }],
  source_session_id: 'b0000000-0000-4000-8000-000000000001',
  eras: [{ id: E(2), title: eras[1].title, start_year: 1993, end_year: 1998 }],
  arcs: [{ id: A(1), slug: 'family', title: 'Family', kind: 'core' }],
  created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:00:00Z',
  ...extra,
});

const moments = [
  moment('c0000000-0000-4000-8000-000000000001', 'The old house in Coldstream'),
  moment('c0000000-0000-4000-8000-000000000002', 'Leaving school after Year 11', {
    is_turning_point: true,
    arcs: [{ id: A(4), slug: 'career', title: 'Career & Business', kind: 'core' }],
  }),
];

const pastSession = {
  id: 'b0000000-0000-4000-8000-000000000001', mode: 'live', status: 'committed',
  topic_directive: 'Family in Coldstream', focus_era_id: E(2), focus_arc_id: A(1),
  focus_moment_id: null, started_at: '2026-12-05T09:00:00Z', ended_at: '2026-12-05T09:10:00Z',
  summary: 'Talked about the old house and the move.', process_error: null,
  transcript: [
    { i: 0, speaker: 'assistant', text: 'Tell me about the old house.' },
    { i: 1, speaker: 'user', text: 'It was the old house near the creek.' },
  ],
  extraction: {
    summary: 'Talked about the old house and the move.', era_proposals: [],
    moments: [{ title: 'The old house', body: 'Body', is_turning_point: false, date_text: null,
      year_start: 1995, year_end: null, era_refs: [E(2)], arc_refs: [A(1)], people: [], places: [],
      tags: [], anchors: [{ session_id: 'b0000000-0000-4000-8000-000000000001', turn: 1, quote: 'the old house' }] }],
    baseline_era_refs: [],
  },
  recalled_moment_ids: [],
};

function bootstrap() {
  return {
    owner_name: 'Matt Example', narrative_pov: 'first', max_session_seconds: 600,
    eras, arcs,
    era_arc_matrix: [
      { era_id: E(1), arc_id: A(1), moment_count: 2 },
      { era_id: E(2), arc_id: A(1), moment_count: 1 },
      { era_id: E(5), arc_id: A(4), moment_count: 2 },
      { era_id: E(5), arc_id: A(6), moment_count: 1 },
    ],
    recent_sessions: [pastSession],
    pending_sessions: [{ ...pastSession, id: 'b0000000-0000-4000-8000-000000000009', status: 'extracted', summary: null, topic_directive: '', focus_era_id: E(5), focus_arc_id: null, started_at: '2026-12-07T09:00:00Z' }],
    thin_stubs: [],
    suggested_topics: [
      { kind: 'era', title: 'Sketch Ages 10–15: Early Teens (1998–2003)', prompt: 'Open a fresh session into a life chapter with nothing recorded yet.', era_id: E(3) },
      { kind: 'era_arc', title: 'Explore Friendships during Ages 18–23: Apprenticeship', prompt: 'Fill a blind spot where a whole storyline is missing from an active chapter.', era_id: E(5), arc_id: A(2) },
      { kind: 'arc', title: 'Explore Relationships', prompt: 'The quietest storyline in the archive so far.', arc_id: A(3) },
    ],
  };
}

module.exports = { E, A, eras, arcs, moments, pastSession, bootstrap };
