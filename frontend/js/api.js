/* Life Bio v2 — API transport + delta IndexedDB recovery.
 *
 * All private data flows through api.php (cURL proxy -> FastAPI).
 * Voice tokens never pass through here: live and record drivers receive
 * short-lived tokens from prepare-live / prepare-record and speak
 * directly to api.x.ai / streaming.assemblyai.com.
 *
 * IndexedDB stores (database `life-bio-v2`):
 *   session_meta  — one row keyed by session_id, written once at prepare
 *                   and updated on recalled_moment_ids / timer checkpoints.
 *                   Never stores ephemeral tokens or live preparation data.
 *   session_turns — one row per FINALISED turn, keyed [session_id, seq].
 */

const API_ENDPOINT = './api.php';

/* ------------------------------------------------------- access token
 * The app is opened once as https://SITE/?token=ACCESS_TOKEN. The token
 * is kept in localStorage and sent to api.php in the X-Life-Bio-Access
 * header on every call; api.php refuses anything that does not match.
 * It is removed from the address bar so it does not linger in history,
 * screenshots, or a shared link. An installed iOS Home Screen app has
 * storage separate from Safari, so the lock screen also accepts it typed.
 */
const ACCESS_STORAGE_KEY = 'life-bio-access-token';
export const ACCESS_DENIED_EVENT = 'life-bio:access-denied';

export function getAccessToken() {
  try {
    return localStorage.getItem(ACCESS_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

export function setAccessToken(token) {
  const value = String(token || '').trim();

  try {
    if (value) {
      localStorage.setItem(ACCESS_STORAGE_KEY, value);
    } else {
      localStorage.removeItem(ACCESS_STORAGE_KEY);
    }
  } catch {}
}

function captureAccessTokenFromUrl() {
  const url = new URL(window.location.href);
  const token = url.searchParams.get('token');

  if (token === null) return;

  setAccessToken(token);
  url.searchParams.delete('token');

  try {
    window.history.replaceState(window.history.state, '', url.toString());
  } catch {}
}

captureAccessTokenFromUrl();

export const clone = (value) => JSON.parse(JSON.stringify(value));

export async function api(path, options = {}) {
  const method = options.method || 'GET';
  const response = await fetch(
    `${API_ENDPOINT}?path=${encodeURIComponent(path)}`,
    {
      method,
      cache: 'no-store',
      signal: options.signal,
      headers: {
        'X-Life-Bio-Access': getAccessToken(),
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      },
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
    if (
      response.status === 401 &&
      data && typeof data === 'object' && data.code === 'ACCESS_DENIED'
    ) {
      window.dispatchEvent(new CustomEvent(ACCESS_DENIED_EVENT));

      const denied = new Error('Access token required.');
      denied.accessDenied = true;
      throw denied;
    }

    const detail = data &&
      typeof data === 'object' &&
      'detail' in data
      ? data.detail
      : `Request failed with HTTP ${response.status}`;

    throw new Error(
      typeof detail === 'string'
        ? detail
        : JSON.stringify(detail),
    );
  }

  return data;
}

const DB_NAME = 'life-bio-v2';
const DB_VERSION = 1;
const META_STORE = 'session_meta';
const TURNS_STORE = 'session_turns';

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const database = request.result;

      if (!database.objectStoreNames.contains(META_STORE)) {
        database.createObjectStore(META_STORE, {
          keyPath: 'session_id',
        });
      }

      if (!database.objectStoreNames.contains(TURNS_STORE)) {
        database.createObjectStore(TURNS_STORE, {
          keyPath: ['session_id', 'seq'],
        });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  return dbPromise;
}

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withStore(name, mode, callback) {
  const database = await openDb();

  return new Promise((resolve, reject) => {
    const tx = database.transaction(name, mode);
    let result;

    try {
      result = callback(tx.objectStore(name));
    } catch (error) {
      reject(error);
      return;
    }

    tx.oncomplete = () => {
      Promise.resolve(result).then(resolve, reject);
    };
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB aborted'));
  });
}

/* ---------------------------------------------------------------- meta */

export async function saveSessionMeta(meta) {
  return withStore(META_STORE, 'readwrite', (store) => {
    store.put(clone(meta));
  });
}

export async function patchSessionMeta(sessionId, fields) {
  const database = await openDb();
  const tx = database.transaction(META_STORE, 'readwrite');
  const store = tx.objectStore(META_STORE);
  const existing = await new Promise((resolve, reject) => {
    const request = store.get(sessionId);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error);
  });

  store.put(
    clone({ ...(existing || {}), ...fields, session_id: sessionId }),
  );

  return new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

/* --------------------------------------------------------------- turns */

export async function appendTurnRecord(
  sessionId,
  seq,
  { speaker, text, stopped_early = false },
) {
  return withStore(TURNS_STORE, 'readwrite', (store) => {
    store.put(clone({ session_id: sessionId, seq, speaker, text, stopped_early }));
  });
}

/* ------------------------------------------------------------ recovery */

export async function loadRecovery() {
  try {
    const meta = await withStore(META_STORE, 'readonly', (store) =>
      requestToPromise(store.getAll()),
    );
    const turns = await withStore(TURNS_STORE, 'readonly', (store) =>
      requestToPromise(store.getAll()),
    );

    if (!meta || !meta.length) return null;

    const sorted = meta
      .slice()
      .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
    const active = sorted[0];
    const activeTurns = (turns || [])
      .filter((turn) => turn.session_id === active.session_id)
      .sort((a, b) => a.seq - b.seq);

    return { meta: active, turns: activeTurns };
  } catch {
    return null;
  }
}

export async function clearRecovery(sessionId) {
  const database = await openDb();

  const remove = (name, keyFn) => new Promise((resolve, reject) => {
    const tx = database.transaction(name, 'readwrite');
    const store = tx.objectStore(name);
    const cursorRequest = store.openCursor();

    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;

      if (!cursor) return;

      if (keyFn(cursor.key) === sessionId) {
        cursor.delete();
      }

      cursor.continue();
    };

    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });

  await remove(META_STORE, (key) => key);
  await remove(TURNS_STORE, (key) => key[0]);
}

export function recoveryIsMeaningful(recovery) {
  if (!recovery?.meta) return false;

  return (recovery.turns || []).some(
    (turn) => turn.speaker === 'user' &&
      String(turn.text || '').trim(),
  );
}
