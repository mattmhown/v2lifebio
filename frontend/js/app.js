/* Life Bio v2 — zero-build Vue 3 application.
 *
 * Views: home (Life Story), live (Smart Topic Lobby -> Listening
 * Room), record, atlas (2D Era x Arc matrix + Storyline Arc CRUD),
 * search (Arc pills + Turning Points toggle), proofing (Proofing
 * Studio), sessions, summary (session proofing detail).
 *
 * No Pin drawer, no discovery targets, no cascade arbitration: the
 * Live driver talks straight to grok-voice-3.0 and the backend is a
 * set of stateless routes.
 */

import {
  ACCESS_DENIED_EVENT,
  api,
  clone,
  getAccessToken,
  setAccessToken,
  appendTurnRecord,
  clearRecovery,
  loadRecovery,
  patchSessionMeta,
  recoveryIsMeaningful,
  saveSessionMeta,
} from './api.js';
import { GrokLive } from './grok-live.js';
import { RecordEngine } from './aai-record.js';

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
  proof:
    '<path d="M12 3 5 5.8v5.4c0 4.4 3 7.6 7 9.3 4-1.7 7-4.9 7-9.3V5.8z" /><path d="m9 11.6 2.1 2.1 4.2-4.2" />',
  sessions:
    '<rect x="4" y="3.5" width="16" height="17" rx="2.5" /><path d="M8 8h8" /><path d="M8 12h8" /><path d="M8 16h5" />',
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
  lock:
    '<rect x="5" y="10.5" width="14" height="10" rx="2.5" /><path d="M8.5 10.5v-3a3.5 3.5 0 0 1 7 0v3" />',
  shieldCheck:
    '<path d="M12 3 5 5.8v5.4c0 4.4 3 7.6 7 9.3 4-1.7 7-4.9 7-9.3V5.8z" /><path d="m9 11.6 2.1 2.1 4.2-4.2" />',
  stopSquare:
    '<rect x="5.5" y="5.5" width="13" height="13" rx="2.5" />',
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
  turning_point:
    '<path d="M12 21v-7" /><path d="M12 14c0-4.5-3.5-5.5-6.5-7" /><path d="M12 14c0-4.5 3.5-5.5 6.5-7" /><path d="m14.5 4.5 3 2.5-3 2.5" />',
  headphones:
    '<path d="M4 14v-2a8 8 0 0 1 16 0v2" /><rect x="3" y="14" width="4.5" height="6.5" rx="1.5" /><rect x="16.5" y="14" width="4.5" height="6.5" rx="1.5" />',
  hand:
    '<path d="M8 12.5V6a1.5 1.5 0 0 1 3 0v5" /><path d="M11 11V4.5a1.5 1.5 0 0 1 3 0V11" /><path d="M14 11V6.5a1.5 1.5 0 0 1 3 0V14" /><path d="M8 12.5 6.6 11a1.6 1.6 0 0 0-2.3 2.3l3.4 4.2A6 6 0 0 0 12.4 20h1.1a5.5 5.5 0 0 0 5.5-5.5V14" />',
};

const icon = (name) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ''}</svg>`;

const TIMER_WARN_SECONDS = 120;
const TIMER_DANGER_SECONDS = 30;
const LEDGER_PAGE = 30;

const KEYTERMS = [
  'Mooroolbark', 'Coldstream', 'Chirnside Park', 'Wantirna',
  'Croydon', 'Lilydale', 'Charles Morris', 'Schneider Electric',
  'HMAS Cerberus', 'Shine Tech Services',
];

const asInt = (value) => {
  if (value === '' || value === null || value === undefined) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : null;
};

const normaliseSpace = (value) =>
  String(value || '').replace(/\s+/g, ' ').trim();

const formatClock = (totalSeconds) => {
  const safe = Math.max(0, Math.round(totalSeconds));
  const minutes = Math.floor(safe / 60);
  const seconds = safe % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
};

const anchorQuoteMatches = (transcript, turn, quote) => {
  const source = transcript?.[turn];

  if (!source || source.speaker !== 'user') return false;

  const squash = (value) =>
    String(value || '').toLowerCase().replace(/\s+/g, ' ').trim();

  return squash(source.text).includes(squash(quote));
};

const hasUserSpeech = (turns) => (turns || []).some(
  (turn) => turn.speaker === 'user' && String(turn.text || '').trim(),
);

// A reconnect rebuilds context for the topic last loaded mid-call, or
// else for the session's original target.
const reconnectFocus = (loaded, original) => (loaded?.topic
  ? {
    topic_directive: loaded.topic,
    era_id: loaded.era_id || null,
    arc_id: loaded.arc_id || null,
  }
  : original);

const statusLabel = (status) => ({
  saved: 'Saved',
  extracted: 'Extracted',
  committed: 'Committed',
  failed: 'Failed',
  discarded: 'Discarded',
}[status] || status);

Vue.createApp({
  data() {
    return {
      ready: false,
      bootError: '',
      refreshing: false,
      view: 'home',
      navigation: [
        { id: 'home', short: 'Story', icon: icon('story') },
        { id: 'live', short: 'Lobby', icon: icon('live') },
        { id: 'record', short: 'Record', icon: icon('record') },
        { id: 'atlas', short: 'Atlas', icon: icon('atlas') },
        { id: 'search', short: 'Search', icon: icon('search') },
        { id: 'proofing', short: 'Proofing', icon: icon('proof') },
        { id: 'sessions', short: 'Sessions', icon: icon('sessions') },
      ],
      icons: ICONS,

      bootstrap: {
        eras: [],
        arcs: [],
        era_arc_matrix: [],
        recent_sessions: [],
        pending_sessions: [],
        thin_stubs: [],
        suggested_topics: [],
      },
      ownerName: '',

      updateAvailable: false,
      updateRegistration: null,

      recovery: null,
      recoveryBusy: false,
      starting: false,
      locked: false,
      accessInput: '',
      accessError: '',
      unlocking: false,

      toastState: { message: '', kind: 'info' },
      toastTimer: null,

      lobby: {
        openEnded: true,
        topicDirective: '',
        eraId: '',
        arcId: '',
        momentId: '',
      },

      capture: null,
      liveDriver: null,
      recordEngine: null,
      bargeIn: false,
      timerHandle: null,
      timerFrozen: false,

      searchQuery: '',
      searchArcId: '',
      searchTurningOnly: false,
      searchBusy: false,
      searchResults: [],
      searchSearched: false,
      editingMoment: null,
      momentBusy: false,

      atlasForm: { open: false, id: null, title: '', startYear: '', endYear: '' },
      atlasBusy: false,

      ledger: { rows: [], busy: false, done: false },

      session: null,
      sessionBusy: false,
      summaryDraft: null,
      summaryTab: 'proof',
      summaryPoll: null,
      summaryPollFails: 0,
    };
  },

  computed: {
    coreArcs() {
      return this.bootstrap.arcs.filter((arc) => arc.kind === 'core');
    },
    storylineArcs() {
      return this.bootstrap.arcs.filter((arc) => arc.kind === 'storyline');
    },
    activeArcs() {
      return this.bootstrap.arcs;
    },
    proofingSessions() {
      return this.bootstrap.pending_sessions || [];
    },
    eraById() {
      return new Map(this.bootstrap.eras.map((era) => [era.id, era]));
    },
    arcById() {
      return new Map(this.bootstrap.arcs.map((arc) => [arc.id, arc]));
    },
    matrixCells() {
      const counts = new Map();

      for (const cell of this.bootstrap.era_arc_matrix || []) {
        counts.set(`${cell.era_id}|${cell.arc_id}`, cell.moment_count);
      }

      return this.bootstrap.eras.map((era) => ({
        era,
        cells: this.bootstrap.arcs.map((arc) => ({
          arc,
          count: counts.get(`${era.id}|${arc.id}`) || 0,
        })),
      }));
    },
    durationLabel() {
      return formatClock(this.capture?.remaining || 0);
    },
    durationTone() {
      if (!this.capture) return '';
      if (this.capture.remaining <= TIMER_DANGER_SECONDS) return 'danger';
      if (this.capture.remaining <= TIMER_WARN_SECONDS) return 'warn';
      return '';
    },
    captureTurnCount() {
      return (this.capture?.transcript || []).filter(
        (turn) => turn.speaker === 'user',
      ).length;
    },
    greetingName() {
      return this.ownerName || 'there';
    },
  },

  async mounted() {
    // Any call rejected by the api.php access gate shows the lock screen.
    window.addEventListener(ACCESS_DENIED_EVENT, () => {
      this.locked = true;
    });

    this.locked = !getAccessToken();

    if (!this.locked) await this.loadBootstrap();

    this.recovery = await this.loadMeaningfulRecovery();

    if ('serviceWorker' in navigator) {
      try {
        const registration = await navigator.serviceWorker.register('./sw.js');

        // A build installed during an earlier visit is already waiting.
        if (registration.waiting && navigator.serviceWorker.controller) {
          this.updateAvailable = true;
          this.updateRegistration = registration;
        }

        registration.addEventListener('updatefound', () => {
          const installing = registration.installing;

          installing?.addEventListener('statechange', () => {
            if (
              installing.state === 'installed' &&
              navigator.serviceWorker.controller
            ) {
              this.updateAvailable = true;
              this.updateRegistration = registration;
            }
          });
        });
      } catch {}
    }

    this.ready = true;

    window.addEventListener('pagehide', () => this.handlePageHide());
    window.addEventListener('beforeunload', () => this.handlePageHide());
    window.addEventListener('pageshow', () => this.handlePageShow());
  },

  methods: {
    icon,

    toast(message, kind = 'info') {
      this.toastState = { message, kind };
      clearTimeout(this.toastTimer);
      this.toastTimer = setTimeout(() => {
        this.toastState = { message: '', kind: 'info' };
      }, 4200);
    },

    /* Local copies holding no user speech (an opened-then-abandoned
     * session) have nothing to save or resume: clear them instead of
     * offering a banner that would save an empty transcript. */
    async loadMeaningfulRecovery() {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const recovery = await loadRecovery();

        if (!recovery?.meta || recoveryIsMeaningful(recovery)) return recovery;

        try {
          await clearRecovery(recovery.meta.session_id);
        } catch {
          return null;
        }
      }

      return null;
    },

    async loadBootstrap() {
      this.refreshing = true;

      try {
        const payload = await api('/v1/bootstrap');
        this.bootstrap = {
          eras: [],
          arcs: [],
          era_arc_matrix: [],
          recent_sessions: [],
          pending_sessions: [],
          thin_stubs: [],
          suggested_topics: [],
          ...payload,
        };
        if (payload.owner_name) this.ownerName = payload.owner_name;
        this.bootError = '';
        this.locked = false;
      } catch (error) {
        if (error.accessDenied) {
          this.locked = true;
          return;
        }
        // Any other failure happened past the access gate: show it as a
        // normal boot error instead of blaming the token.
        this.locked = false;
        this.bootError = error.message;
        if (this.ready) this.toast(error.message, 'error');
      } finally {
        this.refreshing = false;
      }
    },

    async unlock() {
      const token = String(this.accessInput || '').trim();

      if (!token || this.unlocking) return;

      this.unlocking = true;
      this.accessError = '';
      setAccessToken(token);

      try {
        await this.loadBootstrap();

        if (this.locked) {
          this.accessError = 'That token was not accepted.';
        } else {
          this.accessInput = '';
        }
      } finally {
        this.unlocking = false;
      }
    },

    setView(view) {
      if (this.capture && view !== 'live' && view !== 'record') return;

      this.view = view;

      if (view === 'search') {
        this.searchResults = [];
        this.searchSearched = false;
      }

      if (view === 'sessions') this.loadLedger(true);
    },

    async loadLedger(reset = false) {
      if (this.ledger.busy) return;

      this.ledger.busy = true;

      const offset = reset ? 0 : this.ledger.rows.length;

      try {
        const rows = await api(
          `/v1/sessions?limit=${LEDGER_PAGE}&offset=${offset}`,
        );
        this.ledger.rows = reset ? rows : [...this.ledger.rows, ...rows];
        this.ledger.done = rows.length < LEDGER_PAGE;
      } catch (error) {
        this.toast(error.message, 'error');
      } finally {
        this.ledger.busy = false;
      }
    },

    activateUpdate() {
      if (this.capture) return;

      const registration = this.updateRegistration;

      registration?.waiting?.postMessage({ type: 'SKIP_WAITING' });

      navigator.serviceWorker.addEventListener('controllerchange', () => {
        window.location.reload();
      }, { once: true });
    },

    /* ================================================== lobby */

    lobbyTargetsChosen() {
      return Boolean(
        this.lobby.openEnded ||
        normaliseSpace(this.lobby.topicDirective) ||
        this.lobby.eraId ||
        this.lobby.arcId ||
        this.lobby.momentId,
      );
    },

    async startLiveSession() {
      if (this.capture || this.starting) return;

      this.starting = true;

      const body = this.lobbyBody();

      if (this.lobby.openEnded) {
        body.open_ended = true;
      }

      try {
        const prepared = await api('/v1/sessions/prepare-live', {
          method: 'POST',
          body,
        });

        await this.openLiveConsole(prepared, {
          topicDirective: normaliseSpace(this.lobby.topicDirective),
          eraId: this.lobby.eraId || null,
          arcId: this.lobby.arcId || null,
          momentId: this.lobby.momentId || null,
          openEnded: Boolean(body.open_ended),
        });
      } catch (error) {
        this.toast(error.message, 'error');
      } finally {
        this.starting = false;
      }
    },

    lobbyBody() {
      return {
        topic_directive: normaliseSpace(this.lobby.topicDirective),
        era_id: this.lobby.eraId || null,
        arc_id: this.lobby.arcId || null,
        moment_id: this.lobby.momentId || null,
      };
    },

    async openLiveConsole(prepared, context, recentTurns = []) {
      const capture = {
        mode: 'live',
        phase: 'connecting',
        status: 'Opening the voice connection…',
        statusKind: 'idle',
        remaining:
          context.remaining ?? (prepared.max_session_seconds || 600),
        // A reconnect continues the SAME session: keep its start time.
        started_at: context.startedAt || new Date().toISOString(),
        sessionId: context.sessionId || prepared.session_id,
        topicDirective: context.topicDirective || '',
        eraId: context.eraId || null,
        arcId: context.arcId || null,
        momentId: context.momentId || null,
        openEnded: Boolean(context.openEnded),
        // The last load_topic_context target, for reconnects.
        loadedTarget: context.loadedTarget || null,
        // Prior turns are attached BEFORE the driver starts, so no turn
        // can land in a temporary array and be lost.
        transcript: context.transcript || [],
        partial: '',
        caption: '',
        recalledIds: [...(prepared.recalled_moment_ids || [])],
        finishing: false,
        // Not reconnecting once open: a second drop must be recoverable.
        reconnecting: false,
        resumed: recentTurns.length > 0,
      };

      this.capture = capture;
      this.view = 'live';
      this.timerFrozen = false;

      await saveSessionMeta({
        session_id: capture.sessionId,
        mode: 'live',
        topic_directive: capture.topicDirective,
        era_id: capture.eraId,
        arc_id: capture.arcId,
        moment_id: capture.momentId,
        recalled_moment_ids: capture.recalledIds,
        loaded_target: capture.loadedTarget,
        started_at: capture.started_at,
        remaining: capture.remaining,
        updated_at: new Date().toISOString(),
      });

      const driver = new GrokLive({
        token: prepared.token,
        model: prepared.model,
        voice: prepared.voice,
        instructions: prepared.instructions,
        tools: prepared.tools || [],
        keyterms: KEYTERMS,
        // IndexedDB rows are keyed by seq: continue after EVERY prior
        // turn, or new turns overwrite rows written before the drop.
        startSeq: capture.transcript.length,
        bargeIn: this.bargeIn,
        onUserPartial: (text) => {
          if (this.capture === capture) capture.partial = text;
        },
        onUserTurn: (turn) => this.commitCaptureTurn(capture, turn),
        onAssistantCaption: (text) => {
          if (this.capture === capture) capture.caption = text;
        },
        onAssistantTurn: (turn) => {
          if (this.capture !== capture) return;
          capture.caption = '';
          this.commitCaptureTurn(capture, turn);
        },
        onToolLoaded: (dossier, target) => {
          const recalled = dossier.recalled_moment_ids || [];

          capture.recalledIds = [
            ...new Set([...capture.recalledIds, ...recalled]),
          ];
          if (target) capture.loadedTarget = target;

          patchSessionMeta(capture.sessionId, {
            recalled_moment_ids: capture.recalledIds,
            loaded_target: capture.loadedTarget,
            updated_at: new Date().toISOString(),
          }).catch(() => {});
        },
        onStatus: (status) => {
          if (this.capture === capture) {
            capture.status = status;
            capture.statusKind = 'idle';
          }
        },
        onError: (message) => this.toast(message, 'error'),
        onDrop: () => this.handleConnectionDrop(capture),
      });

      this.liveDriver = driver;

      try {
        await driver.start();

        capture.phase = 'active';
        capture.statusKind = 'listening';
        capture.status = capture.resumed
          ? 'Reconnected. Continue where you left off.'
          : 'Listening. Take your time.';
      } catch (error) {
        await driver.finish().catch(() => {});
        if (this.liveDriver === driver) this.liveDriver = null;
        capture.phase = 'error';
        capture.status = error.message;
        capture.statusKind = 'error';
        this.toast(error.message, 'error');
        return;
      }

      this.startCountdown();
    },

    async startRecordSession() {
      if (this.capture || this.starting) return;

      this.starting = true;
      let engine = null;

      try {
        const prepared = await api('/v1/sessions/prepare-record', {
          method: 'POST',
        });

        const capture = {
          mode: 'record',
          phase: 'connecting',
          status: 'Opening transcription…',
          statusKind: 'idle',
          remaining: prepared.max_session_seconds || 600,
          started_at: new Date().toISOString(),
          sessionId: prepared.session_id,
          topicDirective: normaliseSpace(this.lobby.topicDirective),
          eraId: this.lobby.eraId || null,
          arcId: this.lobby.arcId || null,
          openEnded: false,
          momentId: this.lobby.momentId || null,
          transcript: [],
          partial: '',
          caption: '',
          recalledIds: [],
          finishing: false,
          reconnecting: false,
        };

        this.capture = capture;
        this.view = 'record';
        this.timerFrozen = false;

        await saveSessionMeta({
          session_id: capture.sessionId,
          mode: 'record',
          topic_directive: capture.topicDirective,
          era_id: capture.eraId,
          arc_id: capture.arcId,
          moment_id: capture.momentId,
          recalled_moment_ids: [],
          started_at: capture.started_at,
          remaining: capture.remaining,
          updated_at: new Date().toISOString(),
        });

        engine = new RecordEngine({
          websocketUrl: prepared.stt.websocket_url,
          token: prepared.stt.token,
          expectedModel: prepared.stt.model,
          onUserPartial: (text) => {
            if (this.capture === capture) capture.partial = text;
          },
          onUserTurn: (turn) => this.commitCaptureTurn(capture, turn),
          onStatus: (status) => {
            if (this.capture === capture) {
              capture.status = status;
              capture.statusKind = 'idle';
            }
          },
          onError: (message) => this.toast(message, 'error'),
          onTerminated: () => {
            if (
              this.capture === capture &&
              !capture.finishing &&
              capture.phase === 'active'
            ) {
              capture.status =
                'Transcription completed. Finish to save the transcript.';
              capture.statusKind = 'idle';
            }
          },
          onDrop: () => {
            if (this.capture !== capture || capture.finishing) return;

            capture.phase = 'error';
            capture.status =
              'Recording stopped unexpectedly. Finish & save keeps every turn.';
            capture.statusKind = 'error';
            this.stopCountdown();
          },
        });

        this.recordEngine = engine;

        await engine.start();

        capture.phase = 'active';
        capture.statusKind = 'listening';
        capture.status = 'Recording your words. No agent will answer.';
      } catch (error) {
        if (engine) await engine.finish().catch(() => {});
        if (this.recordEngine === engine) this.recordEngine = null;
        this.capture = null;
        this.toast(error.message, 'error');
        return;
      } finally {
        this.starting = false;
      }

      this.startCountdown();
    },

    commitCaptureTurn(capture, turn) {
      if (this.capture !== capture) return;

      capture.transcript.push(turn);

      appendTurnRecord(capture.sessionId, turn.seq - 1, {
        speaker: turn.speaker,
        text: turn.text,
        stopped_early: turn.stopped_early,
      }).catch(() => {});
    },

    /* -------------------------------------------------- timer */

    startCountdown() {
      this.stopCountdown();

      this.timerHandle = setInterval(() => {
        const capture = this.capture;

        if (!capture || this.timerFrozen) return;

        capture.remaining -= 1;

        if (capture.remaining === TIMER_WARN_SECONDS) {
          this.toast('Two minutes remaining.', 'info');
        }

        if (capture.remaining <= 0) {
          capture.remaining = 0;
          this.stopCountdown();
          this.finishCapture();
        }
      }, 1000);
    },

    stopCountdown() {
      clearInterval(this.timerHandle);
      this.timerHandle = null;
    },

    handlePageHide() {
      if (!this.capture || this.capture.finishing) return;

      this.timerFrozen = true;
      this.stopCountdown();
      this.persistTimerCheckpoint();
    },

    /* If the socket survived short backgrounding (iOS fires pagehide but
     * keeps the WebSocket alive), resume the frozen countdown instead of
     * leaving the timer stuck at the checkpoint. */
    handlePageShow() {
      const capture = this.capture;

      if (!capture || capture.finishing) return;
      if (capture.phase !== 'active') return;

      this.timerFrozen = false;
      this.startCountdown();
    },

    persistTimerCheckpoint() {
      const capture = this.capture;

      if (!capture) return;

      patchSessionMeta(capture.sessionId, {
        remaining: capture.remaining,
        updated_at: new Date().toISOString(),
      }).catch(() => {});
    },

    /* ------------------------------------- drop & recovery */

    handleConnectionDrop(capture) {
      if (this.capture !== capture || capture.finishing) return;

      this.stopCountdown();
      this.timerFrozen = true;

      capture.phase = 'dropped';
      capture.statusKind = 'idle';
      capture.status =
        'The voice connection dropped. Your turns are preserved locally.';

      this.persistTimerCheckpoint();

      patchSessionMeta(capture.sessionId, {
        phase: 'dropped',
        updated_at: new Date().toISOString(),
      }).catch(() => {});
    },

    async reconnectCapture() {
      const capture = this.capture;

      if (!capture || capture.finishing || capture.reconnecting) return;

      capture.reconnecting = true;
      capture.status = 'Minting a fresh voice connection…';
      capture.statusKind = 'idle';

      const recentTurns = capture.transcript.slice(-8).map((turn) => ({
        speaker: turn.speaker,
        text: turn.text,
        stopped_early: Boolean(turn.stopped_early),
      }));

      try {
        if (this.liveDriver) {
          await this.liveDriver.finish();
          this.liveDriver = null;
        }

        const prepared = await api('/v1/sessions/reconnect-live', {
          method: 'POST',
          body: {
            session_id: capture.sessionId,
            ...reconnectFocus(capture.loadedTarget, {
              topic_directive: capture.topicDirective,
              era_id: capture.eraId,
              arc_id: capture.arcId,
            }),
            recalled_moment_ids: capture.recalledIds,
            recent_turns: recentTurns,
          },
        });

        await this.openLiveConsole(
          {
            token: prepared.token,
            model: prepared.model,
            voice: prepared.voice,
            instructions: prepared.instructions,
            tools: prepared.tools || [],
            recalled_moment_ids: prepared.recalled_moment_ids,
          },
          {
            sessionId: capture.sessionId,
            topicDirective: capture.topicDirective,
            eraId: capture.eraId,
            arcId: capture.arcId,
            momentId: capture.momentId,
            openEnded: false,
            loadedTarget: capture.loadedTarget,
            transcript: capture.transcript,
            startedAt: capture.started_at,
            remaining: capture.remaining,
          },
          recentTurns,
        );
      } catch (error) {
        this.toast(error.message, 'error');
        capture.status = 'Reconnect failed. Finish & Save Now keeps every turn.';
        capture.statusKind = 'error';
      } finally {
        capture.reconnecting = false;
      }
    },

    async resumeRecovery() {
      const recovery = this.recovery;

      if (!recovery?.meta) return;

      this.recoveryBusy = true;

      const meta = recovery.meta;

      try {
        const prepared = await api('/v1/sessions/reconnect-live', {
          method: 'POST',
          body: {
            session_id: meta.session_id,
            ...reconnectFocus(meta.loaded_target, {
              topic_directive: meta.topic_directive || '',
              era_id: meta.era_id || null,
              arc_id: meta.arc_id || null,
            }),
            recalled_moment_ids: meta.recalled_moment_ids || [],
            recent_turns: (recovery.turns || []).slice(-8).map((turn) => ({
              speaker: turn.speaker,
              text: turn.text,
              stopped_early: Boolean(turn.stopped_early),
            })),
          },
        });

        this.recovery = null;

        await this.openLiveConsole(
          {
            token: prepared.token,
            model: prepared.model,
            voice: prepared.voice,
            instructions: prepared.instructions,
            tools: prepared.tools || [],
            recalled_moment_ids: prepared.recalled_moment_ids,
          },
          {
            sessionId: meta.session_id,
            topicDirective: meta.topic_directive || '',
            eraId: meta.era_id || null,
            arcId: meta.arc_id || null,
            momentId: meta.moment_id || null,
            openEnded: false,
            loadedTarget: meta.loaded_target || null,
            transcript: (recovery.turns || []).map(
              (turn, index) => ({ ...turn, seq: index + 1 }),
            ),
            startedAt: meta.started_at,
            remaining: meta.remaining,
          },
          recovery.turns || [],
        );
      } catch (error) {
        this.toast(error.message, 'error');
      } finally {
        this.recoveryBusy = false;
      }
    },

    async saveRecovery() {
      const recovery = this.recovery;

      if (!recovery?.meta || this.recoveryBusy) return;

      if (!recoveryIsMeaningful(recovery)) {
        await this.discardRecovery();
        return;
      }

      this.recoveryBusy = true;

      const meta = recovery.meta;
      const pending = {
        sessionId: meta.session_id,
        mode: meta.mode === 'record' ? 'record' : 'live',
        topicDirective: meta.topic_directive || '',
        eraId: meta.era_id || null,
        arcId: meta.arc_id || null,
        momentId: meta.moment_id || null,
        started_at: meta.started_at,
        // The last locally recorded activity, not the time of this tap.
        endedAt: meta.updated_at || null,
        transcript: recovery.turns || [],
        recalledIds: meta.recalled_moment_ids || [],
      };

      try {
        const saved = await this.saveRawSession(pending);

        if (!saved) {
          this.toast(pending.status || 'The session could not be saved.', 'error');
          return;
        }

        await this.afterSessionSaved(saved);
      } finally {
        this.recoveryBusy = false;
      }
    },

    async discardRecovery() {
      if (!recoveryIsMeaningful(this.recovery) && !this.recovery?.meta) return;

      this.recoveryBusy = true;

      try {
        await clearRecovery(this.recovery.meta.session_id);
        this.recovery = null;
      } catch (error) {
        this.toast(error.message, 'error');
      } finally {
        this.recoveryBusy = false;
      }
    },

    /* --------------------------------------------- interrupt */

    interruptRubi() {
      if (!this.liveDriver) return;

      this.liveDriver.interrupt();
      this.capture.caption = '';
    },

    toggleBargeIn() {
      this.bargeIn = !this.bargeIn;
      this.liveDriver?.setBargeIn(this.bargeIn);
    },

    /* ----------------------------------------------- finish */

    async finishCapture() {
      const capture = this.capture;

      if (!capture || capture.finishing) return;

      capture.finishing = true;
      capture.status = 'Closing the session and saving the transcript…';
      capture.statusKind = 'idle';

      this.stopCountdown();

      try {
        if (this.liveDriver) {
          await this.liveDriver.finish();
          this.liveDriver = null;
        }

        if (this.recordEngine) {
          await this.recordEngine.finish();
          this.recordEngine = null;
        }
      } catch {}

      // No user speech: saving would store an empty transcript and run
      // an extraction over nothing. Close the session cleanly instead.
      if (!hasUserSpeech(capture.transcript)) {
        await clearRecovery(capture.sessionId).catch(() => {});
        this.capture = null;
        this.recovery = null;
        this.view = 'home';
        this.toast('Nothing was said, so nothing was saved.', 'info');
        return;
      }

      const saved = await this.saveRawSession(capture);

      if (!saved) return;

      await this.afterSessionSaved(saved);
    },

    async saveRawSession(capture) {
      const endedAt = capture.endedAt || new Date().toISOString();

      try {
        return await api('/v1/sessions/finish', {
          method: 'POST',
          body: {
            session_id: capture.sessionId,
            mode: capture.mode,
            topic_directive: capture.topicDirective || '',
            focus_era_id: capture.eraId,
            focus_arc_id: capture.arcId,
            focus_moment_id: capture.momentId || null,
            started_at: capture.started_at,
            ended_at: endedAt,
            transcript: capture.transcript.map((turn) => ({
              speaker: turn.speaker,
              text: turn.text,
              stopped_early: Boolean(turn.stopped_early),
            })),
            recalled_moment_ids: capture.recalledIds,
          },
        });
      } catch (error) {
        capture.phase = 'error';
        capture.status =
          `The transcript could not be saved (${error.message}). ` +
          'Your turns remain in local recovery — try again.';
        capture.statusKind = 'error';
        capture.finishing = false;
        this.persistTimerCheckpoint();
        return null;
      }
    },

    async afterSessionSaved(saved) {
      this.capture = null;

      try {
        await clearRecovery(saved.id);
        this.recovery = null;
      } catch {
        this.recovery = await loadRecovery();
        this.toast(
          'The transcript is saved, but the local recovery copy could not be cleared.',
          'info',
        );
      }

      await this.loadBootstrap();
      await this.openSummary(saved.id, saved.status === 'saved');
    },

    /* ============================================ atlas CRUD */

    openArcForm(arc = null) {
      this.atlasForm = {
        open: true,
        id: arc?.id || null,
        title: arc?.title || '',
        startYear: arc?.start_year ?? '',
        endYear: arc?.end_year ?? '',
      };
    },

    closeArcForm() {
      this.atlasForm = { open: false, id: null, title: '', startYear: '', endYear: '' };
    },

    async saveArc() {
      const title = normaliseSpace(this.atlasForm.title);

      if (!title) {
        this.toast('A storyline needs a title.', 'error');
        return;
      }

      const body = {
        title,
        start_year: asInt(this.atlasForm.startYear),
        end_year: asInt(this.atlasForm.endYear),
      };

      this.atlasBusy = true;

      try {
        if (this.atlasForm.id) {
          await api(`/v1/arcs/${this.atlasForm.id}`, { method: 'PATCH', body });
        } else {
          await api('/v1/arcs', {
            method: 'POST',
            body: { ...body, kind: 'storyline' },
          });
        }

        this.closeArcForm();
        await this.loadBootstrap();
      } catch (error) {
        this.toast(error.message, 'error');
      } finally {
        this.atlasBusy = false;
      }
    },

    async deleteArc(arc) {
      if (arc.kind === 'core') {
        this.toast('Core arcs cannot be deleted.', 'error');
        return;
      }

      if (!window.confirm(`Delete storyline “${arc.title}”? Links from moments are removed.`)) {
        return;
      }

      this.atlasBusy = true;

      try {
        await api(`/v1/arcs/${arc.id}`, { method: 'DELETE' });
        await this.loadBootstrap();
      } catch (error) {
        this.toast(error.message, 'error');
      } finally {
        this.atlasBusy = false;
      }
    },

    async setEraBaseline(era, status) {
      try {
        await api(`/v1/eras/${era.id}/baseline`, {
          method: 'POST',
          body: { status },
        });
        await this.loadBootstrap();
      } catch (error) {
        this.toast(error.message, 'error');
      }
    },

    /* ================================================ search */

    async runSearch() {
      this.searchBusy = true;

      try {
        const params = new URLSearchParams({
          q: this.searchQuery.trim(),
          turning_point_only: String(this.searchTurningOnly),
          limit: '30',
        });

        if (this.searchArcId) {
          params.set('arc_id', this.searchArcId);
        }

        this.searchResults = await api(`/v1/moments?${params}`);
        this.searchSearched = true;
      } catch (error) {
        this.toast(error.message, 'error');
      } finally {
        this.searchBusy = false;
      }
    },

    async openMomentEditor(momentId) {
      this.momentBusy = true;

      try {
        this.editingMoment = await api(
          `/v1/moments/${encodeURIComponent(momentId)}`,
        );
      } catch (error) {
        this.toast(error.message, 'error');
      } finally {
        this.momentBusy = false;
      }
    },

    closeMomentEditor() {
      this.editingMoment = null;
    },

    momentEraLinked(momentId, eraId) {
      const moment = this.editingMoment;
      return Boolean(moment?.id === momentId &&
        (moment.eras || []).some((era) => era.id === eraId));
    },

    /* Era/arc/turning-point toggles only change the open editor; Save
     * sends every field in one PATCH, so a toggle can never discard
     * unsaved text edits. */
    toggleMomentEra(eraId) {
      const moment = this.editingMoment;

      if (!moment) return;

      const eras = moment.eras || [];
      moment.eras = eras.some((era) => era.id === eraId)
        ? eras.filter((era) => era.id !== eraId)
        : [...eras, { id: eraId, title: this.eraTitle(eraId) }];
    },

    toggleMomentArc(arcId) {
      const moment = this.editingMoment;

      if (!moment) return;

      const arcs = moment.arcs || [];
      moment.arcs = arcs.some((arc) => arc.id === arcId)
        ? arcs.filter((arc) => arc.id !== arcId)
        : [...arcs, { id: arcId, title: this.arcTitle(arcId) }];
    },

    toggleMomentTurningPoint() {
      if (this.editingMoment) {
        this.editingMoment.is_turning_point = !this.editingMoment.is_turning_point;
      }
    },

    async saveMomentEdits() {
      const moment = this.editingMoment;

      if (!moment) return;

      this.momentBusy = true;

      try {
        this.editingMoment = await api(
          `/v1/moments/${moment.id}`,
          {
            method: 'PATCH',
            body: {
              title: normaliseSpace(moment.title),
              body: String(moment.body || '').trim(),
              is_turning_point: Boolean(moment.is_turning_point),
              date_text: normaliseSpace(moment.date_text) || null,
              year_start: asInt(moment.year_start),
              year_end: asInt(moment.year_end),
              people: moment.people || [],
              places: moment.places || [],
              tags: moment.tags || [],
              era_ids: (moment.eras || []).map((era) => era.id),
              arc_ids: (moment.arcs || []).map((arc) => arc.id),
            },
          },
        );
        this.toast('Moment saved.', 'success');
        await this.loadBootstrap();
      } catch (error) {
        this.toast(error.message, 'error');
      } finally {
        this.momentBusy = false;
      }
    },

    async deleteEditingMoment() {
      const moment = this.editingMoment;

      if (!moment) return;

      if (!window.confirm(`Delete moment “${moment.title}”? This cannot be undone.`)) {
        return;
      }

      this.momentBusy = true;

      try {
        await api(`/v1/moments/${moment.id}`, { method: 'DELETE' });
        this.editingMoment = null;
        await this.loadBootstrap();
        await this.runSearch();
      } catch (error) {
        this.toast(error.message, 'error');
      } finally {
        this.momentBusy = false;
      }
    },

    /* ============================================== proofing */

    async openSummary(sessionId, autoProcess = false) {
      this.stopSummaryPolling();

      try {
        this.session = await api(
          `/v1/sessions/${encodeURIComponent(sessionId)}`,
        );
        this.summaryDraft = this.session.extraction
          ? clone(this.session.extraction)
          : null;
        this.summaryTab = 'proof';
        this.view = 'summary';

        if (autoProcess && this.session.status === 'saved') {
          await this.processSession();
        }
      } catch (error) {
        this.toast(error.message, 'error');
      }
    },

    stopSummaryPolling() {
      clearTimeout(this.summaryPoll);
      this.summaryPoll = null;
    },

    async processSession() {
      const session = this.session;

      if (!session || session.status === 'committed') return;
      if (this.sessionBusy) return;

      this.sessionBusy = true;

      try {
        await api(`/v1/sessions/${session.id}/process`, { method: 'POST' });

        this.pollSummary();
      } catch (error) {
        this.toast(error.message, 'error');
      } finally {
        this.sessionBusy = false;
      }
    },

    pollSummary() {
      this.stopSummaryPolling();

      this.summaryPoll = setTimeout(async () => {
        try {
          const fresh = await api(
            `/v1/sessions/${encodeURIComponent(this.session.id)}`,
          );

          this.summaryPollFails = 0;
          this.session = fresh;

          if (fresh.status === 'extracted') {
            this.summaryDraft = clone(fresh.extraction);
            this.toast('Extraction ready for proofing.', 'success');
          } else if (fresh.status === 'failed') {
            this.toast(
              fresh.process_error || 'Extraction failed.',
              'error',
            );
          } else if (fresh.status === 'saved') {
            this.pollSummary();
          }
        } catch {
          this.summaryPollFails += 1;
          if (this.summaryPollFails <= 10) {
            this.pollSummary();
          } else {
            this.toast(
              'Lost contact with the server. Refresh to retry.',
              'error',
            );
          }
        }
      }, 3000);
    },

    anchorVerified(quote, turn) {
      return anchorQuoteMatches(this.session?.transcript, turn, quote);
    },

    anchorSource(turn) {
      return this.session?.transcript?.[turn]?.text || '';
    },

    removeDraftAnchor(momentIndex, anchorIndex) {
      this.summaryDraft.moments[momentIndex].anchors.splice(anchorIndex, 1);
    },

    toggleDraftMomentEra(momentIndex, eraId) {
      const moment = this.summaryDraft.moments[momentIndex];
      const index = moment.era_refs.indexOf(eraId);

      if (index >= 0) moment.era_refs.splice(index, 1);
      else moment.era_refs.push(eraId);
    },

    toggleDraftMomentArc(momentIndex, arcId) {
      const moment = this.summaryDraft.moments[momentIndex];
      const index = moment.arc_refs.indexOf(arcId);

      if (index >= 0) moment.arc_refs.splice(index, 1);
      else moment.arc_refs.push(arcId);
    },

    dropDraftMoment(momentIndex) {
      this.summaryDraft.moments.splice(momentIndex, 1);
    },

    dropDraftProposal(proposalIndex) {
      const [proposal] = this.summaryDraft.era_proposals.splice(proposalIndex, 1);

      for (const moment of this.summaryDraft.moments || []) {
        moment.era_refs = (moment.era_refs || []).filter(
          (ref) => ref !== proposal.temp_id,
        );
      }
    },

    async commitSummary() {
      const session = this.session;
      const draft = this.summaryDraft;

      if (!session || !draft || this.sessionBusy) return;

      this.sessionBusy = true;

      try {
        await api(`/v1/sessions/${session.id}/commit`, {
          method: 'POST',
          body: {
            summary: String(draft.summary || '').trim(),
            era_proposals: (draft.era_proposals || []).map((proposal) => ({
              temp_id: proposal.temp_id,
              title: normaliseSpace(proposal.title),
              start_year: asInt(proposal.start_year),
              end_year: asInt(proposal.end_year),
              description: proposal.description || null,
            })),
            moments: (draft.moments || []).map((moment) => ({
              title: normaliseSpace(moment.title),
              body: String(moment.body || '').trim(),
              is_turning_point: Boolean(moment.is_turning_point),
              date_text: normaliseSpace(moment.date_text) || null,
              year_start: asInt(moment.year_start),
              year_end: asInt(moment.year_end),
              era_refs: (moment.era_refs || []).filter(Boolean),
              arc_refs: (moment.arc_refs || []).filter(Boolean),
              people: moment.people || [],
              places: moment.places || [],
              tags: moment.tags || [],
              anchors: (moment.anchors || []).map((anchor) => ({
                turn: anchor.turn,
                quote: anchor.quote,
              })),
            })),
            baseline_era_refs: draft.baseline_era_refs || [],
          },
        });

        this.stopSummaryPolling();
        this.toast('Moments committed to the archive.', 'success');
        await this.loadBootstrap();
        await this.openSummary(session.id);
      } catch (error) {
        this.toast(error.message, 'error');
      } finally {
        this.sessionBusy = false;
      }
    },

    async discardSession() {
      const session = this.session;

      if (!session) return;

      if (!window.confirm('Discard this extraction? The raw transcript is kept.')) {
        return;
      }

      this.sessionBusy = true;

      try {
        await api(`/v1/sessions/${session.id}/discard`, { method: 'POST' });
        await this.loadBootstrap();
        await this.openSummary(session.id);
      } catch (error) {
        this.toast(error.message, 'error');
      } finally {
        this.sessionBusy = false;
      }
    },

    closeSummary() {
      this.stopSummaryPolling();
      this.session = null;
      this.summaryDraft = null;
      this.view = 'proofing';
    },

    /* ------------------------------------------------ misc */

    statusLabel,
    recoveryIsMeaningful,

    arcTitle(arcId) {
      return this.arcById.get(arcId)?.title || 'Unknown storyline';
    },

    eraTitle(eraId) {
      return this.eraById.get(eraId)?.title || 'Unknown era';
    },

    // The latest era is open-ended: no end year means "present".
    eraSpan(era) {
      if (era.start_year == null && era.end_year == null) return '';
      return `${era.start_year ?? '?'}–${era.end_year ?? 'present'}`;
    },

    turnSpeakerLabel(speaker) {
      return speaker === 'user' ? 'YOU' : 'RUBI';
    },

    lobbyStartFromTopic(card) {
      const target = typeof card === 'string' ? { title: card } : card;

      this.lobby = {
        openEnded: false,
        topicDirective: target.title || '',
        eraId: target.era_id || '',
        arcId: target.arc_id || '',
        momentId: target.moment_id || '',
      };
      this.setView('live');
    },
  },
}).mount('#app');
