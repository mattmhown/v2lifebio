/* global Vue */
/*
 * Life Bio v2 — zero-build Vue 3 PWA.
 *
 * v1's application (Nocturne Brass layout, five-view navigation, Listening
 * Room, Session Proofing, sheets, recovery, service worker) adapted to the
 * River Model: Eras, Arcs and Moments. Voice engines live in their own
 * modules (plan 6.2): AudioCapture, GrokLive (Live) and AaiRecorder (Record).
 */

import { api, recoveryStore } from './api.js';
import {
  AudioCapture,
  acquireWakeLock,
  releaseWakeLock,
} from './audio-capture.js';
import { GrokLive } from './grok-live.js';
import { AaiRecorder } from './aai-record.js';

const BUILD_ID = '2026-12-10a-v2-river';
const SUMMARY_POLL_LIMIT = 360000;
const DEFAULT_SESSION_SECONDS = 600;
const RECONNECT_TURNS = 8;
const WRAP_UP_SECONDS = 30;
const WRAP_UP_NOTE =
  'About 30 seconds of this session are left. Do not cut him off or ' +
  'mention the time. At your next turn, help him reach a natural stopping ' +
  'point: reflect back in a sentence what he shared and say you will pick ' +
  'it up next time.';
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let serviceWorkerReloading = false;

// Voice engines stay outside Vue's reactivity: WebSockets, AudioContexts
// and worklet ports must never be wrapped in proxies.
let engine = null;
let recoveryQueue = Promise.resolve();
let recoveryWarned = false;

const clone = (value) => JSON.parse(JSON.stringify(value));

const asInt = (value) => {
  if (value === '' || value === null || value === undefined) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : null;
};

const orderedYears = (start, end) => (
  asInt(start) === null ||
  asInt(end) === null ||
  asInt(start) <= asInt(end)
);

const isUuid = (value) => UUID_PATTERN.test(String(value || ''));

/*
 * One soft bell (about a second), synthesised on the session's own
 * AudioContext: no file to cache, and it plays through the same output as
 * Rubi, so the browser's echo cancellation treats it the same way.
 */
function playChime(context) {
  if (!context || context.state !== 'running') return;
  const now = context.currentTime;
  const gain = context.createGain();
  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(0.2, now + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + 1.2);
  gain.connect(context.destination);

  // A fundamental and a quieter inharmonic partial read as a bell.
  for (const [frequency, level] of [[880, 1], [2420, 0.35]]) {
    const partial = context.createGain();
    partial.gain.value = level;
    const tone = context.createOscillator();
    tone.type = 'sine';
    tone.frequency.value = frequency;
    tone.connect(partial).connect(gain);
    tone.start(now);
    tone.stop(now + 1.25);
    tone.onended = () => {
      try { tone.disconnect(); partial.disconnect(); } catch {}
    };
  }
  setTimeout(() => { try { gain.disconnect(); } catch {} }, 1400);
}

/*
 * Live only: consecutive owner rows with nothing from Rubi between them are
 * one turn. Server VAD can end his turn at a pause and open a new item when
 * he carries on; the new transcript may repeat the first part (session
 * 835f213f) or continue it.
 */
function mergeUserRuns(turns) {
  const key = (text) =>
    String(text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const merged = [];
  for (const turn of turns) {
    const last = merged[merged.length - 1];
    if (last && last.speaker === 'user' && turn.speaker === 'user') {
      const before = key(last.text);
      const after = key(turn.text);
      let text;
      if (after.startsWith(before)) text = turn.text;
      else if (before.startsWith(after)) text = last.text;
      else text = `${last.text} ${turn.text}`;
      merged[merged.length - 1] = { ...last, text };
      continue;
    }
    merged.push({ ...turn });
  }
  return merged;
}

const normaliseSpace = (value) => String(value || '').replace(/\s+/g, ' ').trim();

/*
 * The one provenance rule, the same one backend/sanitise.py applies:
 * whitespace-normalised, case-insensitive substring of the cited turn.
 * Proofing checks every anchor with it so a quote that no longer matches
 * is shown as broken instead of disappearing at commit (invariant 5).
 */
const quoteMatches = (quote, source) => {
  const cleaned = normaliseSpace(quote);
  if (!cleaned) return false;
  return normaliseSpace(source).toLowerCase().includes(cleaned.toLowerCase());
};

const ICONS = {
  story:
    '<path d="M12 5.4C10 3.9 7.3 3.5 4.5 3.9v14.4c2.8-.4 5.5 0 7.5 1.5 2-1.5 4.7-1.9 7.5-1.5V3.9c-2.8-.4-5.5 0-7.5 1.5z" /><path d="M12 5.4v14.4" />',
  live:
    '<circle cx="12" cy="12" r="1.5" /><path d="M8.6 15.4a4.8 4.8 0 0 1 0-6.8" /><path d="M15.4 8.6a4.8 4.8 0 0 1 0 6.8" /><path d="M5.8 18.2a8.8 8.8 0 0 1 0-12.4" /><path d="M18.2 5.8a8.8 8.8 0 0 1 0 12.4" />',
  record:
    '<rect x="9" y="2.5" width="6" height="11" rx="3" /><path d="M5.5 11a6.5 6.5 0 0 0 13 0" /><path d="M12 17.5V21" /><path d="M8.5 21h7" />',
  search:
    '<circle cx="11" cy="11" r="6.5" /><path d="m20 20-4.4-4.4" />',
  atlas:
    '<circle cx="12" cy="12" r="9" /><path d="m15.5 8.5-2 5-5 2 2-5z" />',
  refresh:
    '<path d="M21 12a9 9 0 1 1-2.6-6.4" /><path d="M21 4v5h-5" />',
  close:
    '<path d="m6 6 12 12" /><path d="M18 6 6 18" />',
  chevronRight:
    '<path d="m9 5 7 7-7 7" />',
  arrowRight:
    '<path d="M4 12h16" /><path d="m13 5 7 7-7 7" />',
  plus:
    '<path d="M12 5v14" /><path d="M5 12h14" />',
  moreHorizontal:
    '<circle cx="5" cy="12" r="1.4" /><circle cx="12" cy="12" r="1.4" /><circle cx="19" cy="12" r="1.4" />',
  lock:
    '<rect x="5" y="10.5" width="14" height="10" rx="2.5" /><path d="M8.5 10.5v-3a3.5 3.5 0 0 1 7 0v3" />',
  shieldCheck:
    '<path d="M12 3 5 5.8v5.4c0 4.4 3 7.6 7 9.3 4-1.7 7-4.9 7-9.3V5.8z" /><path d="m9 11.6 2.1 2.1 4.2-4.2" />',
  alert:
    '<path d="M12 4.2 2.9 19.8h18.2z" /><path d="M12 9.8v4.6" /><path d="M12 17.2h.01" />',
  stopSquare:
    '<rect x="5.5" y="5.5" width="13" height="13" rx="2.5" />',
  pin:
    '<path d="M12 21s-6.5-5.4-6.5-10a6.5 6.5 0 0 1 13 0c0 4.6-6.5 10-6.5 10z" /><circle cx="12" cy="10.5" r="2.3" />',
  layers:
    '<path d="m12 3.5 8.5 4.7L12 12.9 3.5 8.2z" /><path d="m4.2 12.6 7.8 4.3 7.8-4.3" /><path d="m4.2 16.6 7.8 4.3 7.8-4.3" />',
  check:
    '<path d="m5 12.5 4.5 4.5L19 7.5" />',
  edit:
    '<path d="M4 20h4.5L20 8.5a2.1 2.1 0 0 0-3-3L5.5 17z" /><path d="m14.5 6 3 3" />',
  trash:
    '<path d="M4.5 6.5h15" /><path d="M8 6.5V5a1.5 1.5 0 0 1 1.5-1.5h5A1.5 1.5 0 0 1 16 5v1.5" /><path d="M6.5 6.5 7.4 19a2 2 0 0 0 2 1.9h5.2a2 2 0 0 0 2-1.9l.9-12.5" /><path d="M10 10.5v6" /><path d="M14 10.5v6" />',
  mic:
    '<rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0" /><path d="M12 18v3" />',
  volume:
    '<path d="M11 5 6.5 9H3v6h3.5L11 19z" /><path d="M15.5 8.5a5 5 0 0 1 0 7" /><path d="M18.5 5.5a9 9 0 0 1 0 13" />',
  family:
    '<circle cx="8" cy="8" r="2.6" /><path d="M3.5 19c.4-3 2.2-5 4.5-5s4.1 2 4.5 5" /><circle cx="16.5" cy="9.5" r="2.1" /><path d="M13.5 19c.3-2.5 1.5-4.3 3-4.3s2.7 1.8 3 4.3" />',
  people:
    '<circle cx="9" cy="8.5" r="3" /><path d="M3.5 19.5c.5-3.4 2.7-5.5 5.5-5.5s5 2.1 5.5 5.5" /><circle cx="16.5" cy="9.5" r="2.4" /><path d="M15.5 14.2c2.6.3 4.4 2.3 4.9 5.3" />',
  heart:
    '<path d="M12 19.5s-7.5-4.6-7.5-10.1A4.2 4.2 0 0 1 12 6.9a4.2 4.2 0 0 1 7.5 2.5c0 5.5-7.5 10.1-7.5 10.1z" />',
  turning_point:
    '<path d="M12 21v-7" /><path d="M12 14c0-4.5-3.5-5.5-6.5-7" /><path d="M12 14c0-4.5 3.5-5.5 6.5-7" /><path d="m14.5 4.5 3 2.5-3 2.5" />',
  work:
    '<rect x="3.5" y="7.5" width="17" height="12" rx="2.5" /><path d="M9 7.5V6a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v1.5" /><path d="M3.5 12.5h17" />',
  beliefs:
    '<path d="M9.5 17.5v-1.2c0-1.3-.6-2.3-1.5-3.3a5.5 5.5 0 1 1 8 0c-.9 1-1.5 2-1.5 3.3v1.2" /><path d="M9.5 20.5h5" />',
  health:
    '<path d="M3 12.5h4l2-5.5 4 11 2.2-5.5H21" />',
  headphones:
    '<path d="M4.5 15.5V12a7.5 7.5 0 0 1 15 0v3.5" /><rect x="3.5" y="14" width="4" height="6.5" rx="1.6" /><rect x="16.5" y="14" width="4" height="6.5" rx="1.6" />',
};

const icon = (name) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ''}</svg>`;

const ARC_ICONS = {
  family: 'family',
  friendships: 'people',
  relationships: 'heart',
  career: 'work',
  beliefs: 'beliefs',
  health: 'health',
};

function arcIcon(arc) {
  if (!arc) return icon('layers');
  return icon(ARC_ICONS[arc.slug] || 'layers');
}

const arcStatus = (arc) => (arc && arc.moment_count > 0 ? 'covered' : 'pending');

/* ================================================================ cards */

const MomentCard = {
  props: {
    moment: { type: Object, required: true },
  },
  emits: ['open'],

  computed: {
    meta() {
      const eras = (this.moment.eras || []).map((era) => era.title);
      const arcs = (this.moment.arcs || []).map((arc) => arc.title);
      return [...eras, ...arcs];
    },
  },

  template: `
    <button
      type="button"
      class="entry-card is-tappable"
      @click="$emit('open', moment.id)"
    >
      <div class="entry-card-meta">
        <span v-if="moment.is_turning_point" class="entry-card-pill turning-pill">
          <span class="chip-icon" v-html="icon('turning_point')"></span>
          Turning point
        </span>
        <span v-if="moment.date_text" class="entry-card-date">
          {{ moment.date_text }}
        </span>
        <span v-for="item in meta" :key="item" class="entry-card-pill">
          {{ item }}
        </span>
      </div>

      <h3>{{ moment.title }}</h3>
      <p>{{ moment.body }}</p>

      <div class="entry-card-footer">
        <span>
          {{ moment.people && moment.people.length
            ? moment.people.join(', ')
            : 'Life Bio' }}
        </span>
        <span class="entry-card-cue">
          Read <span class="cue-icon" v-html="icon('arrowRight')"></span>
        </span>
      </div>
    </button>
  `,
};

/* =============================================== Smart Topic Lobby */

const FocusPicker = {
  props: {
    mode: { type: String, required: true },
    eras: { type: Array, default: () => [] },
    arcs: { type: Array, default: () => [] },
    suggestions: { type: Array, default: () => [] },
    initialFocus: { type: Object, default: null },
    maxSeconds: { type: Number, default: DEFAULT_SESSION_SECONDS },
  },
  emits: ['start'],

  data() {
    return {
      topic: '',
      targetOpen: false,
      choice: 'era',
      eraId: '',
      arcId: '',
      momentId: '',
      momentTitle: '',
      momentQuery: '',
      momentResults: [],
      searching: false,
      searchError: '',
      searchDebounceTimer: null,
    };
  },

  computed: {
    selectedEra() {
      return this.eras.find((era) => era.id === this.eraId) || null;
    },

    selectedArc() {
      return this.arcs.find((arc) => arc.id === this.arcId) || null;
    },

    hasTarget() {
      return Boolean(this.eraId || this.arcId || this.momentId);
    },

    targetSummary() {
      return [
        this.selectedEra?.title,
        this.selectedArc?.title,
        this.momentId ? this.momentTitle || 'A moment' : '',
      ].filter(Boolean).join(' · ');
    },

    startLabel() {
      if (this.mode === 'record') return 'Start recording';
      if (this.hasTarget) return 'Start interview';
      if (this.topic.trim()) return 'Start with this topic';
      return 'Start open-ended with Rubi';
    },

    maxMinutes() {
      return Math.round((this.maxSeconds || DEFAULT_SESSION_SECONDS) / 60);
    },
  },

  watch: {
    initialFocus: {
      immediate: true,
      handler(focus, previous) {
        if (focus) this.applyInitialFocus(focus);
        else if (previous) this.applyInitialFocus({});
      },
    },

    momentQuery() {
      clearTimeout(this.searchDebounceTimer);
      this.searchDebounceTimer = setTimeout(() => {
        this.searchMoments();
      }, 280);
    },
  },

  beforeUnmount() {
    clearTimeout(this.searchDebounceTimer);
  },

  methods: {
    applyInitialFocus(focus) {
      this.topic = focus.topic_directive || '';
      this.eraId = focus.era_id || '';
      this.arcId = focus.arc_id || '';
      this.momentId = focus.moment_id || '';
      this.momentTitle = focus.moment_title || '';
      this.targetOpen = this.hasTarget;

      if (this.momentId) this.choice = 'moment';
      else if (this.arcId && !this.eraId) this.choice = 'arc';
      else this.choice = 'era';

      if (this.momentId && !this.momentTitle) {
        api(`/v1/moments/${encodeURIComponent(this.momentId)}`)
          .then((moment) => { this.momentTitle = moment.title; })
          .catch(() => {});
      }
    },

    async searchMoments() {
      this.searchError = '';

      if (!this.momentQuery.trim()) {
        this.momentResults = [];
        return;
      }

      this.searching = true;

      try {
        this.momentResults = await api(
          `/v1/moments?q=${encodeURIComponent(this.momentQuery)}&limit=8`,
        );
      } catch (error) {
        this.momentResults = [];
        this.searchError = error.message;
      } finally {
        this.searching = false;
      }
    },

    toggleEra(id) {
      this.eraId = this.eraId === id ? '' : id;
    },

    toggleArc(id) {
      this.arcId = this.arcId === id ? '' : id;
    },

    selectMoment(moment) {
      if (this.momentId === moment.id) {
        this.momentId = '';
        this.momentTitle = '';
        return;
      }
      this.momentId = moment.id;
      this.momentTitle = moment.title;
    },

    clearTargets() {
      this.eraId = '';
      this.arcId = '';
      this.momentId = '';
      this.momentTitle = '';
    },

    suggestionIcon(card) {
      if (card.arc_id) {
        return arcIcon(this.arcs.find((arc) => arc.id === card.arc_id));
      }
      if (card.moment_id) return icon('edit');
      if (card.era_id) return icon('story');
      return icon('live');
    },

    startSuggestion(card) {
      // The card's title is display copy ("Sketch …", "Flesh out: …"); the
      // backend derives the search topic from the card's own targets.
      this.$emit('start', {
        topic_directive: '',
        era_id: card.era_id || null,
        arc_id: card.arc_id || null,
        moment_id: card.moment_id || null,
        open_ended: false,
        title: card.title,
      });
    },

    start() {
      const topic = this.topic.trim();
      const openEnded = this.mode === 'live' && !topic && !this.hasTarget;
      const title =
        topic ||
        (this.momentId ? this.momentTitle : '') ||
        [this.selectedEra?.title, this.selectedArc?.title]
          .filter(Boolean).join(' · ') ||
        (this.mode === 'live' ? 'Open conversation' : 'Free recording');

      this.$emit('start', {
        topic_directive: topic,
        era_id: this.eraId || null,
        arc_id: this.arcId || null,
        moment_id: this.momentId || null,
        open_ended: openEnded,
        title,
      });
    },
  },

  template: `
    <section class="focus-picker">
      <div class="picker-head">
        <div class="eyebrow">ONE SESSION · ONE CONVERSATION</div>
        <h2>
          {{ mode === 'live'
            ? 'What’s on your mind today?'
            : 'What are you recording?' }}
        </h2>

        <p class="focus-picker-intro">
          {{ mode === 'live'
            ? 'Pick a suggestion, name a topic, or simply start talking. Rubi looks up what is already recorded only when it helps.'
            : 'Speak freely. No one answers, and Life Bio stores no audio—only the collated transcript.' }}
        </p>
      </div>

      <div v-if="suggestions.length" class="suggestion-list">
        <div class="eyebrow">SUGGESTED FOR YOU</div>
        <button
          v-for="card in suggestions"
          :key="card.title"
          type="button"
          class="suggestion-card is-tappable"
          @click="startSuggestion(card)"
        >
          <span class="macro-medallion">
            <span class="cue-icon" v-html="suggestionIcon(card)"></span>
          </span>
          <span class="suggestion-copy">
            <strong>{{ card.title }}</strong>
            <span>{{ card.prompt }}</span>
          </span>
          <span class="suggestion-cue cue-icon" v-html="icon('arrowRight')"></span>
        </button>
      </div>

      <div class="focus-config topic-config">
        <div class="eyebrow">OR NAME YOUR OWN TOPIC</div>
        <form class="focus-entry-search well-recessed" @submit.prevent="start">
          <input
            v-model="topic"
            type="text"
            enterkeyhint="go"
            placeholder="A person, a place, a year, a feeling…"
            aria-label="Topic for this session"
          >
          <button
            v-if="topic"
            type="button"
            class="focus-search-submit"
            aria-label="Clear topic"
            @click="topic = ''"
          >
            <span class="cue-icon" v-html="icon('close')"></span>
          </button>
        </form>
      </div>

      <div class="target-panel">
        <button
          type="button"
          class="target-toggle"
          :aria-expanded="targetOpen ? 'true' : 'false'"
          @click="targetOpen = !targetOpen"
        >
          <span class="target-toggle-copy">
            <strong>Target an Era, Arc, or Moment</strong>
            <span>{{ targetSummary || 'Optional' }}</span>
          </span>
          <span class="draft-entry-chevron" :class="{ open: targetOpen }">
            <span class="cue-icon" v-html="icon('chevronRight')"></span>
          </span>
        </button>

        <template v-if="targetOpen">
          <div class="segment-track" role="tablist">
            <button
              type="button"
              class="segment-key"
              :class="{ active: choice === 'era' }"
              @click="choice = 'era'"
            >
              Era
            </button>
            <button
              type="button"
              class="segment-key"
              :class="{ active: choice === 'arc' }"
              @click="choice = 'arc'"
            >
              Arc
            </button>
            <button
              type="button"
              class="segment-key"
              :class="{ active: choice === 'moment' }"
              @click="choice = 'moment'"
            >
              Moment
            </button>
          </div>

          <div v-if="choice === 'era'" class="focus-config">
            <div class="eyebrow">CHOOSE AN ERA</div>
            <div class="era-select-list">
              <button
                v-for="era in eras"
                :key="era.id"
                type="button"
                class="era-select-row"
                :class="{ selected: eraId === era.id }"
                @click="toggleEra(era.id)"
              >
                <span class="era-select-radio" aria-hidden="true"></span>
                <strong>{{ era.title }}</strong>
                <span class="era-select-years">
                  {{ era.start_year || '?' }}–{{ era.end_year || 'now' }}
                </span>
              </button>
            </div>
          </div>

          <div v-else-if="choice === 'arc'" class="focus-config">
            <div class="eyebrow">CHOOSE AN ARC</div>
            <div class="theme-select-list">
              <button
                v-for="arc in arcs"
                :key="arc.id"
                type="button"
                class="theme-select-row"
                :class="{ selected: arcId === arc.id }"
                @click="toggleArc(arc.id)"
              >
                <span class="theme-select-icon" v-html="arcIcon(arc)"></span>
                <strong>{{ arc.title }}</strong>
                <span class="era-select-radio" aria-hidden="true"></span>
              </button>
            </div>
          </div>

          <div v-else class="focus-config">
            <div class="eyebrow">FIND THE MOMENT TO EXTEND</div>

            <form class="focus-entry-search well-recessed" @submit.prevent="searchMoments">
              <input
                v-model="momentQuery"
                type="search"
                placeholder="Search an existing moment…"
              >
              <button
                type="submit"
                class="focus-search-submit"
                aria-label="Search moments"
              >
                <span class="cue-icon" v-html="icon('search')"></span>
              </button>
            </form>

            <p v-if="searchError" class="focus-search-error">{{ searchError }}</p>
            <p v-else-if="searching" class="focus-search-status">Searching…</p>

            <div v-if="momentId" class="focus-entry-result selected">
              <strong>{{ momentTitle || 'Selected moment' }}</strong>
              <span>Selected for this session</span>
            </div>

            <button
              v-for="moment in momentResults"
              :key="moment.id"
              v-show="moment.id !== momentId"
              type="button"
              class="focus-entry-result"
              @click="selectMoment(moment)"
            >
              <strong>{{ moment.title }}</strong>
              <span>{{ moment.date_text || 'Undated' }}</span>
            </button>
          </div>

          <button
            v-if="hasTarget"
            type="button"
            class="text-button target-clear"
            @click="clearTargets"
          >
            Clear target
          </button>
        </template>
      </div>

      <div class="focus-start">
        <div class="trust-strip">
          <span>{{ maxMinutes }} min max</span>
          <span>Keep screen awake</span>
          <span>Local recovery active</span>
          <span>No audio stored</span>
        </div>

        <button type="button" class="btn btn-brass btn-hero" @click="start">
          {{ startLabel }}
          <span class="cue-icon" v-html="icon('arrowRight')"></span>
        </button>
      </div>
    </section>
  `,
};

/* ================================================== Listening Room */

const CaptureConsole = {
  props: {
    mode: { type: String, required: true },
    capture: { type: Object, required: true },
    timeLabel: { type: String, required: true },
    recoveryOk: { type: Boolean, default: true },
  },
  emits: [
    'finish',
    'resume-audio',
    'reconnect',
  ],

  data() {
    return {
      sanctuaryMode: false,
      recoveryPulse: false,
      recoveryPulseTimer: null,
    };
  },

  computed: {
    medallionClass() {
      if (this.capture.statusKind === 'error') return 'error';
      if (this.capture.statusKind === 'speaking') return 'speaking';
      if (this.capture.statusKind === 'thinking') return 'thinking';
      return 'listening';
    },

    latestTurn() {
      return this.capture.transcript[this.capture.transcript.length - 1] || null;
    },

    timeTone() {
      if (this.capture.remaining <= 30) return 'danger';
      if (this.capture.remaining <= 120) return 'warn';
      return '';
    },

    dropped() {
      return ['dropped', 'reconnecting'].includes(this.capture.phase);
    },
  },

  watch: {
    'capture.transcript.length': {
      handler() {
        this.flashRecoveryPulse();
        this.scrollCaptions();
      },
      flush: 'post',
    },

    'capture.assistantPartial': {
      handler() {
        this.scrollCaptions();
      },
      flush: 'post',
    },
  },

  beforeUnmount() {
    clearTimeout(this.recoveryPulseTimer);
  },

  methods: {
    flashRecoveryPulse() {
      this.recoveryPulse = true;
      clearTimeout(this.recoveryPulseTimer);
      this.recoveryPulseTimer = setTimeout(() => {
        this.recoveryPulse = false;
      }, 700);
    },

    scrollCaptions() {
      this.$nextTick(() => {
        const panel = this.$refs.captions;
        if (panel) panel.scrollTop = panel.scrollHeight;
      });
    },
  },

  template: `
    <section class="capture-shell">
      <header class="capture-topbar">
        <div class="capture-focus">
          <div class="eyebrow">
            {{ mode === 'live' ? 'LIVE INTERVIEW' : 'VOICE RECORDING' }}
          </div>
          <strong>{{ capture.title }}</strong>
        </div>

        <div class="capture-timer" :class="timeTone">{{ timeLabel }}</div>
      </header>

      <div class="safety-strip" :class="{ pulsing: recoveryPulse && recoveryOk }">
        <span class="safety-left" :class="{ failed: !recoveryOk }">
          <span class="safety-dot" aria-hidden="true"></span>
          {{ recoveryOk
            ? 'Local recovery active'
            : 'Local recovery unavailable — finish to save' }}
        </span>

        <span class="safety-right">
          <span class="safety-icon" v-html="icon('lock')"></span>
          No audio stored
        </span>
      </div>

      <div class="capture-stage">
        <div class="capture-instrument">
          <div class="capture-medallion" :class="medallionClass" aria-hidden="true">
            <span class="wave-bar"></span>
            <span class="wave-bar"></span>
            <span class="wave-bar"></span>
            <span class="wave-bar"></span>
            <span class="wave-bar"></span>
          </div>

          <div class="capture-state">{{ capture.status }}</div>

          <button
            type="button"
            class="sanctuary-toggle"
            @click="sanctuaryMode = !sanctuaryMode"
          >
            {{ sanctuaryMode ? 'Transcript' : 'Sanctuary' }}
          </button>
        </div>

        <div
          v-if="!sanctuaryMode"
          ref="captions"
          class="caption-panel"
        >
          <div
            v-if="!capture.transcript.length && !capture.partial && !capture.assistantPartial"
            class="caption-empty"
          >
            {{ mode === 'live'
              ? 'Rubi will appear here. Speak naturally; there is no fixed questionnaire.'
              : 'Start speaking when you are ready. Final transcription turns will collect here.' }}
          </div>

          <div
            v-for="turn in capture.transcript"
            :key="turn.seq"
            class="caption-turn"
            :class="turn.speaker"
          >
            <span class="caption-speaker">
              {{ turn.speaker === 'user' ? 'YOU' : 'RUBI' }}
            </span>
            {{ turn.text }}
            <span v-if="turn.stopped_early" class="caption-note">
              Interrupted
            </span>
          </div>

          <div
            v-if="capture.assistantPartial"
            class="caption-turn assistant caption-partial"
          >
            <span class="caption-speaker">RUBI · SPEAKING</span>
            {{ capture.assistantPartial }}
          </div>

          <div
            v-if="capture.partial"
            class="caption-turn user caption-partial"
          >
            <span class="caption-speaker">YOU · LISTENING</span>
            {{ capture.partial }}
          </div>
        </div>

        <div v-else class="sanctuary-view">
          <div
            v-if="!latestTurn && !capture.partial && !capture.assistantPartial"
            class="caption-empty"
          >
            Speak naturally. Only the latest words will show here.
          </div>

          <div
            v-else-if="capture.assistantPartial"
            class="sanctuary-turn assistant"
          >
            <span class="caption-speaker">RUBI</span>
            {{ capture.assistantPartial }}
          </div>

          <div
            v-else-if="latestTurn"
            class="sanctuary-turn"
            :class="latestTurn.speaker"
          >
            <span class="caption-speaker">
              {{ latestTurn.speaker === 'user' ? 'YOU' : 'RUBI' }}
            </span>
            {{ latestTurn.text }}
          </div>

          <div v-if="capture.partial" class="sanctuary-turn user partial">
            <span class="caption-speaker">YOU · LISTENING</span>
            {{ capture.partial }}
          </div>
        </div>
      </div>

      <footer class="capture-controls">
        <button
          v-if="capture.audio_resume_required && !dropped"
          type="button"
          class="btn btn-mineral btn-hero"
          @click="$emit('resume-audio')"
        >
          Resume audio
        </button>

        <template v-if="capture.data">
          <template v-if="dropped">
            <button
              type="button"
              class="btn btn-brass btn-hero"
              :disabled="capture.phase === 'reconnecting' || capture.finishing"
              @click="$emit('reconnect')"
            >
              <span class="cue-icon" v-html="icon('refresh')"></span>
              {{ capture.phase === 'reconnecting' ? 'Reconnecting…' : 'Reconnect & continue' }}
            </button>

            <div class="deck-row single">
              <button
                type="button"
                class="btn btn-ghost deck-key"
                :disabled="capture.phase === 'reconnecting' || capture.finishing"
                @click="$emit('finish')"
              >
                {{ capture.finishing ? 'Saving…' : 'Finish & save now' }}
              </button>
            </div>
          </template>

          <div v-else class="deck-row single">
            <button
              type="button"
              class="btn btn-brass deck-key"
              :disabled="capture.finishing || capture.phase === 'preparing' || capture.phase === 'connecting'"
              @click="$emit('finish')"
            >
              <span v-if="!capture.finishing" class="cue-icon" v-html="icon('check')"></span>
              {{ capture.finishing ? 'Saving…' : 'Finish & save' }}
            </button>
          </div>
        </template>
      </footer>
    </section>
  `,
};

/* ========================================================= chips (v1) */

const ChipInput = {
  props: {
    modelValue: { type: Array, default: () => [] },
    placeholder: { type: String, default: 'Add' },
  },
  emits: ['update:modelValue'],

  data() {
    return { draft: '' };
  },

  methods: {
    addChip() {
      const value = this.draft.trim();
      if (!value) return;

      if (!this.modelValue.includes(value)) {
        this.$emit('update:modelValue', [...this.modelValue, value]);
      }

      this.draft = '';
    },

    removeChip(index) {
      this.$emit(
        'update:modelValue',
        this.modelValue.filter((_, itemIndex) => itemIndex !== index),
      );
    },

    onKeydown(event) {
      if (event.key === ',') {
        event.preventDefault();
        this.addChip();
      }
    },
  },

  template: `
    <div class="chip-input">
      <span v-for="(chip, index) in modelValue" :key="chip" class="chip">
        {{ chip }}
        <button
          type="button"
          class="chip-remove"
          :aria-label="'Remove ' + chip"
          @click="removeChip(index)"
        >
          <span class="cue-icon" v-html="icon('close')"></span>
        </button>
      </span>

      <input
        v-model="draft"
        type="text"
        :placeholder="placeholder"
        @keydown.enter.prevent="addChip"
        @keydown="onKeydown"
      >

      <button
        type="button"
        class="chip-add"
        aria-label="Add item"
        @click="addChip"
      >
        <span class="cue-icon" v-html="icon('plus')"></span>
      </button>
    </div>
  `,
};

const EMPTY_EXTRACTION = () => ({
  summary: '',
  era_proposals: [],
  moments: [],
  baseline_era_refs: [],
});

/* ================================================================ app */

const app = Vue.createApp({
  components: {
    MomentCard,
    FocusPicker,
    CaptureConsole,
    ChipInput,
  },

  data() {
    return {
      ready: false,
      bootError: '',
      refreshing: false,
      view: 'home',

      navigation: [
        { id: 'home', short: 'Story', icon: icon('story') },
        { id: 'live', short: 'Live', icon: icon('live') },
        { id: 'record', short: 'Record', icon: icon('record') },
        { id: 'search', short: 'Search', icon: icon('search') },
        { id: 'progress', short: 'Atlas', icon: icon('atlas') },
      ],

      bootstrap: {
        owner_name: '',
        narrative_pov: 'first',
        max_session_seconds: DEFAULT_SESSION_SECONDS,
        eras: [],
        arcs: [],
        era_arc_matrix: [],
        recent_sessions: [],
        pending_sessions: [],
        thin_stubs: [],
        suggested_topics: [],
      },

      setupFocus: null,
      homeFocus: null,
      homeMoments: [],
      homeMomentsLoading: false,

      search: {
        q: '',
        era_id: '',
        arc_id: '',
        turning_point_only: false,
        results: [],
        searched: false,
        loading: false,
      },

      capture: null,
      timer: null,
      liveErrorTimer: null,

      session: null,
      summaryDraft: null,
      summaryTab: 'extraction',
      summaryProcessing: false,
      summaryBusy: false,
      summaryError: '',
      summaryPoll: null,
      droppedAnchors: [],

      moment: null,
      momentDraft: null,
      momentSaving: false,
      eraDraft: null,
      arcDraft: null,

      recovery: null,
      recoverySaving: false,
      recoveryFailed: false,

      toasts: [],
      toastSequence: 0,

      installPrompt: null,
      installDismissed: false,
      iosDevice: false,

      swRegistration: null,
      updateAvailable: false,

      openEraMenuId: null,
      expandedDraftMoments: {},
      searchDebounceTimer: null,
    };
  },

  computed: {
    eras() {
      return this.bootstrap.eras || [];
    },

    arcs() {
      return this.bootstrap.arcs || [];
    },

    coreArcs() {
      return this.arcs
        .filter((arc) => arc.kind === 'core')
        .sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
    },

    storylineArcs() {
      return this.arcs.filter((arc) => arc.kind !== 'core');
    },

    orderedArcs() {
      return [...this.coreArcs, ...this.storylineArcs];
    },

    suggestions() {
      return (this.bootstrap.suggested_topics || []).slice(0, 5);
    },

    topSuggestion() {
      return this.suggestions[0] || null;
    },

    maxSessionSeconds() {
      return this.bootstrap.max_session_seconds || DEFAULT_SESSION_SECONDS;
    },

    matrixCounts() {
      const counts = {};
      for (const cell of this.bootstrap.era_arc_matrix || []) {
        counts[`${cell.era_id}:${cell.arc_id}`] = cell.moment_count || 0;
      }
      return counts;
    },

    completedEraCount() {
      return this.eras.filter((era) => era.baseline_status === 'baselined').length;
    },

    exploredCoreArcCount() {
      return this.coreArcs.filter((arc) => arc.moment_count > 0).length;
    },

    // The Life Map is the era spine (plan Tier 1: Life Spine), seeded
    // with the archive; it is in place as soon as eras exist.
    lifeMapStatus() {
      return this.eras.length ? 'covered' : 'current';
    },

    eraSweepStatus() {
      if (!this.eras.length) return 'pending';
      return this.eras.every((era) => era.baseline_status !== 'pending')
        ? 'covered'
        : 'current';
    },

    arcSweepStatus() {
      if (!this.coreArcs.length) return 'pending';
      return this.exploredCoreArcCount === this.coreArcs.length
        ? 'covered'
        : 'current';
    },

    foundationComplete() {
      return this.lifeMapStatus === 'covered' &&
        this.eraSweepStatus === 'covered' &&
        this.arcSweepStatus === 'covered';
    },

    recentSessions() {
      const seen = new Set();
      return [
        ...(this.bootstrap.pending_sessions || []),
        ...(this.bootstrap.recent_sessions || []),
      ]
        .filter((session) => {
          if (!session?.id || seen.has(session.id)) return false;
          seen.add(session.id);
          return true;
        })
        .sort((a, b) => String(b.started_at || '').localeCompare(String(a.started_at || '')))
        .slice(0, 8);
    },

    timeRemaining() {
      const seconds = Math.max(
        0,
        this.capture ? this.capture.remaining || 0 : this.maxSessionSeconds,
      );
      const minutes = Math.floor(seconds / 60);
      return `${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
    },

    eraRefOptions() {
      const existing = this.eras.map((era) => ({ ref: era.id, title: era.title }));
      const proposed = this.summaryDraft
        ? this.summaryDraft.era_proposals.map((era) => ({
          ref: era.temp_id,
          title: `${era.title} · proposed`,
        }))
        : [];
      return [...existing, ...proposed];
    },

    transcriptLocked() {
      return this.session?.status === 'committed';
    },

    /* Turn index -> text, for the owner's turns only: the same basis
       backend/sanitise.py uses when it verifies an anchor. */
    ownerTurns() {
      const map = new Map();
      (this.session?.transcript || []).forEach((turn, index) => {
        if (turn.speaker !== 'user') return;
        map.set(Number.isInteger(turn.i) ? turn.i : index, turn.text || '');
      });
      return map;
    },

    /* Everything the owner should know before this draft is committed. */
    draftWarnings() {
      const draft = this.summaryDraft;
      if (!draft) return [];

      let broken = 0;
      const bare = [];
      const arcless = [];

      for (const moment of draft.moments) {
        const title = moment.title.trim() || 'an untitled moment';
        broken += this.anchorChecks(moment).filter((check) => !check.ok).length;
        if (!moment.anchors.length) bare.push(title);
        if (!moment.arc_refs.length) arcless.push(title);
      }

      const warnings = [];

      if (broken) {
        warnings.push(
          `${broken} source ${broken === 1 ? 'quote is' : 'quotes are'} no ` +
          'longer word-for-word in the transcript and will not be saved.',
        );
      }
      if (bare.length) {
        warnings.push(
          `No source quote for ${bare.join(', ')} — nothing ties ` +
          `${bare.length === 1 ? 'it' : 'them'} back to his words.`,
        );
      }
      if (arcless.length) {
        warnings.push(
          `No storyline arc for ${arcless.join(', ')} — ` +
          `${arcless.length === 1 ? 'it' : 'they'} will be hard to find again.`,
        );
      }

      return warnings;
    },

    showInstallCard() {
      if (this.installDismissed) return false;
      if (window.matchMedia('(display-mode: standalone)').matches) return false;
      return Boolean(this.installPrompt) || this.iosDevice;
    },

    timeGreeting() {
      const hour = new Date().getHours();
      const name = String(this.bootstrap.owner_name || '').trim().split(/\s+/)[0];
      const suffix = name ? `, ${name}` : '';

      if (hour < 12) return `Good morning${suffix}`;
      if (hour < 18) return `Good afternoon${suffix}`;
      return `Good evening${suffix}`;
    },

    currentEra() {
      if (!this.homeFocus || this.homeFocus.kind !== 'era') return null;
      return this.eras.find((era) => era.id === this.homeFocus.id) || null;
    },

    currentArc() {
      if (!this.homeFocus || this.homeFocus.kind !== 'arc') return null;
      return this.arcs.find((arc) => arc.id === this.homeFocus.id) || null;
    },

    sheetLockActive() {
      return Boolean(
        this.moment ||
        this.momentDraft ||
        this.eraDraft ||
        this.arcDraft ||
        this.homeFocus ||
        this.capture,
      );
    },
  },

  watch: {
    'search.q'() {
      clearTimeout(this.searchDebounceTimer);
      this.searchDebounceTimer = setTimeout(() => {
        this.searchMoments(true);
      }, 280);
    },

    sheetLockActive(open) {
      document.body.classList.toggle('sheet-open', open);
    },

    summaryDraft() {
      this.expandedDraftMoments = {};
    },
  },

  async mounted() {
    console.info(`Life Bio ${BUILD_ID}`);

    this.iosDevice = /iphone|ipad|ipod/i.test(navigator.userAgent);
    this.installDismissed =
      localStorage.getItem('life-bio-install-dismissed') === '1';

    window.addEventListener('beforeinstallprompt', (event) => {
      event.preventDefault();
      this.installPrompt = event;
    });

    window.addEventListener('appinstalled', () => {
      this.installPrompt = null;
      this.toast('Life Bio installed', 'success');
    });

    window.addEventListener('pagehide', this.handlePageHide);
    window.addEventListener('pageshow', this.handlePageShow);
    document.addEventListener('visibilitychange', this.handleVisibilityChange);
    window.addEventListener('keydown', this.handleGlobalKeydown);

    this.registerServiceWorker();

    await Promise.allSettled([
      this.loadBootstrap(),
      this.loadRecovery(),
      this.searchMoments(false),
    ]);
  },

  beforeUnmount() {
    clearInterval(this.timer);
    this.stopSummaryPolling();
    this.closeEngine();

    window.removeEventListener('pagehide', this.handlePageHide);
    window.removeEventListener('pageshow', this.handlePageShow);
    document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    window.removeEventListener('keydown', this.handleGlobalKeydown);
  },

  methods: {
    toast(message, type = 'info') {
      const id = ++this.toastSequence;
      this.toasts.push({ id, message, type });

      setTimeout(() => {
        const index = this.toasts.findIndex((item) => item.id === id);
        if (index !== -1) this.toasts.splice(index, 1);
      }, 5200);
    },

    async loadBootstrap() {
      this.refreshing = true;
      this.bootError = '';

      try {
        this.bootstrap = { ...this.bootstrap, ...(await api('/v1/bootstrap')) };
        this.ready = true;
      } catch (error) {
        const message = error.status === 401 || error.status === 403
          ? 'This archive is private. Open Life Bio from your personal link.'
          : error.message;
        this.bootError = message;
        if (this.ready) this.toast(message, 'error');
      } finally {
        this.refreshing = false;
      }
    },

    setView(view) {
      if (
        this.capture &&
        !['done', 'error'].includes(this.capture.phase) &&
        this.capture.mode !== view
      ) {
        this.toast('Finish the active session before changing screens.', 'info');
        return;
      }

      this.view = view;
      this.setupFocus = null;
      this.openEraMenuId = null;

      if (view === 'search' && !this.search.searched) {
        this.searchMoments(false);
      }
    },

    toggleArrayValue(array, value) {
      const index = array.indexOf(value);
      if (index === -1) array.push(value);
      else array.splice(index, 1);
    },

    stepClass(status) {
      if (status === 'covered') return 'complete';
      if (status === 'current') return 'current';
      return 'pending';
    },

    displayEraStatus(status) {
      if (status === 'baselined') return 'Sketched';
      if (status === 'skipped') return 'Set aside';
      return 'Unexplored';
    },

    arcStatus(arc) {
      return arcStatus(arc);
    },

    displayArcStatus(arc) {
      return arcStatus(arc) === 'covered' ? 'Explored' : 'Unexplored';
    },

    displaySessionStatus(status) {
      const labels = {
        saved: 'Transcript saved',
        extracted: 'Ready to review',
        committed: 'Archived',
        failed: 'Needs attention',
        discarded: 'Discarded',
      };
      return labels[status] || status;
    },

    sessionModeLabel(mode) {
      return mode === 'record' ? 'Voice Record' : 'Live Interview';
    },

    momentLabel(count) {
      return `${count || 0} ${count === 1 ? 'moment' : 'moments'}`;
    },

    isDraftMomentExpanded(index) {
      if (this.expandedDraftMoments[index] !== undefined) {
        return this.expandedDraftMoments[index];
      }
      return this.summaryDraft.moments.length <= 3;
    },

    toggleDraftMoment(index) {
      this.expandedDraftMoments[index] = !this.isDraftMomentExpanded(index);
    },

    eraRange(era) {
      return `${era.start_year || 'Undated'}–${era.end_year || 'Present'}`;
    },

    arcRange(arc) {
      if (!arc.start_year && !arc.end_year) return '';
      return `${arc.start_year || '?'}–${arc.end_year || 'Present'}`;
    },

    matrixCount(era, arc) {
      return this.matrixCounts[`${era.id}:${arc.id}`] || 0;
    },

    shortEraTitle(era) {
      return String(era.title || '').split(':')[0];
    },

    formatDate(value) {
      if (!value) return '';
      return new Date(value).toLocaleDateString('en-AU', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      });
    },

    formatDateTime(value) {
      if (!value) return '';
      return new Date(value).toLocaleString('en-AU', {
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      });
    },

    sessionTitle(session) {
      if (!session) return 'Life Bio session';
      if (String(session.topic_directive || '').trim()) {
        return session.topic_directive.trim();
      }

      const era = this.eras.find((item) => item.id === session.focus_era_id);
      const arc = this.arcs.find((item) => item.id === session.focus_arc_id);
      const label = [era?.title, arc?.title].filter(Boolean).join(' · ');
      if (label) return label;
      if (session.focus_moment_id) return 'Add detail to a moment';

      return session.mode === 'record' ? 'Free recording' : 'Open conversation';
    },

    handleGlobalKeydown(event) {
      if (event.key !== 'Escape') return;

      if (this.arcDraft) this.arcDraft = null;
      else if (this.eraDraft) this.eraDraft = null;
      else if (this.momentDraft) this.momentDraft = null;
      else if (this.moment) this.closeMoment();
      else if (this.homeFocus) this.homeFocus = null;
      else if (this.openEraMenuId) this.openEraMenuId = null;
    },

    /* ---------------------------------------------- home focus sheet */

    async refreshHomeMoments() {
      if (!this.homeFocus) return;

      const suffix = this.homeFocus.kind === 'era'
        ? `era_id=${encodeURIComponent(this.homeFocus.id)}`
        : `arc_id=${encodeURIComponent(this.homeFocus.id)}`;

      this.homeMoments = await api(`/v1/moments?${suffix}&limit=100`);
    },

    async openHomeFocus(kind, item) {
      this.homeFocus = { kind, id: item.id, title: item.title };
      this.homeMoments = [];
      this.homeMomentsLoading = true;

      try {
        await this.refreshHomeMoments();
      } catch (error) {
        this.toast(error.message, 'error');
      } finally {
        this.homeMomentsLoading = false;
      }
    },

    startHomeCapture(mode) {
      if (!this.homeFocus) return;

      const focus = this.homeFocus.kind === 'era'
        ? { era_id: this.homeFocus.id }
        : { arc_id: this.homeFocus.id };

      this.homeFocus = null;
      this.startFocusedCapture(mode, focus);
    },

    startFocusedCapture(mode, focus) {
      if (this.recovery) {
        this.toast('Save or discard the recovered session before starting another.', 'info');
        return;
      }

      this.openEraMenuId = null;
      this.view = mode;
      this.setupFocus = { ...focus };
    },

    /** Plan 4.2 Path A: tapping a suggestion card launches the session. */
    startSuggestion(card) {
      this.setView('live');
      if (!card || this.view !== 'live') return;

      this.startCapture('live', {
        topic_directive: '',
        era_id: card.era_id || null,
        arc_id: card.arc_id || null,
        moment_id: card.moment_id || null,
        open_ended: false,
        title: card.title,
      });
    },

    /*
     * Targets only, no hand-written directive: the backend derives the
     * topic from the same era and arc, so a cell, a card and an era row
     * aimed at the same place all give the same dossier.
     */
    startMatrixCell(era, arc) {
      this.startFocusedCapture('live', {
        era_id: era.id,
        arc_id: arc.id,
      });
    },

    /* --------------------------------------------------------- search */

    async searchMoments(showEmpty = true) {
      this.search.loading = true;

      const params = new URLSearchParams();
      if (this.search.q.trim()) params.set('q', this.search.q.trim());
      if (this.search.era_id) params.set('era_id', this.search.era_id);
      if (this.search.arc_id) params.set('arc_id', this.search.arc_id);
      if (this.search.turning_point_only) params.set('turning_point_only', 'true');
      params.set('limit', '100');

      try {
        this.search.results = await api(`/v1/moments?${params}`);
        this.search.searched = showEmpty;
      } catch (error) {
        if (this.ready) this.toast(error.message, 'error');
      } finally {
        this.search.loading = false;
      }
    },

    /* -------------------------------------------------------- moments */

    async openMoment(id) {
      try {
        this.moment = await api(`/v1/moments/${encodeURIComponent(id)}`);
        this.momentDraft = null;
      } catch (error) {
        this.toast(error.message, 'error');
      }
    },

    closeMoment() {
      this.moment = null;
      this.momentDraft = null;
    },

    openMomentEditor() {
      const draft = clone(this.moment);
      draft.era_ids = (draft.eras || []).map((era) => era.id);
      draft.arc_ids = (draft.arcs || []).map((arc) => arc.id);
      draft.people = draft.people || [];
      draft.places = draft.places || [];
      draft.tags = draft.tags || [];
      draft.date_text = draft.date_text || '';
      this.momentDraft = draft;
    },

    async refreshAfterMomentChange() {
      await this.loadBootstrap();
      await this.searchMoments(this.search.searched);
      if (this.homeFocus) {
        await this.refreshHomeMoments().catch(() => {});
      }
    },

    async saveMoment() {
      const draft = this.momentDraft;

      if (!draft.title.trim() || !draft.body.trim()) {
        this.toast('Title and body are required.', 'error');
        return;
      }

      if (!orderedYears(draft.year_start, draft.year_end)) {
        this.toast('Year from must not exceed year to.', 'error');
        return;
      }

      this.momentSaving = true;

      try {
        this.moment = await api(`/v1/moments/${encodeURIComponent(draft.id)}`, {
          method: 'PATCH',
          body: {
            title: draft.title.trim(),
            body: draft.body.trim(),
            is_turning_point: Boolean(draft.is_turning_point),
            date_text: draft.date_text.trim() || null,
            year_start: asInt(draft.year_start),
            year_end: asInt(draft.year_end),
            people: draft.people,
            places: draft.places,
            tags: draft.tags,
            era_ids: draft.era_ids,
            arc_ids: draft.arc_ids,
          },
        });

        this.momentDraft = null;
        await this.refreshAfterMomentChange();
        this.toast('Moment updated', 'success');
      } catch (error) {
        this.toast(error.message, 'error');
      } finally {
        this.momentSaving = false;
      }
    },

    async deleteMoment() {
      if (!this.moment) return;

      if (!window.confirm(
        'Delete this moment? Its source session and transcript will remain.',
      )) return;

      try {
        await api(`/v1/moments/${encodeURIComponent(this.moment.id)}`, {
          method: 'DELETE',
        });

        this.closeMoment();
        await this.refreshAfterMomentChange();
        this.toast('Moment deleted; source session retained', 'success');
      } catch (error) {
        this.toast(error.message, 'error');
      }
    },

    addDetail(mode) {
      const { id, title } = this.moment;
      this.closeMoment();
      this.homeFocus = null;
      this.startFocusedCapture(mode, { moment_id: id, moment_title: title });
    },

    async openSourceSession() {
      const id = this.moment.source_session_id;
      this.closeMoment();
      this.homeFocus = null;
      await this.openSummary(id);
    },

    /* ----------------------------------------------------------- eras */

    openEraEditor(era = null) {
      this.openEraMenuId = null;
      this.eraDraft = era
        ? {
          id: era.id,
          title: era.title,
          start_year: era.start_year ?? null,
          end_year: era.end_year ?? null,
          description: era.description || '',
          baseline_status: era.baseline_status || 'pending',
        }
        : {
          id: null,
          title: '',
          start_year: null,
          end_year: null,
          description: '',
          baseline_status: 'pending',
        };
    },

    async saveEra() {
      if (!this.eraDraft.title.trim()) {
        this.toast('Give the era a title.', 'error');
        return;
      }

      if (!orderedYears(this.eraDraft.start_year, this.eraDraft.end_year)) {
        this.toast('Start year must not exceed end year.', 'error');
        return;
      }

      const payload = {
        title: this.eraDraft.title.trim(),
        start_year: asInt(this.eraDraft.start_year),
        end_year: asInt(this.eraDraft.end_year),
        description: this.eraDraft.description || '',
        baseline_status: this.eraDraft.baseline_status,
      };

      try {
        if (this.eraDraft.id) {
          await api(`/v1/eras/${encodeURIComponent(this.eraDraft.id)}`, {
            method: 'PATCH',
            body: payload,
          });
        } else {
          await api('/v1/eras', { method: 'POST', body: payload });
        }

        this.eraDraft = null;
        await this.loadBootstrap();
        this.toast('Era saved', 'success');
      } catch (error) {
        this.toast(error.message, 'error');
      }
    },

    async deleteEra() {
      if (!this.eraDraft?.id) return;

      if (!window.confirm(
        'Delete this era? Moments are retained, but their link to this era is removed.',
      )) return;

      try {
        await api(`/v1/eras/${encodeURIComponent(this.eraDraft.id)}`, {
          method: 'DELETE',
        });

        this.eraDraft = null;
        this.homeFocus = null;
        await this.loadBootstrap();
        this.toast('Era deleted; moments retained', 'success');
      } catch (error) {
        this.toast(error.message, 'error');
      }
    },

    async setEraBaseline(era, status) {
      this.openEraMenuId = null;

      try {
        await api(`/v1/eras/${encodeURIComponent(era.id)}/baseline`, {
          method: 'POST',
          body: { status },
        });
        await this.loadBootstrap();
      } catch (error) {
        this.toast(error.message, 'error');
      }
    },

    /* ----------------------------------------------------------- arcs */

    openArcEditor(arc = null) {
      this.arcDraft = arc
        ? {
          id: arc.id,
          kind: arc.kind,
          title: arc.title,
          start_year: arc.start_year ?? null,
          end_year: arc.end_year ?? null,
          description: arc.description || '',
        }
        : {
          id: null,
          kind: 'storyline',
          title: '',
          start_year: null,
          end_year: null,
          description: '',
        };
    },

    async saveArc() {
      if (!this.arcDraft.title.trim()) {
        this.toast('Give the arc a title.', 'error');
        return;
      }

      if (!orderedYears(this.arcDraft.start_year, this.arcDraft.end_year)) {
        this.toast('Start year must not exceed end year.', 'error');
        return;
      }

      const payload = {
        title: this.arcDraft.title.trim(),
        start_year: asInt(this.arcDraft.start_year),
        end_year: asInt(this.arcDraft.end_year),
        description: this.arcDraft.description || '',
      };

      try {
        if (this.arcDraft.id) {
          await api(`/v1/arcs/${encodeURIComponent(this.arcDraft.id)}`, {
            method: 'PATCH',
            body: payload,
          });
        } else {
          await api('/v1/arcs', {
            method: 'POST',
            body: { ...payload, kind: 'storyline' },
          });
        }

        this.arcDraft = null;
        await this.loadBootstrap();
        this.toast('Arc saved', 'success');
      } catch (error) {
        this.toast(error.message, 'error');
      }
    },

    async deleteArc() {
      if (!this.arcDraft?.id || this.arcDraft.kind === 'core') return;

      if (!window.confirm(
        'Delete this storyline arc? Moments are retained, but their link to this arc is removed.',
      )) return;

      try {
        await api(`/v1/arcs/${encodeURIComponent(this.arcDraft.id)}`, {
          method: 'DELETE',
        });

        this.arcDraft = null;
        this.homeFocus = null;
        await this.loadBootstrap();
        this.toast('Arc deleted; moments retained', 'success');
      } catch (error) {
        this.toast(error.message, 'error');
      }
    },

    /* ========================================================= capture */

    newCapture(mode, focus) {
      return {
        mode,
        phase: 'preparing',
        title: focus.title || (mode === 'live' ? 'Open conversation' : 'Free recording'),
        status: 'Preparing your session…',
        statusKind: 'idle',
        remaining: this.maxSessionSeconds,
        transcript: [],
        nextSeq: 0,
        partial: '',
        partial_order: null,
        assistantPartial: '',
        topic_directive: focus.topic_directive || '',
        focus_era_id: focus.era_id || null,
        focus_arc_id: focus.arc_id || null,
        focus_moment_id: focus.moment_id || null,
        open_ended: Boolean(focus.open_ended),
        last_topic: null,
        recalled_moment_ids: [],
        started_at: new Date().toISOString(),
        finishing: false,
        data: null,
        rubi_speaking: false,
        audio_resume_required: false,
        wrap_up_sent: false,
      };
    },

    listeningStatus() {
      if (!this.capture) return '';
      return this.capture.mode === 'live'
        ? 'Listening. Take your time.'
        : 'Recording your words. No one will answer.';
    },

    async startCapture(mode, focus) {
      if (this.recovery) {
        this.toast('Save or discard the recovered session before starting another.', 'info');
        return;
      }

      if (this.capture && this.capture.phase !== 'done') {
        this.toast('Finish the current session first.', 'info');
        return;
      }

      this.closeEngine();
      this.capture = this.newCapture(mode, focus);

      const audio = new AudioCapture({
        targetRate: mode === 'live' ? 24000 : 16000,
        onFrame: (frame) => this.sendFrame(frame),
        onInterrupted: (kind) => this.handleAudioInterrupted(kind),
      });
      const current = { mode, audio, live: null, stt: null, ended: false };
      engine = current;

      const stillCurrent = () => engine === current && !current.ended && this.capture;

      try {
        // The AudioContext is created inside the tap (iOS needs the gesture).
        const audioReady = audio.prepareContext();
        acquireWakeLock(() => Boolean(this.capture));
        await audioReady;

        const body = {
          topic_directive: focus.topic_directive || '',
          era_id: focus.era_id || null,
          arc_id: focus.arc_id || null,
          moment_id: focus.moment_id || null,
        };
        if (mode === 'live') body.open_ended = Boolean(focus.open_ended);

        const prep = await api(
          mode === 'live' ? '/v1/sessions/prepare-live' : '/v1/sessions/prepare-record',
          { method: 'POST', body },
        );

        if (!stillCurrent()) throw new Error('The session was closed during setup.');

        const capture = this.capture;
        capture.data = { session_id: prep.session_id };
        capture.remaining = prep.max_session_seconds || this.maxSessionSeconds;
        capture.recalled_moment_ids = [...(prep.recalled_moment_ids || [])];
        capture.last_topic = capture.open_ended
          ? null
          : {
            topic: capture.topic_directive,
            era_id: capture.focus_era_id,
            arc_id: capture.focus_arc_id,
          };

        this.queueRecovery(() => recoveryStore.startSession(this.recoveryMeta(capture)));

        capture.phase = 'connecting';

        if (mode === 'live') {
          capture.status = 'Opening the voice connection…';
          current.live = this.createLive(prep, audio);
          await current.live.connect();
        } else {
          capture.status = 'Opening transcription…';
          current.stt = this.createRecorder(prep.stt);
          await current.stt.connect();
        }

        if (!stillCurrent()) throw new Error('The session was closed during setup.');

        capture.status = 'Starting the microphone…';
        await audio.startMicrophone();

        if (!stillCurrent()) throw new Error('The session was closed during setup.');

        capture.phase = 'active';
        capture.statusKind = 'listening';
        capture.status = this.listeningStatus();
        capture.audio_resume_required = false;

        this.startCountdown();

        if (mode === 'live') current.live.start({ greet: true });
        else audio.open();
      } catch (error) {
        const capture = this.capture;
        const abandoned = engine !== current;

        if (abandoned) return;

        this.toast(error.message, 'error');
        this.stopCountdown();
        this.closeEngine();

        if (!capture || !this.hasMeaningfulTranscript(capture)) {
          if (capture?.data) {
            this.queueRecovery(() => recoveryStore.clear(capture.data.session_id));
          }
          this.capture = null;
          return;
        }

        capture.phase = 'ended';
        capture.statusKind = 'error';
        capture.status = `${error.message}. Finish to save what was captured.`;
        capture.finishing = false;
      }
    },

    sendFrame(frame) {
      if (!engine || engine.ended) return;
      if (engine.live) engine.live.sendAudio(frame);
      else if (engine.stt) engine.stt.sendFrame(frame);
    },

    createLive(prep, audio) {
      return new GrokLive({
        prep,
        capture: audio,
        handlers: {
          onUserPartial: (text) => {
            if (this.capture) this.capture.partial = text;
          },
          onUserFinal: (text, { seq } = {}) => {
            if (!this.capture) return;
            this.capture.partial = '';
            this.appendTurn('user', text, { seq });
          },
          onAssistantCaption: (text) => {
            if (this.capture) this.capture.assistantPartial = text;
          },
          onAssistantFinal: (text, { stopped, seq } = {}) => {
            this.appendTurn('assistant', text, { stopped_early: stopped, seq });
          },
          onAssistantStopped: (seq) => this.markAssistantStopped(seq),
          onSpeaking: (speaking) => this.handleRubiSpeaking(speaking),
          onTurnBegin: () => this.reserveTurnSeq(),
          onToolCall: (args) => this.loadTopicContext(args),
          onDrop: (reason) => this.handleLiveDrop(reason),
          onError: (detail) => this.showLiveError(detail),
        },
      });
    },

    createRecorder(stt) {
      return new AaiRecorder({
        stt,
        onPartial: (text, order) => {
          if (!this.capture) return;
          this.capture.partial = text;
          this.capture.partial_order = text ? order : null;
        },
        onFinal: (text, { order }) => {
          if (!this.capture) return;
          this.capture.partial = '';
          this.capture.partial_order = null;

          // A formatted copy, or the final of a partial already saved when
          // the page was hidden, replaces the turn with the same order.
          const turn = this.capture.transcript.find((item) => item.order === order);
          if (turn) {
            turn.text = text;
            this.persistTurn(turn);
            return;
          }

          this.appendTurn('user', text, { order });
        },
        onTerminated: () => {
          if (this.capture && !this.capture.finishing) {
            this.markCaptureEnded('Transcription ended. Finish to save the transcript.');
          }
        },
        onError: (detail) => {
          if (this.capture && !this.capture.finishing) {
            this.markCaptureEnded(`${detail}. Finish to save what was captured.`, true);
          }
        },
      });
    },

    handleRubiSpeaking(speaking) {
      const capture = this.capture;
      if (!capture || capture.finishing || capture.phase !== 'active') return;

      capture.rubi_speaking = speaking;
      if (capture.audio_resume_required) return;

      capture.statusKind = speaking ? 'speaking' : 'listening';
      capture.status = speaking ? 'Rubi is speaking…' : this.listeningStatus();
    },

    /*
     * A turn's place in the transcript is reserved when it STARTS, so a
     * user transcript that lands after Rubi's reply is still stored in
     * speaking order (ADR-08).
     */
    reserveTurnSeq() {
      return this.capture ? this.capture.nextSeq++ : null;
    },

    /* A voice-service error the socket survived: say so on screen. */
    showLiveError(detail) {
      const capture = this.capture;
      if (!capture || capture.finishing || capture.phase !== 'active') return;

      clearTimeout(this.liveErrorTimer);
      const message = `${detail} Keep talking — your words are still being saved.`;
      capture.statusKind = 'error';
      capture.status = message;

      this.liveErrorTimer = setTimeout(() => {
        const live = this.capture;
        if (!live || live.status !== message || live.phase !== 'active') return;
        live.statusKind = live.rubi_speaking ? 'speaking' : 'listening';
        live.status = live.rubi_speaking
          ? 'Rubi is speaking…'
          : this.listeningStatus();
      }, 6000);
    },

    matchByTitle(list, title) {
      // Match a title Rubi copied out of LIFE SPINE: exact first, then a
      // forgiving prefix/substring pass (mirrors the backend resolver).
      const wanted = String(title || '').trim().toLowerCase();
      if (!wanted || !Array.isArray(list)) return null;
      const norm = (row) => String(row.title || '').trim().toLowerCase();
      return (
        list.find((row) => norm(row) === wanted) ||
        list.find((row) => norm(row) && (norm(row).startsWith(wanted) || norm(row).includes(wanted))) ||
        null
      );
    },

    async loadTopicContext(args = {}) {
      const capture = this.capture;
      if (!capture) return '';

      const topic = String(
        args.topic || capture.topic_directive || this.sessionTitle(capture),
      ).trim();
      // Rubi can only name an era/arc by its LIFE SPINE title (the tool
      // schema exposes era_title/arc_title, never UUIDs), so resolve those
      // against the taxonomy already loaded here into the ids the archive
      // search boosts on. Fall back to any id/target the launch carried.
      const eraMatch = this.matchByTitle(this.eras, args.era_title);
      const arcMatch = this.matchByTitle(this.arcs, args.arc_title);
      const eraId = isUuid(args.era_id) ? args.era_id
        : (eraMatch ? eraMatch.id : (capture.last_topic?.era_id || null));
      const arcId = isUuid(args.arc_id) ? args.arc_id
        : (arcMatch ? arcMatch.id : (capture.last_topic?.arc_id || null));

      capture.statusKind = 'thinking';
      capture.status = 'Rubi is checking your archive…';

      let result;
      try {
        result = await api('/v1/archive/dossier', {
          method: 'POST',
          body: { topic, era_id: eraId, arc_id: arcId },
        });
      } finally {
        if (this.capture === capture && capture.statusKind === 'thinking' &&
            capture.phase === 'active') {
          capture.statusKind = 'speaking';
          capture.status = 'Rubi is speaking…';
        }
      }

      if (this.capture === capture) {
        capture.last_topic = { topic, era_id: eraId, arc_id: arcId };
        const ids = new Set(capture.recalled_moment_ids);
        for (const id of result.recalled_moment_ids || []) ids.add(id);
        capture.recalled_moment_ids = [...ids];

        if (capture.data) {
          this.queueRecovery(() => recoveryStore.updateMeta(capture.data.session_id, {
            recalled_moment_ids: capture.recalled_moment_ids,
          }));
        }
      }

      return result.dossier_text || '';
    },

    handleLiveDrop(reason) {
      const capture = this.capture;
      if (!capture || capture.finishing) return;

      this.stopCountdown();
      this.commitInFlight();
      engine?.audio?.hold();
      if (engine) engine.live = null;

      capture.phase = 'dropped';
      capture.rubi_speaking = false;
      capture.statusKind = 'error';
      capture.status = `${reason} Your words are safe on this device.`;
      this.persistMeta();
    },

    async reconnectLive() {
      const capture = this.capture;
      const current = engine;
      if (!capture?.data || !current?.audio || capture.phase !== 'dropped') return;

      capture.phase = 'reconnecting';
      capture.statusKind = 'thinking';
      capture.status = 'Reconnecting to Rubi…';

      try {
        // Resume inside the tap so iOS lets audio play again.
        const resumed = current.audio.resume();

        const topic = capture.last_topic;
        const prep = await api('/v1/sessions/reconnect-live', {
          method: 'POST',
          body: {
            session_id: capture.data.session_id,
            topic_directive: topic?.topic || capture.topic_directive || '',
            era_id: topic ? topic.era_id : capture.focus_era_id,
            arc_id: topic ? topic.arc_id : capture.focus_arc_id,
            recalled_moment_ids: capture.recalled_moment_ids.filter(isUuid),
            recent_turns: mergeUserRuns(capture.transcript).slice(-RECONNECT_TURNS).map((turn) => ({
              speaker: turn.speaker,
              text: turn.text,
              stopped_early: Boolean(turn.stopped_early),
            })),
          },
        });

        await resumed;
        if (engine !== current || this.capture !== capture) return;

        if (prep.recalled_moment_ids?.length) {
          const ids = new Set([...capture.recalled_moment_ids, ...prep.recalled_moment_ids]);
          capture.recalled_moment_ids = [...ids];
        }

        const live = this.createLive(prep, current.audio);
        current.live = live;
        await live.connect();

        if (engine !== current || this.capture !== capture || capture.finishing) {
          live.close();
          return;
        }

        capture.phase = 'active';
        capture.statusKind = 'listening';
        capture.status = this.listeningStatus();
        capture.audio_resume_required = false;
        live.start({ greet: false });
        if (capture.wrap_up_sent) live.note(WRAP_UP_NOTE);
        acquireWakeLock(() => Boolean(this.capture));
        this.startCountdown();
      } catch (error) {
        if (this.capture !== capture) return;
        if (engine) engine.live = null;
        capture.phase = 'dropped';
        capture.statusKind = 'error';
        capture.status = `${error.message}. Your words are safe on this device.`;
        this.toast(error.message, 'error');
      }
    },

    handleAudioInterrupted(kind) {
      const capture = this.capture;
      if (!capture || capture.finishing || capture.phase !== 'active') return;

      // No session time is spent while the owner cannot be heard.
      this.stopCountdown();
      engine?.audio?.hold();
      capture.audio_resume_required = true;
      capture.statusKind = 'idle';
      capture.status = kind === 'microphone'
        ? 'The microphone was interrupted. Tap Resume audio to continue.'
        : 'Audio is paused. Tap Resume audio to continue.';
    },

    async resumeAudio() {
      const capture = this.capture;
      const current = engine;
      if (!capture || !current?.audio) return;

      try {
        if (capture.mode === 'record' && !current.stt?.open) {
          throw new Error('The transcription connection has closed. Finish to save the transcript');
        }

        await current.audio.resume();
        capture.audio_resume_required = false;

        if (capture.mode === 'live') {
          current.audio.open();
          const speaking = Boolean(current.live?.speaking);
          capture.statusKind = speaking ? 'speaking' : 'listening';
          capture.status = speaking ? 'Rubi is speaking…' : this.listeningStatus();
        } else {
          current.audio.open();
          capture.statusKind = 'listening';
          capture.status = this.listeningStatus();
        }

        if (capture.phase === 'active' && !capture.finishing) this.startCountdown();
      } catch (error) {
        capture.statusKind = 'error';
        capture.status = error.message;
        this.toast(error.message, 'error');
      }
    },

    markCaptureEnded(message, isError = false) {
      const capture = this.capture;
      if (!capture) return;

      this.stopCountdown();
      this.commitInFlight();
      engine?.audio?.hold();

      capture.phase = 'ended';
      capture.rubi_speaking = false;
      capture.statusKind = isError ? 'error' : 'idle';
      capture.status = message;
      this.persistMeta();
    },

    startCountdown() {
      clearInterval(this.timer);
      let ticks = 0;

      this.timer = setInterval(() => {
        const capture = this.capture;
        if (!capture || capture.phase !== 'active') return;

        if (capture.remaining > 0) capture.remaining -= 1;

        ticks += 1;
        if (ticks % 15 === 0) this.persistMeta();

        // 30 seconds out: a chime and a toast for the owner, and ask Rubi to
        // help him reach a natural stopping point at her next turn instead
        // of being cut off.
        if (capture.mode === 'live' && capture.remaining <= WRAP_UP_SECONDS &&
            capture.remaining > 0 && !capture.wrap_up_sent) {
          capture.wrap_up_sent = true;
          this.toast('About 30 seconds left. Rubi will help you wrap up.', 'info');
          engine?.live?.note(WRAP_UP_NOTE);
          playChime(engine?.audio?.context);
        }

        if (capture.remaining <= 0 && !capture.finishing) {
          capture.status = 'Time limit reached. Saving…';
          this.finishCapture();
        }
      }, 1000);
    },

    stopCountdown() {
      clearInterval(this.timer);
      this.timer = null;
    },

    /* --------------------------------------------------- lifecycle */

    handlePageHide() {
      const capture = this.capture;
      this.persistMeta();
      if (!capture || capture.finishing || !engine) return;
      if (!['active', 'connecting'].includes(capture.phase)) return;

      if (engine.stt) engine.stt.endpointNow();

      // Keep the in-flight words; the sockets will not survive the page.
      this.commitInFlight();
      engine.live?.close();
      engine.live = null;
      engine.audio?.hold();
      this.stopCountdown();

      if (capture.mode === 'live') {
        capture.phase = 'dropped';
        capture.statusKind = 'error';
        capture.status =
          'The app was backgrounded and the voice connection closed. Reconnect to continue, or finish to save.';
      } else {
        capture.phase = 'ended';
        capture.statusKind = 'idle';
        capture.status =
          'The app was backgrounded and the audio connection closed. Finish to save the transcript.';
      }
    },

    handlePageShow() {
      this.handleVisibilityChange();
    },

    handleVisibilityChange() {
      if (document.hidden) {
        this.persistMeta();
        releaseWakeLock();
        return;
      }

      const capture = this.capture;
      if (!capture || capture.finishing || !engine) return;

      acquireWakeLock(() => Boolean(this.capture));

      if (capture.phase !== 'active') return;

      if (capture.mode === 'record' && !engine.stt?.open) {
        this.markCaptureEnded(
          'The transcription connection is no longer active. Finish to save the transcript.',
        );
        return;
      }

      if (engine.audio && (!engine.audio.running || !engine.audio.tracksLive)) {
        this.handleAudioInterrupted('audio');
      }
    },

    /* ---------------------------------------------- transcript/recovery */

    appendTurn(speaker, text, extra = {}) {
      const capture = this.capture;
      const clean = String(text || '').trim();
      if (!capture || !clean) return null;

      const reserved = Number.isFinite(extra.seq) ? extra.seq : null;

      // A later final for the same reserved slot replaces the row.
      if (reserved !== null) {
        const existing = capture.transcript.find((item) => item.seq === reserved);
        if (existing) {
          existing.text = clean;
          existing.stopped_early = existing.stopped_early || Boolean(extra.stopped_early);
          this.persistTurn(existing);
          return existing;
        }
      }

      const turn = {
        seq: reserved === null ? capture.nextSeq++ : reserved,
        at: new Date().toISOString(),
        speaker,
        text: clean,
        stopped_early: Boolean(extra.stopped_early),
      };
      if (extra.order !== undefined) turn.order = extra.order;

      // Insert by reserved slot, not arrival: a user transcript can land
      // after the reply it prompted. Nothing moves in the common case.
      const after = capture.transcript.findIndex((item) => item.seq > turn.seq);
      if (after === -1) capture.transcript.push(turn);
      else capture.transcript.splice(after, 0, turn);

      this.persistTurn(turn);
      return turn;
    },

    persistTurn(turn) {
      const sessionId = this.capture?.data?.session_id;
      if (!sessionId) return;
      this.queueRecovery(() => recoveryStore.appendTurn(sessionId, turn));
    },

    markAssistantStopped(seq) {
      const capture = this.capture;
      if (!capture) return;

      const turn = capture.transcript.find(
        (item) => item.seq === seq && item.speaker === 'assistant',
      );
      if (!turn || turn.stopped_early) return;

      turn.stopped_early = true;
      const sessionId = capture.data?.session_id;
      if (sessionId) {
        this.queueRecovery(() => recoveryStore.markStopped(sessionId, turn.seq));
      }
    },

    /** The words on screen but not yet final are kept as the last turns. */
    commitInFlight() {
      const capture = this.capture;
      if (!capture) return;

      const live = engine?.live || null;

      if (capture.assistantPartial.trim()) {
        this.appendTurn('assistant', capture.assistantPartial, {
          stopped_early: true,
          seq: live?.active?.seq,
        });
      }
      capture.assistantPartial = '';

      if (capture.partial.trim()) {
        const order = capture.partial_order;
        const extra = order === null ? {} : { order };
        const openSeq = live ? live.openUserSeq() : null;
        if (openSeq !== null) extra.seq = openSeq;
        this.appendTurn('user', capture.partial, extra);
      }
      capture.partial = '';
      capture.partial_order = null;
    },

    hasMeaningfulTranscript(capture) {
      if (!capture) return false;
      if (String(capture.partial || '').trim()) return true;
      return (capture.transcript || []).some(
        (turn) => turn.speaker === 'user' && String(turn.text || '').trim(),
      );
    },

    recoveryMeta(capture) {
      return {
        session_id: capture.data.session_id,
        mode: capture.mode,
        title: capture.title,
        topic_directive: capture.topic_directive,
        focus_era_id: capture.focus_era_id,
        focus_arc_id: capture.focus_arc_id,
        focus_moment_id: capture.focus_moment_id,
        started_at: capture.started_at,
        remaining: capture.remaining,
        recalled_moment_ids: capture.recalled_moment_ids,
      };
    },

    persistMeta() {
      const capture = this.capture;
      if (!capture?.data || capture.phase === 'done') return;

      this.queueRecovery(() => recoveryStore.updateMeta(capture.data.session_id, {
        remaining: capture.remaining,
        recalled_moment_ids: capture.recalled_moment_ids,
      }));
    },

    /*
     * IndexedDB writes run in order and never interrupt the session. The
     * first failure is reported once, so the owner knows the local copy
     * is not there to fall back on.
     */
    queueRecovery(work) {
      recoveryQueue = recoveryQueue
        .catch(() => {})
        .then(work)
        .catch((error) => {
          console.warn('Local recovery write failed:', error);
          this.recoveryFailed = true;
          if (recoveryWarned) return;
          recoveryWarned = true;
          this.toast(
            'Local recovery is unavailable on this device — finish to save.',
            'error',
          );
        });
      return recoveryQueue;
    },

    async loadRecovery() {
      try {
        const recovered = await recoveryStore.load();
        if (!recovered) {
          this.recovery = null;
          return;
        }

        const hasWords = recovered.turns.some(
          (turn) => turn.speaker === 'user' && turn.text.trim(),
        );

        if (hasWords) {
          this.recovery = recovered;
          return;
        }

        await recoveryStore.clear(recovered.meta.session_id);
        this.recovery = null;
      } catch {
        this.recovery = null;
      }
    },

    async saveRecoveredSession() {
      if (!this.recovery || this.recoverySaving) return;

      const { meta, turns } = this.recovery;
      this.recoverySaving = true;

      const transcript = turns.map((turn) => ({
        speaker: turn.speaker,
        text: turn.text,
        stopped_early: Boolean(turn.stopped_early),
      }));

      const lastSpoken = turns
        .map((turn) => turn.at)
        .filter(Boolean)
        .sort()
        .pop() || null;

      try {
        const saved = await this.saveRawSession({
          session_id: meta.session_id,
          mode: meta.mode,
          topic_directive: meta.topic_directive || '',
          focus_era_id: meta.focus_era_id || null,
          focus_arc_id: meta.focus_arc_id || null,
          focus_moment_id: meta.focus_moment_id || null,
          started_at: meta.started_at,
          ended_at: lastSpoken,
          transcript,
          recalled_moment_ids: meta.recalled_moment_ids || [],
        });

        await this.handleSessionSaved(saved, { sessionId: meta.session_id });
      } catch (error) {
        this.toast(
          `${error.message}. The local recovery copy has been retained; you can retry.`,
          'error',
        );
      } finally {
        this.recoverySaving = false;
      }
    },

    async discardRecoveredSession() {
      if (!this.recovery) return;
      if (!window.confirm('Discard the locally recovered transcript?')) return;

      try {
        await recoveryStore.clear(this.recovery.meta.session_id);
        this.recovery = null;
      } catch (error) {
        this.toast(error.message, 'error');
      }
    },

    resetFailedCapture() {
      this.stopCountdown();
      this.closeEngine();
      this.capture = null;
      this.setupFocus = null;
    },

    /* ------------------------------------------------------- finish */

    async finishCapture() {
      const capture = this.capture;
      if (!capture || capture.finishing) return;

      if (!capture.data) {
        this.resetFailedCapture();
        return;
      }

      capture.finishing = true;
      capture.status = 'Closing the session and saving the transcript…';
      capture.statusKind = 'idle';
      this.stopCountdown();

      const current = engine;

      try {
        if (current?.stt) {
          current.audio.hold(false);
          current.audio.flushResidual();
          current.audio.hold();

          const confirmed = await current.stt.finish();
          if (!confirmed) {
            this.toast(
              'Final transcription delivery could not be confirmed; saving every recovered turn.',
              'info',
            );
          }
        }

        if (current?.live) {
          await current.live.drain();
          current.live.close();
        }

        this.commitInFlight();
        this.closeEngine();

        if (!this.hasMeaningfulTranscript(capture)) {
          await this.queueRecovery(() => recoveryStore.clear(capture.data.session_id));
          this.capture = null;
          this.toast('Nothing was said, so there was nothing to save.', 'info');
          return;
        }

        await recoveryQueue;

        const saved = await this.saveRawSession({
          session_id: capture.data.session_id,
          mode: capture.mode,
          topic_directive: capture.topic_directive,
          focus_era_id: capture.focus_era_id,
          focus_arc_id: capture.focus_arc_id,
          focus_moment_id: capture.focus_moment_id,
          started_at: capture.started_at,
          transcript: capture.transcript,
          recalled_moment_ids: capture.recalled_moment_ids,
        });

        await this.handleSessionSaved(saved, { sessionId: capture.data.session_id });
      } catch (error) {
        capture.finishing = false;
        capture.phase = 'error';
        capture.statusKind = 'error';
        capture.status = error.message;
        this.persistMeta();

        this.toast(`${error.message}. The local recovery copy has been retained.`, 'error');
      }
    },

    closeEngine() {
      const current = engine;
      engine = null;
      if (!current) return;

      current.ended = true;
      try { current.live?.close(); } catch {}
      try { current.stt?.close(); } catch {}
      try { current.audio?.close(); } catch {}
      releaseWakeLock();
    },

    saveRawSession(source) {
      return api('/v1/sessions/finish', {
        method: 'POST',
        body: {
          session_id: source.session_id,
          mode: source.mode,
          topic_directive: source.topic_directive || '',
          focus_era_id: source.focus_era_id || null,
          focus_arc_id: source.focus_arc_id || null,
          focus_moment_id: source.focus_moment_id || null,
          started_at: source.started_at,
          // A session recovered days later still ended when he stopped
          // talking, not when the copy was saved.
          ended_at: source.ended_at || new Date().toISOString(),
          transcript: (source.mode === 'live'
            ? mergeUserRuns(source.transcript)
            : source.transcript
          ).map((turn) => ({
            speaker: turn.speaker,
            text: turn.text,
            stopped_early: Boolean(turn.stopped_early),
          })),
          recalled_moment_ids: (source.recalled_moment_ids || []).filter(isUuid),
        },
      });
    },

    async handleSessionSaved(saved, { sessionId }) {
      this.capture = null;

      try {
        await this.queueRecovery(() => recoveryStore.clear(sessionId));
        this.recovery = null;
      } catch {
        await this.loadRecovery();
      }

      await this.loadBootstrap();
      await this.openSummary(saved.id || sessionId, saved.status === 'saved');
    },

    /* ======================================================= proofing */

    stopSummaryPolling() {
      clearTimeout(this.summaryPoll);
      this.summaryPoll = null;
    },

    async openSummary(id, autoProcess = false) {
      this.stopSummaryPolling();
      this.summaryError = '';
      this.summaryProcessing = false;
      this.summaryBusy = false;
      this.summaryDraft = null;
      this.summaryTab = 'extraction';
      this.droppedAnchors = [];

      try {
        this.session = await api(`/v1/sessions/${encodeURIComponent(id)}`);
        this.view = 'summary';

        if (this.session.extraction) {
          this.summaryDraft = this.normaliseExtraction(this.session.extraction);
        }

        if (this.session.status === 'failed') {
          this.summaryError = this.session.process_error ||
            'Extraction failed. The raw transcript is still available.';
        }

        if (autoProcess && this.session.status === 'saved') {
          await this.processSummary();
        }
      } catch (error) {
        this.toast(error.message, 'error');
      }
    },

    normaliseExtraction(extraction) {
      const draft = { ...EMPTY_EXTRACTION(), ...clone(extraction) };

      draft.era_proposals = (draft.era_proposals || []).map((era) => ({
        temp_id: era.temp_id,
        title: era.title || '',
        start_year: era.start_year ?? null,
        end_year: era.end_year ?? null,
        description: era.description || '',
      }));

      draft.moments = (draft.moments || []).map((moment) => ({
        title: moment.title || '',
        body: moment.body || '',
        is_turning_point: Boolean(moment.is_turning_point),
        date_text: moment.date_text || '',
        year_start: moment.year_start ?? null,
        year_end: moment.year_end ?? null,
        era_refs: [...(moment.era_refs || [])],
        arc_refs: [...(moment.arc_refs || [])],
        people: [...(moment.people || [])],
        places: [...(moment.places || [])],
        tags: [...(moment.tags || [])],
        anchors: (moment.anchors || []).map((anchor) => ({
          session_id: anchor.session_id || null,
          turn: anchor.turn,
          quote: anchor.quote || '',
        })),
      }));

      draft.baseline_era_refs = [...(draft.baseline_era_refs || [])];
      draft.summary = draft.summary || '';

      return {
        summary: draft.summary,
        era_proposals: draft.era_proposals,
        moments: draft.moments,
        baseline_era_refs: draft.baseline_era_refs,
      };
    },

    async processSummary() {
      if (!this.session || this.summaryProcessing) return;

      this.summaryProcessing = true;
      this.summaryError = '';
      this.stopSummaryPolling();

      try {
        await api(`/v1/sessions/${encodeURIComponent(this.session.id)}/process`, {
          method: 'POST',
        });
        this.pollSummary(Date.now());
      } catch (error) {
        this.summaryProcessing = false;
        this.summaryError = error.message;
      }
    },

    async pollSummary(startedAt) {
      if (!this.session || !this.summaryProcessing) return;

      if (Date.now() - startedAt >= SUMMARY_POLL_LIMIT) {
        this.summaryProcessing = false;
        this.summaryError =
          'Extraction is taking longer than expected. The raw transcript is safe; retry extraction or reopen the session later.';
        return;
      }

      try {
        const sessionId = this.session.id;
        const updated = await api(`/v1/sessions/${encodeURIComponent(sessionId)}`);

        if (!this.session || this.session.id !== sessionId) return;

        // A status still "saved" right after /process is the reset row,
        // not a result: keep polling.
        this.session = updated;

        if (updated.status === 'extracted') {
          this.summaryProcessing = false;
          this.summaryDraft = this.normaliseExtraction(updated.extraction);
          await this.loadBootstrap();
          this.toast('Extraction ready to review', 'success');
          return;
        }

        if (updated.status === 'failed') {
          this.summaryProcessing = false;
          this.summaryError = updated.process_error ||
            'Extraction failed. The raw transcript is still available.';
          await this.loadBootstrap();
          return;
        }

        if (['committed', 'discarded'].includes(updated.status)) {
          this.summaryProcessing = false;
          if (updated.extraction) {
            this.summaryDraft = this.normaliseExtraction(updated.extraction);
          }
          await this.loadBootstrap();
          return;
        }

        this.summaryPoll = setTimeout(() => this.pollSummary(startedAt), 1600);
      } catch (error) {
        this.summaryProcessing = false;
        this.summaryError =
          `${error.message}. Polling stopped; retry extraction or reopen the session.`;
      }
    },

    addDraftEra() {
      const id = `era_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

      this.summaryDraft.era_proposals.push({
        temp_id: id,
        title: 'New era',
        start_year: null,
        end_year: null,
        description: '',
      });
    },

    removeDraftEra(index) {
      const [removed] = this.summaryDraft.era_proposals.splice(index, 1);
      if (!removed) return;

      for (const moment of this.summaryDraft.moments) {
        moment.era_refs = moment.era_refs.filter((ref) => ref !== removed.temp_id);
      }

      this.summaryDraft.baseline_era_refs =
        this.summaryDraft.baseline_era_refs.filter((ref) => ref !== removed.temp_id);
    },

    addDraftMoment() {
      const eraId = this.session.focus_era_id;
      const arcId = this.session.focus_arc_id;

      this.summaryDraft.moments.push({
        title: 'New moment',
        body: '',
        is_turning_point: false,
        date_text: '',
        year_start: null,
        year_end: null,
        era_refs: eraId && this.eras.some((era) => era.id === eraId) ? [eraId] : [],
        arc_refs: arcId && this.arcs.some((arc) => arc.id === arcId) ? [arcId] : [],
        people: [],
        places: [],
        tags: [],
        anchors: [],
      });

      this.expandedDraftMoments[this.summaryDraft.moments.length - 1] = true;
    },

    removeDraftMoment(index) {
      this.summaryDraft.moments.splice(index, 1);
      this.expandedDraftMoments = {};
    },

    /* One {anchor, ok, label} per anchor, checked against the transcript. */
    anchorChecks(moment) {
      return (moment.anchors || []).map((anchor) => {
        const source = this.ownerTurns.get(anchor.turn);

        if (source === undefined) {
          return {
            anchor,
            ok: false,
            label: `No turn ${anchor.turn} from you in this transcript`,
          };
        }

        if (!quoteMatches(anchor.quote, source)) {
          return {
            anchor,
            ok: false,
            label: `Not word-for-word in turn ${anchor.turn}`,
          };
        }

        return { anchor, ok: true, label: `Verified · Turn ${anchor.turn}` };
      });
    },

    brokenAnchorCount(moment) {
      return this.anchorChecks(moment).filter((check) => !check.ok).length;
    },

    removeDraftAnchor(moment, index) {
      moment.anchors.splice(index, 1);
    },

    validateSummaryDraft() {
      const draft = this.summaryDraft;
      const proposalIds = draft.era_proposals.map((era) => era.temp_id.trim());

      if (draft.era_proposals.some((era) => (
        !era.temp_id.trim() ||
        !era.title.trim() ||
        !orderedYears(era.start_year, era.end_year)
      ))) {
        return 'Every proposed era needs a title and ordered years.';
      }

      if (new Set(proposalIds).size !== proposalIds.length) {
        return 'Every proposed era needs a unique temporary ID.';
      }

      for (const moment of draft.moments) {
        if (!moment.title.trim() || !moment.body.trim()) {
          return 'Every moment needs a title and body.';
        }

        if (!orderedYears(moment.year_start, moment.year_end)) {
          return `Moment “${moment.title}” has reversed year values.`;
        }

        if (moment.anchors.some((anchor) => !String(anchor.quote || '').trim())) {
          return `Moment “${moment.title}” contains an empty source quote.`;
        }
      }

      return '';
    },

    commitPayload() {
      const draft = clone(this.summaryDraft);

      return {
        summary: draft.summary || '',
        era_proposals: draft.era_proposals.map((era) => ({
          temp_id: era.temp_id.trim(),
          title: era.title.trim(),
          start_year: asInt(era.start_year),
          end_year: asInt(era.end_year),
          description: era.description || null,
        })),
        moments: draft.moments.map((moment) => ({
          title: moment.title.trim(),
          body: moment.body.trim(),
          is_turning_point: Boolean(moment.is_turning_point),
          date_text: String(moment.date_text || '').trim() || null,
          year_start: asInt(moment.year_start),
          year_end: asInt(moment.year_end),
          era_refs: moment.era_refs,
          arc_refs: moment.arc_refs,
          people: moment.people,
          places: moment.places,
          tags: moment.tags,
          anchors: moment.anchors.map((anchor) => {
            const item = { turn: anchor.turn, quote: anchor.quote };
            if (anchor.session_id) item.session_id = anchor.session_id;
            return item;
          }),
        })),
        baseline_era_refs: draft.baseline_era_refs,
      };
    },

    async commitSummary() {
      if (!this.summaryDraft) return;

      const validationError = this.validateSummaryDraft();
      if (validationError) {
        this.toast(validationError, 'error');
        return;
      }

      // Provenance gaps are never saved silently: the owner is told what
      // will be lost and chooses (invariant 5, plan 5.4.2).
      const warnings = this.draftWarnings;
      if (warnings.length && !window.confirm(
        `${warnings.join('\n\n')}\n\nSave to the archive anyway?`,
      )) return;

      this.summaryBusy = true;
      this.droppedAnchors = [];

      try {
        let result = null;
        let commitError = null;

        try {
          result = await api(`/v1/sessions/${encodeURIComponent(this.session.id)}/commit`, {
            method: 'POST',
            body: this.commitPayload(),
          });
        } catch (error) {
          commitError = error;
        }

        if (commitError) {
          let latest;

          try {
            latest = await api(`/v1/sessions/${encodeURIComponent(this.session.id)}`);
          } catch {
            throw new Error(
              `${commitError.message} The browser could not confirm whether ` +
              'the commit completed. Reopen the session before retrying.',
            );
          }

          this.session = latest;
          if (latest.status !== 'committed') throw commitError;
        }

        try {
          this.session = await api(`/v1/sessions/${encodeURIComponent(this.session.id)}`);
        } catch {
          this.session.status = 'committed';
          this.toast(
            'Commit succeeded, but the refreshed session could not be loaded. Reopen it from Recent sessions.',
            'info',
          );
        }

        if (this.session.extraction) {
          this.summaryDraft = this.normaliseExtraction(this.session.extraction);
        }

        if (result?.bootstrap) {
          this.bootstrap = { ...this.bootstrap, ...result.bootstrap };
        } else {
          await this.loadBootstrap();
        }

        this.droppedAnchors = result?.dropped_anchors?.dropped || [];

        if (this.droppedAnchors.length) {
          this.toast(
            `Saved, but ${this.droppedAnchors.length} source ` +
            `${this.droppedAnchors.length === 1 ? 'quote' : 'quotes'} ` +
            'could not be verified and were not stored.',
            'info',
          );
        } else {
          this.toast('Saved to Life Bio', 'success');
        }
      } catch (error) {
        this.toast(error.message, 'error');
      } finally {
        this.summaryBusy = false;
      }
    },

    async discardSummary() {
      if (!window.confirm(
        'Discard this extraction? The raw transcript will remain available.',
      )) return;

      try {
        await api(`/v1/sessions/${encodeURIComponent(this.session.id)}/discard`, {
          method: 'POST',
        });

        this.session = await api(`/v1/sessions/${encodeURIComponent(this.session.id)}`);
        this.summaryDraft = null;

        await this.loadBootstrap();
        this.toast('Extraction discarded; transcript retained', 'success');
      } catch (error) {
        this.toast(error.message, 'error');
      }
    },

    async saveTranscript() {
      if (!this.session || this.transcriptLocked) return;

      this.summaryBusy = true;

      try {
        this.session = await api(`/v1/sessions/${encodeURIComponent(this.session.id)}`, {
          method: 'PATCH',
          body: {
            transcript: this.session.transcript.map((turn) => ({
              speaker: turn.speaker,
              text: turn.text,
              stopped_early: Boolean(turn.stopped_early),
            })),
          },
        });

        this.toast('Transcript corrections saved', 'success');
      } catch (error) {
        this.toast(error.message, 'error');
      } finally {
        this.summaryBusy = false;
      }
    },

    async closeSummary() {
      this.stopSummaryPolling();
      this.summaryProcessing = false;
      this.session = null;
      this.summaryDraft = null;
      this.view = 'home';
      await this.loadBootstrap();
    },

    /* ================================================== PWA (v1) */

    async registerServiceWorker() {
      if (!('serviceWorker' in navigator)) return;

      try {
        const registration = await navigator.serviceWorker.register('./sw.js');
        this.swRegistration = registration;

        const markWaiting = (worker) => {
          if (!worker) return;
          worker.addEventListener('statechange', () => {
            if (worker.state === 'installed' && navigator.serviceWorker.controller) {
              this.updateAvailable = true;
            }
          });
        };

        if (registration.waiting && navigator.serviceWorker.controller) {
          this.updateAvailable = true;
        }

        if (registration.installing) markWaiting(registration.installing);

        registration.addEventListener('updatefound', () => {
          markWaiting(registration.installing);
        });

        navigator.serviceWorker.addEventListener('controllerchange', () => {
          if (serviceWorkerReloading) return;
          serviceWorkerReloading = true;
          window.location.reload();
        });
      } catch {
        // The application remains usable without service-worker installation.
      }
    },

    activateUpdate() {
      if (this.capture) {
        this.toast('Finish and save the current session before updating.', 'info');
        return;
      }

      const waiting = this.swRegistration?.waiting;
      if (waiting) waiting.postMessage({ type: 'SKIP_WAITING' });
      else window.location.reload();
    },

    async installApp() {
      if (!this.installPrompt) return;
      this.installPrompt.prompt();
      await this.installPrompt.userChoice;
      this.installPrompt = null;
    },

    dismissInstall() {
      this.installDismissed = true;
      localStorage.setItem('life-bio-install-dismissed', '1');
    },
  },
});

app.config.globalProperties.icon = icon;
app.config.globalProperties.arcIcon = arcIcon;

/*
 * The mounted root, published deliberately. The end-to-end harness drives
 * the app through it instead of reaching into Vue's internals, which are
 * not a contract and change between builds.
 */
window.__lifebio = app.mount('#app');
