/*
 * api() fetch wrapper + delta IndexedDB recovery store (plan 6.2 rule 2).
 *
 * The API wrapper is v1's, unchanged except that every call carries the
 * access token from the app's own URL (?token=), which api.php checks.
 *
 * Recovery replaces v1's single "full snapshot per turn" record with two
 * small object stores:
 *   session_meta  — written once at session start; updated only when the
 *                   recalled moment ids or the timer checkpoint change.
 *                   Never holds voice tokens or prepared session secrets.
 *   session_turns — one small {session_id, seq, at, speaker, text,
 *                   stopped_early} row appended per finalised turn. seq is
 *                   the turn's reserved place in the conversation, so the
 *                   recovered transcript is in speaking order; `at` is when
 *                   it was spoken, which dates a recovered session.
 */

export const API_ENDPOINT = './api.php';

export const ACCESS_TOKEN = new URLSearchParams(
  window.location.search,
).get('token') || '';

export async function api(path, options = {}) {
  const method = options.method || 'GET';
  const response = await fetch(
    `${API_ENDPOINT}?token=${encodeURIComponent(ACCESS_TOKEN)}` +
      `&path=${encodeURIComponent(path)}`,
    {
      method,
      cache: 'no-store',
      signal: options.signal,
      headers: options.body
        ? { 'Content-Type': 'application/json' }
        : undefined,
      body: options.body
        ? JSON.stringify(options.body)
        : undefined,
    },
  );

  const text = await response.text();
  let data = null;

  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { detail: text || 'Invalid backend response' };
  }

  if (!response.ok) {
    const detail = data &&
      typeof data === 'object' &&
      'detail' in data
      ? data.detail
      : `Request failed with HTTP ${response.status}`;

    const error = new Error(
      typeof detail === 'string'
        ? detail
        : JSON.stringify(detail),
    );
    error.status = response.status;
    error.code = data && typeof data === 'object' ? data.code || '' : '';
    throw error;
  }

  return data;
}

/* ------------------------------------------------------------ recovery */

const DB_NAME = 'life-bio';
const DB_VERSION = 2;
const META = 'session_meta';
const TURNS = 'session_turns';

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

// Plain data only: Vue proxies cannot be structured-cloned.
const plain = (value) => JSON.parse(JSON.stringify(value));

export const recoveryStore = {
  promise: null,

  open() {
    if (this.promise) return this.promise;

    this.promise = new Promise((resolve, reject) => {
      // Same database name as v1, one version up, so the upgrade adds the
      // v2 stores on a phone that already ran v1.
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = () => {
        const database = request.result;

        if (!database.objectStoreNames.contains(META)) {
          database.createObjectStore(META, { keyPath: 'session_id' });
        }

        if (!database.objectStoreNames.contains(TURNS)) {
          database.createObjectStore(TURNS, {
            keyPath: ['session_id', 'seq'],
          });
        }
      };

      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });

    return this.promise;
  },

  /** Written once when a session starts. */
  async startSession(meta) {
    const database = await this.open();
    const tx = database.transaction([META, TURNS], 'readwrite');
    tx.objectStore(META).put(plain(meta));
    tx.objectStore(TURNS).delete(
      IDBKeyRange.bound([meta.session_id, -Infinity], [meta.session_id, Infinity]),
    );
    return txDone(tx);
  },

  /** Only for recalled_moment_ids or the remaining-time checkpoint. */
  async updateMeta(sessionId, patch) {
    const database = await this.open();
    const tx = database.transaction(META, 'readwrite');
    const store = tx.objectStore(META);
    const changes = plain(patch);
    // Read-modify-write inside the request callback: no await may sit
    // between the two, or Safari can auto-commit the transaction.
    store.get(sessionId).onsuccess = (event) => {
      const current = event.target.result;
      if (current) store.put({ ...current, ...changes });
    };
    return txDone(tx);
  },

  async appendTurn(sessionId, turn) {
    const database = await this.open();
    const tx = database.transaction(TURNS, 'readwrite');
    tx.objectStore(TURNS).put(plain({
      session_id: sessionId,
      seq: turn.seq,
      at: turn.at || new Date().toISOString(),
      speaker: turn.speaker,
      text: turn.text,
      stopped_early: Boolean(turn.stopped_early),
    }));
    return txDone(tx);
  },

  async markStopped(sessionId, seq) {
    const database = await this.open();
    const tx = database.transaction(TURNS, 'readwrite');
    const store = tx.objectStore(TURNS);
    store.get([sessionId, seq]).onsuccess = (event) => {
      const row = event.target.result;
      if (row) store.put({ ...row, stopped_early: true });
    };
    return txDone(tx);
  },

  /** The most recent unsaved session: {meta, turns} or null. */
  async load() {
    const database = await this.open();
    const tx = database.transaction([META, TURNS], 'readonly');
    const [metas, allTurns] = await Promise.all([
      requestResult(tx.objectStore(META).getAll()),
      requestResult(tx.objectStore(TURNS).getAll()),
    ]);

    if (!metas.length) return null;

    metas.sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)));
    const meta = metas[0];
    const turns = allTurns
      .filter((turn) => turn.session_id === meta.session_id)
      .sort((a, b) => a.seq - b.seq);
    return { meta, turns };
  },

  async clear(sessionId) {
    const database = await this.open();
    const tx = database.transaction([META, TURNS], 'readwrite');
    tx.objectStore(META).delete(sessionId);
    tx.objectStore(TURNS).delete(
      IDBKeyRange.bound([sessionId, -Infinity], [sessionId, Infinity]),
    );
    return txDone(tx);
  },
};
