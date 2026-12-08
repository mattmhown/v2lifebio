/*
 * GrokLive unit checks (no browser, no network).
 *
 * run.js drives the whole app through a scripted socket; this file pins the
 * driver rules that are hard to reach from the UI: the mic is never held
 * while Rubi is silent, Interrupt during a tool call hands the floor back,
 * Finish endpoints the owner's last words, and a turn keeps the place it
 * was spoken in. One PASS/FAIL line per check; exit 0 means all passed.
 *
 *   node tests/e2e/driver.js
 */

let failures = 0;

function check(label, ok, detail = '') {
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeWS {
  constructor(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    this.readyState = 1;
    this.sent = [];
    this.listeners = {};
    FakeWS.last = this;
  }

  addEventListener(type, fn) {
    (this.listeners[type] = this.listeners[type] || []).push(fn);
  }

  emit(type, event) {
    for (const fn of this.listeners[type] || []) fn(event);
  }

  send(data) {
    this.sent.push(JSON.parse(data));
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', {});
  }

  serverSend(payload) {
    this.emit('message', { data: JSON.stringify(payload) });
  }

  types() {
    return this.sent.map((message) => message.type);
  }
}
FakeWS.CONNECTING = 0;
FakeWS.OPEN = 1;
FakeWS.CLOSING = 2;
FakeWS.CLOSED = 3;

globalThis.WebSocket = FakeWS;

const { GrokLive } = await import('../../frontend/js/grok-live.js');

/** The mic, reduced to the one thing the driver does with it. */
function fakeCapture() {
  return {
    context: null,
    state: 'held',
    holds: 0,
    opens: 0,
    hold() { this.state = 'held'; this.holds += 1; },
    open() { this.state = 'open'; this.opens += 1; },
  };
}

async function connect({ keyterms, handlers = {} } = {}) {
  const capture = fakeCapture();
  const turns = [];
  let seq = 0;

  const live = new GrokLive({
    prep: {
      model: 'grok-voice-3.0',
      token: 'tok',
      instructions: 'You are Rubi.',
      voice: 'Eve',
      tools: [],
      keyterms,
    },
    capture,
    handlers: {
      onTurnBegin: () => seq++,
      onUserFinal: (text, info = {}) => turns.push({ speaker: 'user', text, seq: info.seq }),
      onAssistantFinal: (text, info = {}) => turns.push({ speaker: 'assistant', text, seq: info.seq }),
      ...handlers,
    },
  });

  const opened = live.connect();
  const ws = FakeWS.last;
  ws.emit('open');
  ws.serverSend({ type: 'session.updated' });
  await opened;

  return { live, ws, capture, turns };
}

/* ------------------------------------------- M8: glossary key terms */

{
  const { ws } = await connect({ keyterms: ['Mooroolbark', 'Chirnside Park'] });
  const update = ws.sent[0];
  check('session.update sends the glossary keyterms',
    JSON.stringify(update.session.audio.input.transcription) ===
      '{"keyterms":["Mooroolbark","Chirnside Park"]}',
    JSON.stringify(update.session.audio.input.transcription));
}

{
  const { ws } = await connect({ keyterms: [] });
  check('an empty glossary sends no keyterms key',
    JSON.stringify(ws.sent[0].session.audio.input.transcription) === '{}');
}

/* ------------------------- M9: never muted while Rubi says nothing */

{
  const { live, ws, capture } = await connect();
  ws.readyState = 3;
  live.requestResponse();
  check('a response that could not be sent does not hold the mic',
    capture.state === 'open' && live.requested === false);
}

{
  const { live, capture } = await connect();
  live.start({ greet: true });
  check('the mic is held while the greeting is requested', capture.state === 'held');
  await wait(6300); // RESPONSE_START_TIMEOUT_MS + a margin
  check('the mic reopens when response.created never arrives',
    capture.state === 'open' && live.requested === false);
  live.close();
}

/* ------------------- M10: Interrupt during a tool call releases the floor */

{
  let resolveTool;
  const { live, ws, capture } = await connect({
    handlers: { onToolCall: () => new Promise((resolve) => { resolveTool = resolve; }) },
  });

  live.start({ greet: true });
  ws.serverSend({ type: 'response.created', response: { id: 'r1' } });
  ws.serverSend({
    type: 'response.function_call_arguments.done',
    response_id: 'r1',
    call_id: 'call_1',
    arguments: '{"topic":"the creek"}',
  });
  ws.serverSend({ type: 'response.done', response: { id: 'r1' } });
  await wait(20);
  check('the mic is held while the archive is being read', capture.state === 'held');

  const createsBefore = ws.types().filter((type) => type === 'response.create').length;
  live.interrupt();
  check('interrupt hands the floor back at once', capture.state === 'open');

  resolveTool('DOSSIER: the creek.');
  await wait(40);

  const outputs = ws.sent.filter(
    (message) => message.item && message.item.type === 'function_call_output',
  );
  check('the interrupted tool call is still answered',
    outputs.length === 1 && outputs[0].item.call_id === 'call_1');
  check('no reply is requested after an interrupt',
    ws.types().filter((type) => type === 'response.create').length === createsBefore);
  check('the mic stays open after the tool call lands', capture.state === 'open');
  live.close();
}

/* ---------------- M11: Finish endpoints the owner's last words */

{
  const { live, ws, turns } = await connect();
  live.start({ greet: false });
  live.sendAudio(new Int16Array(400));

  const drained = live.drain(1500);
  await wait(20);
  check('finish commits the input buffer',
    ws.types().includes('input_audio_buffer.commit'));

  ws.serverSend({
    type: 'conversation.item.input_audio_transcription.completed',
    item_id: 'u1',
    transcript: 'And that was the last thing I said.',
  });
  const started = Date.now();
  await drained;
  check('finish stops waiting as soon as the words arrive',
    Date.now() - started < 400 && turns.length === 1,
    `${Date.now() - started}ms, ${turns.length} turn(s)`);
  live.close();
}

{
  const { live, ws } = await connect();
  live.start({ greet: false });
  await live.drain(200);
  check('nothing said means nothing to commit',
    !ws.types().includes('input_audio_buffer.commit'));
  live.close();
}

/* ------------------- M12: a turn keeps the place it was spoken in */

{
  const { live, ws, turns } = await connect();
  live.start({ greet: false });

  ws.serverSend({ type: 'input_audio_buffer.speech_started' });
  ws.serverSend({
    type: 'conversation.item.input_audio_transcription.updated',
    item_id: 'u1',
    transcript: 'Dad drove us in',
  });
  ws.serverSend({ type: 'response.created', response: { id: 'r2' } });
  ws.serverSend({
    type: 'response.output_audio_transcript.done',
    response_id: 'r2',
    transcript: 'The old Holden?',
  });
  ws.serverSend({ type: 'response.done', response: { id: 'r2' } });
  ws.serverSend({
    type: 'conversation.item.input_audio_transcription.completed',
    item_id: 'u1',
    transcript: 'Dad drove us in the old Holden.',
  });
  await wait(20);

  const user = turns.find((turn) => turn.speaker === 'user');
  const assistant = turns.find((turn) => turn.speaker === 'assistant');
  check('the user turn carries the earlier slot even though it landed later',
    user && assistant && user.seq < assistant.seq,
    `user=${user && user.seq} assistant=${assistant && assistant.seq}`);
  live.close();
}

console.log(`\n${failures === 0 ? 'all driver checks passed' : `${failures} driver check(s) failed`}`);
process.exit(failures === 0 ? 0 : 1);
