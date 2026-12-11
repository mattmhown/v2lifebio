/*
 * End-to-end check of the zero-build frontend against a mocked api.php and
 * fake xAI / AssemblyAI WebSockets. See README.md for what this does and
 * does not prove.
 *
 *   node tests/e2e/run.js            (Playwright + Chromium must be installed)
 *
 * Screenshots go to tests/e2e/shots/ (git-ignored).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { E, A, moments, pastSession, bootstrap } = require('./mock');

const FRONTEND = path.resolve(__dirname, '../../frontend');
const SHOTS = path.join(__dirname, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });

const TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2',
};

function serveFrontend() {
  const server = http.createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const file = path.join(FRONTEND, pathname === '/' ? 'index.html' : pathname);
    if (!file.startsWith(FRONTEND) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const log = [];
const errors = [];
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
};

const FAILED_ID = 'b0000000-0000-4000-8000-000000000010';
const sessions = new Map([[pastSession.id, JSON.parse(JSON.stringify(pastSession))]]);
sessions.set('b0000000-0000-4000-8000-000000000009', {
  ...JSON.parse(JSON.stringify(pastSession)),
  id: 'b0000000-0000-4000-8000-000000000009', status: 'extracted',
});
sessions.set(FAILED_ID, {
  ...JSON.parse(JSON.stringify(pastSession)),
  id: FAILED_ID, status: 'failed', extraction: null, summary: null,
  process_error: 'Extraction timed out.',
});
let uuidCounter = 100;
const uuid = () => `d0000000-0000-4000-8000-${String(uuidCounter++).padStart(12, '0')}`;
const pollCount = new Map();
let commitBody = null;

function respond(route, status, body) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

async function handleApi(route) {
  const request = route.request();
  const url = new URL(request.url());
  const apiPath = url.searchParams.get('path');
  const token = url.searchParams.get('token');
  const method = request.method();
  const body = request.postData() ? JSON.parse(request.postData()) : null;
  log.push({ method, path: apiPath, body });

  if (token !== 'secret-token') return respond(route, 401, { detail: 'Unauthorized' });

  const [pathname, query = ''] = apiPath.split('?');
  const params = new URLSearchParams(query);

  if (pathname === '/v1/bootstrap') return respond(route, 200, bootstrap());

  if (pathname === '/v1/moments' && method === 'GET') {
    let rows = moments;
    if (params.get('turning_point_only') === 'true') rows = rows.filter((m) => m.is_turning_point);
    if (params.get('q')) rows = rows.filter((m) => m.title.toLowerCase().includes(params.get('q').toLowerCase()));
    return respond(route, 200, rows);
  }

  let m = pathname.match(/^\/v1\/moments\/([\w-]+)$/);
  if (m) {
    const row = moments.find((item) => item.id === m[1]);
    if (method === 'PATCH') Object.assign(row, body);
    return respond(route, 200, row);
  }

  if (pathname === '/v1/sessions/prepare-live') {
    return respond(route, 200, {
      session_id: uuid(), token: 'xai-ephemeral', model: 'grok-voice-3.0', voice: 'Eve',
      instructions: 'You are Rubi.', tools: [{ type: 'function', name: 'load_topic_context' }],
      keyterms: ['Mooroolbark', 'Chirnside Park'], topic: 'Friendships during Ages 36-45',
      recalled_moment_ids: [moments[0].id], open_ended: Boolean(body.open_ended), max_session_seconds: 600,
    });
  }

  if (pathname === '/v1/sessions/reconnect-live') {
    return respond(route, 200, {
      token: 'xai-ephemeral-2', model: 'grok-voice-3.0', voice: 'Eve',
      instructions: 'You are Rubi (reconnected).', tools: [],
      keyterms: ['Mooroolbark', 'Chirnside Park'], topic: 'footy',
      recalled_moment_ids: [moments[1].id],
    });
  }

  if (pathname === '/v1/archive/dossier') {
    return respond(route, 200, { dossier_text: 'DOSSIER: the old house.', recalled_moment_ids: [moments[1].id] });
  }

  if (pathname === '/v1/sessions/prepare-record') {
    return respond(route, 200, {
      session_id: uuid(),
      stt: {
        websocket_url: 'wss://streaming.assemblyai.com/v3/ws?sample_rate=16000&encoding=pcm_s16le&speech_model=u3-rt-pro',
        token: 'aai-temp', model: 'u3-rt-pro', sample_rate: 16000,
      },
      max_session_seconds: 600,
    });
  }

  if (pathname === '/v1/sessions/finish') {
    const row = {
      id: body.session_id, mode: body.mode, status: 'saved', topic_directive: body.topic_directive,
      focus_era_id: body.focus_era_id, focus_arc_id: body.focus_arc_id, focus_moment_id: body.focus_moment_id,
      started_at: body.started_at, ended_at: body.ended_at,
      transcript: body.transcript.map((t, i) => ({ i, ...t })),
      recalled_moment_ids: body.recalled_moment_ids, extraction: null, summary: null, process_error: null,
    };
    sessions.set(row.id, row);
    return respond(route, 200, row);
  }

  m = pathname.match(/^\/v1\/sessions\/([\w-]+)\/process$/);
  if (m) {
    pollCount.set(m[1], 0);
    return respond(route, 200, { status: 'processing' });
  }

  m = pathname.match(/^\/v1\/sessions\/([\w-]+)\/commit$/);
  if (m) {
    commitBody = body;
    const row = sessions.get(m[1]);
    row.status = 'committed';
    row.extraction = body;
    return respond(route, 200, { committed: true, created_moment_ids: [uuid()], bootstrap: bootstrap() });
  }

  m = pathname.match(/^\/v1\/sessions\/([\w-]+)$/);
  if (m) {
    const row = sessions.get(m[1]);
    if (!row) return respond(route, 404, { detail: 'Session not found' });
    if (method === 'PATCH') {
      if (row.status === 'committed') return respond(route, 409, { detail: 'A committed transcript is read-only' });
      row.transcript = body.transcript.map((t, i) => ({ i, ...t }));
      return respond(route, 200, row);
    }
    if (pollCount.has(row.id) && row.status === 'saved') {
      const count = pollCount.get(row.id) + 1;
      pollCount.set(row.id, count);
      if (count >= 2) {
        row.status = 'extracted';
        row.extraction = {
          summary: 'A session about the old house.',
          era_proposals: [{ temp_id: 'era_new', title: 'Ages 23–28', start_year: 2011, end_year: 2016, description: null }],
          moments: [
            { title: 'The creek behind the house', body: 'We used to walk to the creek.', is_turning_point: true,
              date_text: null, year_start: 1996, year_end: null, era_refs: [E(2)], arc_refs: [A(1)],
              people: ['Dad'], places: ['Coldstream'], tags: ['creek'],
              anchors: [
                { session_id: row.id, turn: 1, quote: 'Dave and Shane' },
                { session_id: row.id, turn: 1, quote: 'the creek' },
              ] },
          ],
          baseline_era_refs: [E(2)],
        };
      }
    }
    return respond(route, 200, row);
  }

  if (pathname === '/v1/eras' && method === 'POST') return respond(route, 200, { id: uuid(), ...body });
  if (pathname.startsWith('/v1/eras/')) return respond(route, 200, { ok: true });
  if (pathname === '/v1/arcs' && method === 'POST') return respond(route, 200, { id: uuid(), ...body });
  if (pathname.startsWith('/v1/arcs/')) return respond(route, 200, { ok: true });

  return respond(route, 404, { detail: `No mock for ${method} ${apiPath}` });
}

/*
 * The fake sockets follow the event shapes the drivers expect; they are an
 * assumption about the real services, not a recording of them.
 */
const FAKE_WS = `
(() => {
  window.__ws = [];
  class FakeWS extends EventTarget {
    constructor(url, protocols) {
      super();
      this.url = String(url);
      this.protocols = protocols;
      this.readyState = 0;
      this.binaryType = 'blob';
      this.sent = [];
      this.binaryFrames = 0;
      window.__ws.push(this);
      setTimeout(() => {
        this.readyState = 1;
        this.dispatchEvent(new Event('open'));
        if (this.url.includes('assemblyai')) {
          this.serverSend({ type: 'Begin', id: 'aai', configuration: { model: 'u3-rt-pro' } });
        }
      }, 30);
    }
    send(data) {
      if (typeof data !== 'string') { this.binaryFrames += 1; this.lastBinaryBytes = data.byteLength; return; }
      const message = JSON.parse(data);
      if (message.type !== 'input_audio_buffer.append') this.sent.push(message);
      else this.audioAppends = (this.audioAppends || 0) + 1;
      if (message.type === 'session.update') {
        setTimeout(() => this.serverSend({ type: 'session.updated', session: {} }), 10);
      }
      if (message.type === 'Terminate') {
        setTimeout(() => {
          this.serverSend({ type: 'Turn', turn_order: 9, end_of_turn: true, turn_is_formatted: false, transcript: 'last words before the end' });
          this.serverSend({ type: 'Termination' });
        }, 30);
      }
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      setTimeout(() => this.dispatchEvent(new CloseEvent('close', { code: 1000 })), 5);
    }
    serverSend(obj) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(obj) })); }
    serverDrop() { this.readyState = 3; this.dispatchEvent(new CloseEvent('close', { code: 1006 })); }
  }
  FakeWS.CONNECTING = 0; FakeWS.OPEN = 1; FakeWS.CLOSING = 2; FakeWS.CLOSED = 3;
  window.WebSocket = FakeWS;
  window.__pcm = (ms) => btoa(String.fromCharCode(...new Uint8Array(24 * ms * 2)));
  // app.js publishes its mounted root as window.__lifebio; no Vue
  // internals are read here.
  window.__vm = () => window.__lifebio;
})();
`;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function fitsViewport(page, label) {
  const wide = await page.evaluate(() => [...document.querySelectorAll('body *')]
    .filter((el) => {
      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height) return false;
      let node = el.parentElement;
      while (node) {
        const style = getComputedStyle(node);
        if (/(auto|scroll|hidden)/.test(style.overflowX) && node !== document.body && node !== document.documentElement) return false;
        node = node.parentElement;
      }
      return rect.right > window.innerWidth + 1;
    })
    .slice(0, 4)
    .map((el) => el.tagName + '.' + [...el.classList].join('.') + ' right=' + Math.round(el.getBoundingClientRect().right)));
  check('fits viewport: ' + label, wide.length === 0, wide.join(' | '));
}

const idbDump = (page) => page.evaluate(() => new Promise((resolve) => {
  const req = indexedDB.open('life-bio');
  req.onsuccess = () => {
    const tx = req.result.transaction(['session_meta', 'session_turns'], 'readonly');
    const out = {};
    tx.objectStore('session_meta').getAll().onsuccess = (e) => { out.meta = e.target.result; };
    tx.objectStore('session_turns').getAll().onsuccess = (e) => { out.turns = e.target.result; };
    tx.oncomplete = () => resolve(out);
  };
}));

(async () => {
  const server = await serveFrontend();
  const ORIGIN = `http://127.0.0.1:${server.address().port}`;
  const BASE = `${ORIGIN}/index.html?token=secret-token`;

  const browser = await chromium.launch({
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 1,
    permissions: ['microphone'],
    serviceWorkers: 'block',
  });
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (route) => route.fulfill({ status: 200, body: '' }));
  await context.route('**/api.php?**', handleApi);
  await context.addInitScript(FAKE_WS);

  const page = await context.newPage();
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  const dialogs = [];
  page.on('dialog', (dialog) => { dialogs.push(dialog.message()); dialog.accept(); });

  const toasts = () => page.$$eval('.toast', (els) => els.map((el) => el.textContent.trim()));

  // ------------------------------------------------------------ boot
  await page.goto(BASE);
  await page.waitForSelector('.page-heading h1');
  check('home renders', (await page.textContent('.page-heading h1')).includes('Life Story'));
  check('greeting uses owner first name', /Good (morning|afternoon|evening), Matt$/.test((await page.textContent('.page-heading .eyebrow')).trim()));
  check('memory foundation card removed', !(await page.$('.invitation-hero')) && !(await page.isVisible('text=MEMOIR FOUNDATION READY')));
  check('Memory Map is the first card on Life Story, with Talk with Rubi',
    await page.evaluate(() => document.querySelector('.page-heading').nextElementSibling?.classList.contains('memory-map')) &&
    (await page.textContent('.memory-map h2')).trim() === 'Memory Map' &&
    (await page.isVisible('.memory-map .btn-brass:has-text("Talk with Rubi")')));
  check('matrix rows x cols', (await page.$$('.era-arc-matrix tbody tr')).length === 6 &&
    (await page.$$('.era-arc-matrix thead th')).length === 7);
  check('matrix filled cells', (await page.$$('.matrix-cell.filled')).length === 4);
  check('Memory Map is gold: brass card border and filled squares',
    await page.evaluate(() => {
      const brass = 'rgba(216, 177, 120, 0.3)';
      return getComputedStyle(document.querySelector('.memory-map')).borderTopColor === brass &&
        getComputedStyle(document.querySelector('.matrix-cell.filled')).borderTopColor === brass;
    }));
  check('era cards show no summary and no pencil',
    !(await page.$('.era-description')) && !(await page.$('.era-card [aria-label="Edit era"]')));
  const arcLayout = await page.evaluate(() => {
    const card = document.querySelector('.macro-card');
    const mid = (el) => { const r = el.getBoundingClientRect(); return r.left + r.width / 2; };
    const box = (sel) => card.querySelector(sel).getBoundingClientRect();
    return {
      iconAbove: box('.macro-medallion').bottom <= box('.macro-copy strong').top,
      centred: [mid(card.querySelector('.macro-medallion')), mid(card.querySelector('.macro-copy strong')), mid(card.querySelector('.macro-meta'))]
        .every((x) => Math.abs(x - mid(card)) <= 2),
      oneLine: Math.abs(box('.macro-count').top - box('.macro-status').top) <= 4,
    };
  });
  check('arc cards: icon above title, centred; count and status on one line',
    arcLayout.iconAbove && arcLayout.centred && arcLayout.oneLine, JSON.stringify(arcLayout));
  check('era timeline count', (await page.$$('.era-timeline-item')).length === 6);
  check('arcs grid shows 7 arcs', (await page.$$('.macro-card')).length === 7);
  check('recent sessions merged & deduped', (await page.$$('.session-row')).length === 2);
  check('api calls carry token', log.every((entry) => entry.path));
  await fitsViewport(page, '01-home');
  await page.screenshot({ path: `${SHOTS}/01-home.png`, fullPage: true });

  // A sheet's action bar sits on the sheet's bottom edge (outside the scroll).
  const barAtBottom = (selector) => page.evaluate((sel) => {
    const modal = [...document.querySelectorAll('.modal')].pop();
    const bar = modal && modal.querySelector(sel);
    return Boolean(bar) && bar.parentElement === modal &&
      Math.abs(bar.getBoundingClientRect().bottom - modal.getBoundingClientRect().bottom) <= 1;
  }, selector);

  // Core arc sheet: no edit for core arcs (plan 5.3 edits storylines only)
  await page.click('.macro-card >> nth=0');
  await page.waitForSelector('.modal');
  check('core arc sheet has no Edit arc', !(await page.$('.modal [aria-label="Edit arc"]')));
  check('arc sheet: Interview on the bottom bar, no Record button',
    (await barAtBottom('.sheet-footer')) && !(await page.isVisible('.modal button:has-text("Record")')));
  await page.keyboard.press('Escape');
  await wait(150);
  await page.click('.macro-card >> nth=6');
  await page.waitForSelector('.modal');
  check('storyline arc sheet keeps Edit arc', Boolean(await page.$('.modal [aria-label="Edit arc"]')));
  await page.keyboard.press('Escape');
  await wait(150);

  // Home focus sheet
  await page.click('.era-card-main >> nth=1');
  await page.waitForSelector('.modal .entry-card');
  check('era focus sheet lists moments', (await page.$$('.modal .entry-card')).length === 2);
  check('era sheet pins the full summary under the title, outside the scroll',
    (await page.textContent('.modal .modal-header .sheet-summary')).trim() === 'Living in Coldstream.' &&
    !(await page.$('.modal .modal-scroll .sheet-summary')));
  const focusCall = log.filter((e) => e.path.startsWith('/v1/moments?era_id=')).length;
  check('era focus sheet queries by era_id', focusCall === 1);
  await page.click('.modal .entry-card >> nth=0');
  await page.waitForSelector('.modal-large .entry-view-body');
  check('moment detail dates the verification', (await page.textContent('.modal-large')).includes('Verified at save · Turn 2'));
  check('moment detail has no invented YEARS row', !(await page.textContent('.modal-large .entry-detail-grid')).includes('YEARS'));
  check('moment sheet: action bar at the bottom, no Record button',
    (await barAtBottom('.entry-actions')) && !(await page.isVisible('.modal-large button:has-text("Record")')));
  // The real 64-character era title must wrap, not push the sheet sideways.
  await page.evaluate(() => {
    window.__vm().moment.eras = [{ id: 'long', title: 'Ages 18–23: Apprenticeship, Electrician Work, and Early Business', start_year: 2006, end_year: 2011 }];
  });
  await wait(100);
  const sideways = await page.evaluate(() => {
    const scroll = document.querySelector('.modal-large .modal-scroll');
    const tag = scroll.querySelector('.tag');
    return { scroll: scroll.scrollWidth - scroll.clientWidth, tag: tag.getBoundingClientRect().right - scroll.getBoundingClientRect().right };
  });
  check('moment sheet fits its width with a long era title', sideways.scroll === 0 && sideways.tag <= 0, JSON.stringify(sideways));
  await fitsViewport(page, '02-moment');
  await page.screenshot({ path: `${SHOTS}/02-moment.png` });
  await page.click('.modal-large .entry-actions .btn-titanium:has-text("Edit")');
  await page.waitForSelector('text=Correct the archive');
  check('moment editor: Save bar at the bottom', await barAtBottom('.sheet-footer'));
  await page.click('.modal-large .toggle-row');
  await page.click('button:has-text("Save moment")');
  await wait(300);
  const patch = log.filter((e) => e.method === 'PATCH' && e.path.startsWith('/v1/moments/')).pop();
  check('moment PATCH carries arc_ids, era_ids, is_turning_point', patch && Array.isArray(patch.body.arc_ids) && Array.isArray(patch.body.era_ids) && patch.body.is_turning_point === true,
    JSON.stringify(patch && Object.keys(patch.body)));
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await wait(200);

  // --------------------------------------------------------- search
  await page.click('.mobile-dock button:has-text("Search")');
  await page.waitForSelector('.entry-grid .entry-card');
  check('turning points toggle label (plan 6.3)', Boolean(await page.$('.filter-pill:text-is("Turning Points only")')));
  await page.click('.filter-pill:has-text("Turning Points only")');
  await wait(300);
  check('turning point filter', (await page.$$('.entry-grid .entry-card')).length === moments.filter((m) => m.is_turning_point).length &&
    log.some((e) => e.path.includes('turning_point_only=true')));
  await page.click('.filter-pill:has-text("Family")');
  await wait(300);
  check('arc pill filter sends arc_id', log.some((e) => e.path.includes(`arc_id=${A(1)}`)));
  await page.fill('.search-bar input', 'house');
  await wait(600);
  check('search-as-you-type', log.some((e) => e.path.includes('q=house')));
  await fitsViewport(page, '03-search');
  await page.screenshot({ path: `${SHOTS}/03-search.png`, fullPage: true });

  // ---------------------------------------------------------- atlas
  await page.click('.mobile-dock button:has-text("Atlas")');
  await page.waitForSelector('.atlas-macro-list');
  const atlasSections = await page.$$eval('.page-stack > .content-section .section-heading .eyebrow', (els) => els.map((el) => el.textContent.trim()));
  check('atlas holds only Core arcs and Storyline arcs',
    JSON.stringify(atlasSections) === '["CORE ARCS","STORYLINE ARCS"]' && !(await page.$('.era-arc-matrix')),
    JSON.stringify(atlasSections));
  check('atlas has no overview card or Continue suggestion',
    !(await page.$('.progress-overview')) && !(await page.isVisible('button:has-text("Continue:")')));
  check('storyline section lists storyline arc', (await page.textContent('body')).includes('The band years'));
  await fitsViewport(page, '04-atlas');
  await page.screenshot({ path: `${SHOTS}/04-atlas.png`, fullPage: true });
  await page.click('button:has-text("New storyline")');
  await page.waitForSelector('.modal .sheet-footer');
  check('arc editor: Save bar at the bottom', await barAtBottom('.sheet-footer'));
  await page.fill('.modal input[placeholder="The band years"]', 'Footy club');
  await page.click('button:has-text("Save arc")');
  await wait(300);
  const arcPost = log.find((e) => e.method === 'POST' && e.path === '/v1/arcs');
  check('storyline create posts kind storyline', arcPost && arcPost.body.kind === 'storyline' && arcPost.body.title === 'Footy club');

  // Memory Map gap (Life Story) -> Live lobby preselected
  await page.click('.mobile-dock button:has-text("Story")');
  await page.waitForSelector('.memory-map');
  await page.click(`.era-arc-matrix tbody tr:nth-child(3) .matrix-cell >> nth=1`);
  await page.waitForSelector('.focus-picker');
  const cellTargets = await page.textContent('.target-summary');
  check('matrix cell opens the era list with its era selected',
    Boolean(await page.$('.segment-key.active:has-text("Era")')) && Boolean(await page.$('.era-select-row.selected')));
  check('matrix cell sends targets only, no hand-written topic',
    (await page.inputValue('.topic-config input')) === '' &&
    cellTargets.includes('Ages 10–15') && cellTargets.includes('Friendships'), cellTargets);
  await fitsViewport(page, '05-lobby-targeted');
  await page.screenshot({ path: `${SHOTS}/05-lobby-targeted.png`, fullPage: true });

  // ------------------------------------------------------- live flow
  await page.click('.mobile-dock button:has-text("Live")');
  await page.waitForSelector('.focus-picker');
  check('lobby copy is short: heading, TOPIC and FOCUS labels',
    (await page.textContent('.picker-head h2')).trim() === 'What’s on your mind?' &&
    JSON.stringify(await page.$$eval('.focus-picker > .topic-config > .eyebrow, .focus-picker > .target-panel > .eyebrow', (els) => els.map((el) => el.textContent.trim()))) ===
      '["TOPIC · OPTIONAL","FOCUS · OPTIONAL"]' &&
    !(await page.isVisible('text=ONE SESSION')));
  check('lobby shows no suggestions, intro or trust strip',
    !(await page.$('.suggestion-card')) && !(await page.$('.focus-picker-intro')) && !(await page.$('.trust-strip')));
  check('lobby Era / Arc / Moment buttons visible, none selected, no list open',
    (await page.$$('.target-panel .segment-key')).length === 3 && !(await page.$('.target-panel .segment-key.active')) &&
    !(await page.$('.era-select-row')) && !(await page.$('.theme-select-row')));
  check('lobby CTA open-ended', (await page.textContent('.focus-start .btn-hero')).includes('Start open-ended with Rubi'));
  await fitsViewport(page, '06-lobby');
  await page.screenshot({ path: `${SHOTS}/06-lobby.png`, fullPage: true });

  await page.click('.target-panel .segment-key:has-text("Era")');
  await page.click('.era-select-row:has-text("Ages 18–23")');
  await page.click('.target-panel .segment-key:has-text("Arc")');
  check('tapping a second button switches lists', Boolean(await page.$('.theme-select-row')) && !(await page.$('.era-select-row')));
  await page.click('.theme-select-row:has-text("Friendships")');
  check('lobby CTA targeted', (await page.textContent('.focus-start .btn-hero')).includes('Start interview'));
  await page.click('.focus-start .btn-hero');
  await page.waitForSelector('.capture-shell');
  await page.waitForFunction(() => window.__ws.length === 1 && window.__ws[0].sent.some((m) => m.type === 'response.create'));
  const prep = log.find((e) => e.path === '/v1/sessions/prepare-live');
  check('era + arc buttons send targets, no hand-written topic', prep.body.era_id === E(5) && prep.body.arc_id === A(2) &&
    prep.body.open_ended === false && prep.body.topic_directive === '', JSON.stringify(prep.body));
  check('chosen target shown on the console', (await page.textContent('.capture-shell')).includes('Friendships'));
  const ws1 = await page.evaluate(() => ({ url: window.__ws[0].url, protocols: window.__ws[0].protocols, first: window.__ws[0].sent[0] }));
  check('grok socket url + subprotocol', ws1.url.startsWith('wss://api.x.ai/v1/realtime?model=grok-voice-3.0') &&
    ws1.protocols[0] === 'xai-client-secret.xai-ephemeral');
  check('session.update carries the glossary keyterms', ws1.first.type === 'session.update' && ws1.first.session.turn_detection.type === 'server_vad' &&
    ws1.first.session.audio.input.format.rate === 24000 && ws1.first.session.voice === 'Eve' &&
    JSON.stringify(ws1.first.session.audio.input.transcription) ===
      '{"model":"grok-transcribe","keyterms":["Mooroolbark","Chirnside Park"]}',
    JSON.stringify(ws1.first.session.audio.input.transcription));
  await wait(300);
  check('full duplex: mic streams from the start', (await page.evaluate(() => window.__ws[0].audioAppends || 0)) > 0);

  // Rubi greets
  await page.evaluate(() => {
    const ws = window.__ws[0];
    ws.serverSend({ type: 'response.created', response: { id: 'r1' } });
    ws.serverSend({ type: 'response.output_audio_transcript.delta', response_id: 'r1', delta: 'Hello Matt, ' });
    ws.serverSend({ type: 'response.output_audio.delta', response_id: 'r1', delta: window.__pcm(400) });
    ws.serverSend({ type: 'response.output_audio_transcript.delta', response_id: 'r1', delta: 'who were your mates back then?' });
  });
  await wait(100);
  check('Rubi caption streams', (await page.textContent('.caption-panel')).includes('RUBI · SPEAKING'));
  check('no Interrupt button or barge-in toggle while Rubi speaks',
    !(await page.isVisible('button:has-text("Interrupt Rubi")')) &&
    !(await page.isVisible('text=Hands-free barge-in')));
  const holdDuring = await page.evaluate(() => window.__ws[0].audioAppends || 0);
  await page.evaluate(() => {
    const ws = window.__ws[0];
    ws.serverSend({ type: 'response.output_audio_transcript.done', response_id: 'r1', transcript: 'Hello Matt, who were your mates back then?' });
    ws.serverSend({ type: 'response.done', response: { id: 'r1' } });
  });
  await fitsViewport(page, '07-live-speaking');
  await page.screenshot({ path: `${SHOTS}/07-live-speaking.png` });
  await page.waitForFunction(() => document.querySelector('.capture-state')?.textContent.includes('Listening'), null, { timeout: 4000 });
  check('full duplex: mic streams while Rubi speaks', holdDuring > 0, `appends during speech: ${holdDuring}`);
  await wait(400);
  const appendsAfter = await page.evaluate(() => window.__ws[0].audioAppends || 0);
  check('mic keeps streaming after playback drains', appendsAfter > holdDuring, `appends after: ${appendsAfter}`);

  // A non-fatal Grok error reaches the status line, not a toast
  await page.evaluate(() => window.__ws[0].serverSend({ type: 'error', error: { message: 'Transient upstream hiccup' } }));
  await wait(100);
  check('non-fatal Grok error is not toasted', !(await toasts()).some((t) => t.includes('Transient upstream hiccup')));
  check('non-fatal Grok error is shown on the console',
    (await page.textContent('.capture-state')).includes('Transient upstream hiccup'),
    await page.textContent('.capture-state'));

  // Owner speaks (cumulative partials then completed)
  await page.evaluate(() => {
    const ws = window.__ws[0];
    ws.serverSend({ type: 'input_audio_buffer.speech_started' });
    ws.serverSend({ type: 'conversation.item.input_audio_transcription.updated', item_id: 'u1', transcript: 'There was' });
    ws.serverSend({ type: 'conversation.item.input_audio_transcription.updated', item_id: 'u1', transcript: 'There was Dave and' });
  });
  await wait(50);
  const partial = await page.textContent('.caption-partial');
  check('cumulative partial replaces (no duplication)', partial.includes('There was Dave and') && !partial.includes('There wasThere'));
  await page.evaluate(() => {
    const ws = window.__ws[0];
    ws.serverSend({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u1', transcript: 'There was Dave and Shane from the apprenticeship.' });
    ws.serverSend({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u1', transcript: 'There was Dave and Shane from the apprenticeship.' });
  });
  await wait(50);
  check('a repeated final for the same item stays one row', (await page.$$('.caption-turn.user:not(.caption-partial)')).length === 1);

  // Tool call: function args arrive before response.done
  await page.evaluate(() => {
    const ws = window.__ws[0];
    ws.serverSend({ type: 'response.created', response: { id: 'r2' } });
    ws.serverSend({ type: 'response.function_call_arguments.done', response_id: 'r2', call_id: 'call_1', arguments: JSON.stringify({ topic: 'apprenticeship mates', era_id: 'e5a00000-0000-4000-8000-000000000005', arc_id: 'not-a-uuid' }) });
  });
  await wait(300);
  const beforeDone = await page.evaluate(() => window.__ws[0].sent.filter((m) => m.type === 'conversation.item.create').length);
  check('no tool output before response.done (deadlock-free order)', beforeDone === 0);
  await page.evaluate(() => window.__ws[0].serverSend({ type: 'response.done', response: { id: 'r2' } }));
  await page.waitForFunction(() => window.__ws[0].sent.some((m) => m.type === 'conversation.item.create'));
  const toolMsgs = await page.evaluate(() => window.__ws[0].sent.slice(-2));
  check('function_call_output then response.create', toolMsgs[0].item.type === 'function_call_output' &&
    toolMsgs[0].item.call_id === 'call_1' && toolMsgs[0].item.output === 'DOSSIER: the old house.' && toolMsgs[1].type === 'response.create');
  const dossierCall = log.find((e) => e.path === '/v1/archive/dossier');
  check('dossier request sanitises ids', dossierCall.body.era_id === E(5) && dossierCall.body.arc_id === null && dossierCall.body.topic === 'apprenticeship mates');

  // Rubi replies, owner talks over her (server VAD reports his speech)
  await page.evaluate(() => {
    const ws = window.__ws[0];
    ws.serverSend({ type: 'response.created', response: { id: 'r3' } });
    ws.serverSend({ type: 'response.output_audio.delta', response_id: 'r3', delta: window.__pcm(2000) });
    ws.serverSend({ type: 'response.output_audio_transcript.delta', response_id: 'r3', delta: 'I see you mentioned the old house and' });
  });
  await wait(100);
  await page.evaluate(() => window.__ws[0].serverSend({ type: 'input_audio_buffer.speech_started', item_id: 'u9' }));
  await wait(50);
  const cancel = await page.evaluate(() => window.__ws[0].sent.some((m) => m.type === 'response.cancel'));
  check('talking over Rubi sends no response.cancel (server VAD interrupts)', !cancel);
  // Late events from the cut-off response must not appear
  await page.evaluate(() => {
    const ws = window.__ws[0];
    ws.serverSend({ type: 'response.output_audio_transcript.delta', response_id: 'r3', delta: ' LATE WORDS' });
    ws.serverSend({ type: 'response.output_audio_transcript.done', response_id: 'r3', transcript: 'I see you mentioned the old house and LATE WORDS' });
    ws.serverSend({ type: 'response.done', response: { id: 'r3' } });
  });
  await wait(100);
  const captions = await page.textContent('.caption-panel');
  check('interrupted turn kept, marked, late words dropped', captions.includes('I see you mentioned the old house and') &&
    captions.includes('Interrupted') && !captions.includes('LATE WORDS'));

  // Recovery rows written to IndexedDB
  const idb = await idbDump(page);
  check('delta recovery: 1 meta row, turns appended', idb.meta.length === 1 && idb.turns.length === 3 &&
    !JSON.stringify(idb.meta).includes('xai-ephemeral'), `meta=${idb.meta.length} turns=${idb.turns.length}`);
  check('session_meta holds only plan fields (no partial / last_topic)',
    idb.meta.length === 1 && !('partial' in idb.meta[0]) && !('last_topic' in idb.meta[0]), Object.keys(idb.meta[0] || {}).join(','));
  check('recovery marks stopped_early', idb.turns.some((t) => t.speaker === 'assistant' && t.stopped_early));

  // Drop -> reconnect
  const timeBeforeDrop = await page.textContent('.capture-timer');
  await page.evaluate(() => window.__ws[0].serverDrop());
  await page.waitForSelector('button:has-text("Reconnect & continue")');
  await fitsViewport(page, '08-live-dropped');
  await page.screenshot({ path: `${SHOTS}/08-live-dropped.png` });
  await wait(2200);
  const timeAfterDrop = await page.textContent('.capture-timer');
  check('timer frozen while dropped', timeBeforeDrop === timeAfterDrop || Math.abs(parseInt(timeBeforeDrop.split(':')[1], 10) - parseInt(timeAfterDrop.split(':')[1], 10)) <= 1,
    `${timeBeforeDrop} -> ${timeAfterDrop}`);
  await page.click('button:has-text("Reconnect & continue")');
  await page.waitForFunction(() => window.__ws.length === 2 && window.__ws[1].readyState === 1);
  await page.waitForFunction(() => document.querySelector('.capture-state')?.textContent.includes('Listening'));
  const reconnect = log.find((e) => e.path === '/v1/sessions/reconnect-live');
  check('reconnect-live carries recent turns + last topic', reconnect.body.recent_turns.length === 3 &&
    reconnect.body.topic_directive === 'apprenticeship mates' && reconnect.body.era_id === E(5) &&
    reconnect.body.recalled_moment_ids.length >= 2);
  const greetAfterReconnect = await page.evaluate(() => window.__ws[1].sent.filter((m) => m.type === 'response.create').length);
  check('no greeting on reconnect', greetAfterReconnect === 0);

  // Audio interruption freezes the timer; Resume reopens the mic
  await page.evaluate(() => window.__vm().handleAudioInterrupted('microphone'));
  await page.waitForSelector('button:has-text("Resume audio")');
  const frozenAt = await page.textContent('.capture-timer');
  await wait(2200);
  check('timer frozen while audio is interrupted', (await page.textContent('.capture-timer')) === frozenAt,
    `${frozenAt} -> ${await page.textContent('.capture-timer')}`);
  // A tool call completes while audio is paused: it is still answered.
  await page.evaluate(() => {
    const ws = window.__ws[1];
    ws.serverSend({ type: 'response.created', response: { id: 'r10' } });
    ws.serverSend({ type: 'response.function_call_arguments.done', response_id: 'r10', call_id: 'call_2', arguments: JSON.stringify({ topic: 'footy' }) });
    ws.serverSend({ type: 'response.done', response: { id: 'r10' } });
  });
  await page.waitForFunction(() => window.__ws[1].sent.some((m) => m.type === 'response.create'));
  await wait(200);
  const heldFrom = await page.evaluate(() => window.__ws[1].audioAppends || 0);
  await page.click('button:has-text("Resume audio")');
  await wait(400);
  check('resume reopens the mic at once (full duplex)', (await page.evaluate(() => window.__ws[1].audioAppends || 0)) > heldFrom);
  await page.evaluate(() => {
    const ws = window.__ws[1];
    ws.serverSend({ type: 'response.created', response: { id: 'r11' } });
    ws.serverSend({ type: 'response.output_audio_transcript.done', response_id: 'r11', transcript: 'Tell me about the footy.' });
    ws.serverSend({ type: 'response.done', response: { id: 'r11' } });
  });
  await page.waitForFunction((from) => (window.__ws[1].audioAppends || 0) > from, heldFrom, { timeout: 4000 });
  check('mic keeps streaming through the continuation', true);
  const resumedAt = await page.textContent('.capture-timer');
  await wait(1300);
  check('timer runs again after Resume audio', (await page.textContent('.capture-timer')) !== resumedAt);

  // The owner starts a sentence, Rubi answers the previous one, and only
  // then does his transcript arrive. His words must keep the place they
  // were spoken in, not the place they landed in (ADR-08).
  await page.evaluate(() => {
    const ws = window.__ws[1];
    ws.serverSend({ type: 'input_audio_buffer.speech_started' });
    ws.serverSend({ type: 'conversation.item.input_audio_transcription.updated', item_id: 'u3', transcript: 'Dad drove us in' });
    ws.serverSend({ type: 'response.created', response: { id: 'r13' } });
    ws.serverSend({ type: 'response.output_audio_transcript.done', response_id: 'r13', transcript: 'The old Holden?' });
    ws.serverSend({ type: 'response.done', response: { id: 'r13' } });
    ws.serverSend({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u3', transcript: 'Dad drove us in the old Holden.' });
  });
  await wait(200);
  const spoken = await page.evaluate(() => [...document.querySelectorAll('.caption-turn:not(.caption-partial)')]
    .map((el) => el.textContent.replace(/\s+/g, ' ').trim()).slice(-2));
  check('a late user transcript keeps its spoken place',
    spoken[0].includes('Dad drove us in the old Holden.') && spoken[1].includes('The old Holden?'),
    JSON.stringify(spoken));
  await wait(300);

  // 30 seconds out: the owner is told, and Rubi gets a wrap-up note that
  // asks for no reply.
  const createsBeforeWrap = await page.evaluate(() => window.__ws[1].sent.filter((m) => m.type === 'response.create').length);
  await page.evaluate(() => { window.__vm().capture.remaining = 31; });
  await page.waitForSelector('.toast:has-text("30 seconds left")', { timeout: 4000 });
  const wrap = await page.evaluate(() => window.__ws[1].sent.filter((m) => m.type === 'conversation.item.create' && m.item.role === 'system'));
  check('30-second warning: toast plus one system wrap-up note, no reply requested',
    wrap.length === 1 && wrap[0].item.content[0].text.includes('30 seconds') &&
      (await page.evaluate(() => window.__ws[1].sent.filter((m) => m.type === 'response.create').length)) === createsBeforeWrap);

  // Owner mid-sentence taps Finish: the drain waits for their final words,
  // and a late Rubi response during the drain is ignored.
  await page.evaluate(() => {
    const ws = window.__ws[1];
    ws.serverSend({ type: 'input_audio_buffer.speech_started' });
    ws.serverSend({ type: 'conversation.item.input_audio_transcription.updated', item_id: 'u2', transcript: 'And we went to the footy every' });
  });
  await wait(50);
  await page.click('button:has-text("Finish & save")');
  await wait(250);
  await page.evaluate(() => {
    const ws = window.__ws[1];
    ws.serverSend({ type: 'response.created', response: { id: 'r12' } });
    ws.serverSend({ type: 'response.output_audio_transcript.done', response_id: 'r12', transcript: 'LATE RUBI REPLY' });
    ws.serverSend({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u2', transcript: 'And we went to the footy every Saturday.' });
  });
  await page.waitForSelector('text=SESSION PROOFING');
  const finish = log.find((e) => e.path === '/v1/sessions/finish');
  const finishTexts = finish.body.transcript.map((t) => t.text);
  check('finish waits for the last words, in spoken order', finish.body.mode === 'live' && finish.body.focus_era_id === E(5) && finish.body.focus_arc_id === A(2) &&
    finishTexts.length === 7 && finishTexts[3] === 'Tell me about the footy.' &&
    finishTexts[4] === 'Dad drove us in the old Holden.' && finishTexts[5] === 'The old Holden?' &&
    finishTexts[6] === 'And we went to the footy every Saturday.' &&
    !finishTexts.includes('LATE RUBI REPLY') && finish.body.transcript[2].stopped_early === true &&
    !('seq' in finish.body.transcript[0]) && !('at' in finish.body.transcript[0]) &&
    finish.body.recalled_moment_ids.length >= 2, JSON.stringify(finishTexts.map((t) => t.slice(0, 16))));
  check('finish sends no input buffer commit (server VAD endpoints)',
    !(await page.evaluate(() => window.__ws[1].sent.some((m) => m.type === 'input_audio_buffer.commit'))));
  check('session topic is the targets, not the card copy', finish.body.topic_directive === '');
  check('process triggered automatically', log.some((e) => e.path.endsWith('/process')));
  await page.waitForSelector('.summary-editor', { timeout: 10000 });
  check('proofing shows moment with turning point', (await page.$$('.summary-editor .draft-turning')).length === 1 &&
    await page.$eval('.summary-editor .draft-entry-body .toggle-row input', (el) => el.checked));
  check('arcs check-grid present', (await page.$$('.summary-editor fieldset legend')).length >= 2);

  // One quote he really said, one the extractor invented.
  check('broken anchor is shown, verified anchor is not',
    (await page.$$('.summary-editor .anchor-quote')).length === 2 &&
    (await page.$$('.summary-editor .anchor-quote.broken')).length === 1 &&
    (await page.textContent('.summary-editor .anchor-quote.broken')).includes('Not word-for-word in turn 1') &&
    (await page.textContent('.summary-editor .draft-entry-anchors')).includes('1/2 verbatim'));
  check('the owner is warned before saving a broken quote',
    (await page.textContent('.status-banner.crimson')).includes('no longer word-for-word'));
  check('a broken anchor can be removed', await page.isVisible('.anchor-quote.broken .anchor-remove'));

  // M14: unticking the only arc warns that the moment loses its storyline.
  await page.click('.summary-editor fieldset:has(legend:text-is("Arcs")) .check-pill.checked');
  await wait(80);
  check('a moment with no arc is warned about',
    (await page.textContent('.summary-editor .draft-warning')).includes('at least one storyline') &&
    (await page.textContent('.status-banner.crimson')).includes('No storyline arc'));
  await page.click('.summary-editor fieldset:has(legend:text-is("Arcs")) .check-pill >> nth=0');
  await wait(80);

  await page.click('.anchor-quote.broken .anchor-remove');
  await wait(80);
  check('removing the broken quote clears the warning',
    (await page.$$('.summary-editor .anchor-quote')).length === 1 &&
    !(await page.$('.status-banner.crimson')));
  await fitsViewport(page, '09-proofing');
  await page.screenshot({ path: `${SHOTS}/09-proofing.png`, fullPage: true });
  await page.click('.summary-tabs .segment-key:has-text("Raw transcript")');
  check('transcript editable while extraction awaits review', !(await page.$eval('.transcript-turn textarea', (el) => el.readOnly)) &&
    await page.isVisible('button:has-text("Save corrections")'));
  await page.click('.summary-tabs .segment-key:has-text("Archive extraction")');
  await page.click('button:has-text("Save to archive")');
  await page.waitForSelector('.status-banner.sage');
  check('commit payload has only Extraction keys', commitBody && Object.keys(commitBody).sort().join(',') === 'baseline_era_refs,era_proposals,moments,summary',
    Object.keys(commitBody || {}).join(','));
  check('commit moment keys', commitBody && Object.keys(commitBody.moments[0]).sort().join(',') ===
    'anchors,arc_refs,body,date_text,era_refs,is_turning_point,people,places,tags,title,year_end,year_start');
  await page.click('.summary-tabs .segment-key:has-text("Raw transcript")');
  check('committed transcript is read-only', await page.$eval('.transcript-turn textarea', (el) => el.readOnly));
  const idbAfter = await idbDump(page);
  check('recovery cleared after save', idbAfter.meta.length === 0 && idbAfter.turns.length === 0);

  // Failed extraction: one retry action, not two
  await page.evaluate((id) => window.__vm().openSummary(id), FAILED_ID);
  await page.waitForSelector('text=Extraction needs attention');
  const retryButtons = await page.$$eval('button', (els) => els.filter((el) =>
    /Retry extraction|Extract session/.test(el.textContent) && el.offsetParent).length);
  check('failed extraction shows a single retry action', retryButtons === 1, `visible=${retryButtons}`);

  // ------------------------------------------------------ record flow
  await page.click('.icon-button[aria-label="Close summary"]');
  check('Record is hidden from the phone dock', !(await page.isVisible('.mobile-dock button:has-text("Record")')));
  await page.evaluate(() => window.__vm().setView('record'));
  await page.waitForSelector('.focus-picker');
  check('record lobby shows no suggestions but keeps its intro and trust strip',
    !(await page.$('.suggestion-card')) && Boolean(await page.$('.focus-picker-intro')) && Boolean(await page.$('.trust-strip')));
  check('record lobby CTA', (await page.textContent('.focus-start .btn-hero')).includes('Start recording'));
  await page.fill('.topic-config input', 'The first car');
  await page.click('.focus-start .btn-hero');
  await page.waitForSelector('.capture-shell');
  await page.waitForFunction(() => window.__ws.length === 3 && window.__ws[2].readyState === 1);
  await wait(600);
  const aai = await page.evaluate(() => ({ url: window.__ws[2].url, frames: window.__ws[2].binaryFrames, bytes: window.__ws[2].lastBinaryBytes }));
  check('AAI url carries token', aai.url.includes('token=aai-temp') && aai.url.includes('speech_model=u3-rt-pro'));
  check('binary 50 ms PCM frames streaming', aai.frames > 0 && aai.bytes === 1600, `frames=${aai.frames} bytes=${aai.bytes}`);
  const prepRecord = log.find((e) => e.path === '/v1/sessions/prepare-record');
  check('prepare-record body carries topic', prepRecord.body.topic_directive === 'The first car');
  await page.evaluate(() => {
    const ws = window.__ws[2];
    ws.serverSend({ type: 'Turn', turn_order: 0, end_of_turn: false, transcript: 'it was a red' });
    ws.serverSend({ type: 'Turn', turn_order: 0, end_of_turn: true, turn_is_formatted: false, transcript: 'it was a red commodore' });
    ws.serverSend({ type: 'Turn', turn_order: 0, end_of_turn: true, turn_is_formatted: true, transcript: 'It was a red Commodore.' });
    ws.serverSend({ type: 'Turn', turn_order: 1, end_of_turn: false, transcript: 'bought it from' });
  });
  await wait(100);
  check('formatted final replaces unformatted (one turn)', (await page.$$('.caption-turn.user:not(.caption-partial)')).length === 1 &&
    (await page.textContent('.caption-panel')).includes('It was a red Commodore.'));
  await fitsViewport(page, '10-record');
  await page.screenshot({ path: `${SHOTS}/10-record.png` });

  // Backgrounded mid-sentence: the saved partial is replaced by its final
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await wait(50);
  check('pagehide sends ForceEndpoint', await page.evaluate(() => window.__ws[2].sent.some((m) => m.type === 'ForceEndpoint')));
  await page.evaluate(() => window.__ws[2].serverSend({ type: 'Turn', turn_order: 1, end_of_turn: true, turn_is_formatted: true, transcript: 'Bought it from Dad.' }));
  await wait(100);
  await page.click('button:has-text("Finish & save")');
  await page.waitForSelector('text=SESSION PROOFING', { timeout: 15000 });
  const terminate = await page.evaluate(() => window.__ws[2].sent.map((m) => m.type));
  check('ForceEndpoint + Terminate sent', terminate.includes('ForceEndpoint') && terminate.includes('Terminate'));
  const finishRecord = log.filter((e) => e.path === '/v1/sessions/finish').pop();
  check('record: no duplicate after pagehide, post-terminate final kept', finishRecord.body.mode === 'record' &&
    finishRecord.body.transcript.map((t) => t.text).join('|') === 'It was a red Commodore.|Bought it from Dad.|last words before the end',
    finishRecord.body.transcript.map((t) => t.text).join('|'));

  // -------------------------- Memory Map's Talk with Rubi opens the Live lobby
  await page.click('.icon-button[aria-label="Close summary"]');
  await page.click('.mobile-dock button:has-text("Story")');
  await page.click('.memory-map button:has-text("Talk with Rubi")');
  await page.waitForSelector('.focus-picker');
  check('Memory Map Talk with Rubi opens the Live lobby, open-ended by default',
    (await page.textContent('.focus-start .btn-hero')).includes('Start open-ended with Rubi'));
  await page.click('.focus-start .btn-hero');
  await page.waitForFunction(() => window.__ws.length === 4 && window.__ws[3].sent.some((m) => m.type === 'response.create'));
  const heroPrep = log.filter((e) => e.path === '/v1/sessions/prepare-live').pop();
  check('nothing chosen starts open-ended', heroPrep.body.open_ended === true && heroPrep.body.era_id === null &&
    heroPrep.body.topic_directive === '', JSON.stringify(heroPrep.body));
  const finishesBefore = log.filter((e) => e.path === '/v1/sessions/finish').length;
  await page.click('button:has-text("Finish & save")');
  await page.waitForSelector('.focus-picker');
  check('nothing said: nothing saved', log.filter((e) => e.path === '/v1/sessions/finish').length === finishesBefore);

  // ------------------------------------------------- recovery on reload
  await page.click('.focus-start .btn-hero');
  await page.waitForFunction(() => window.__ws.length === 5 && window.__ws[4].sent.some((m) => m.type === 'response.create'));
  const openEnded = log.filter((e) => e.path === '/v1/sessions/prepare-live').pop();
  check('open-ended start', openEnded.body.open_ended === true && openEnded.body.topic_directive === '' && openEnded.body.era_id === null);
  await page.evaluate(() => {
    window.__ws[4].serverSend({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'z1', transcript: 'Something I never want to lose.' });
  });
  await wait(400);
  await page.reload();
  await page.waitForSelector('.recovery-banner');
  check('recovery banner after reload', (await page.textContent('.recovery-banner')).includes('1 unsaved turn preserved'));
  await fitsViewport(page, '11-recovery');
  await page.screenshot({ path: `${SHOTS}/11-recovery.png` });
  await page.click('.recovery-banner button:has-text("Save transcript")');
  await page.waitForSelector('text=SESSION PROOFING', { timeout: 10000 });
  const recoveredFinish = log.filter((e) => e.path === '/v1/sessions/finish').pop();
  check('recovered session saved', recoveredFinish.body.transcript[0].text === 'Something I never want to lose.');

  // ------------------------------------------------- access denied
  const denied = await context.newPage();
  await denied.goto(`${ORIGIN}/index.html`);
  await denied.waitForSelector('.splash-error');
  check('missing token -> private archive message', (await denied.textContent('.splash-error')).includes('private'));
  await denied.close();

  // ------------------------------------- recovery storage unavailable
  const noIdb = await context.newPage();
  await noIdb.addInitScript(() => {
    indexedDB.open = () => { throw new DOMException('IndexedDB disabled for this test', 'InvalidStateError'); };
  });
  await noIdb.goto(BASE);
  await noIdb.waitForSelector('.page-heading h1');
  await noIdb.evaluate(() => window.__vm().setView('record'));
  await noIdb.click('.focus-start .btn-hero');
  await noIdb.waitForSelector('.capture-shell');
  await noIdb.waitForSelector('.toast:has-text("Local recovery is unavailable")', { timeout: 4000 }).catch(() => null);
  const warnings = await noIdb.$$eval('.toast', (els) => els.filter((el) => el.textContent.includes('Local recovery is unavailable')).length);
  check('owner is told once when local recovery is unavailable', warnings === 1, `toasts=${warnings}`);
  await noIdb.close();

  // desktop
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.click('.icon-button[aria-label="Close summary"]');
  await fitsViewport(page, '12-desktop-home');
  await page.screenshot({ path: `${SHOTS}/12-desktop-home.png` });

  console.log('\nconsole errors:', errors.length ? errors : 'none');
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  await browser.close();
  server.close();
  process.exit(failed.length || errors.length ? 1 : 0);
})().catch((error) => {
  console.error(error);
  console.log('console errors:', errors);
  process.exit(2);
});
