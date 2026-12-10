/*
 * GrokLive unit checks (no browser, no network).
 *
 * run.js drives the whole app through a scripted socket; this file pins the
 * driver rules that are hard to reach from the UI: the mic is never held
 * for Rubi (full duplex), a cut-off reply keeps only the words before he
 * spoke, a tool call landing while Grok replies asks for no second reply,
 * Finish waits only for an open sentence and commits nothing, and every
 * turn keeps the place it was spoken in. One PASS/FAIL line per check; exit 0 means all passed.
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
      onAssistantFinal: (text, info = {}) => turns.push({ speaker: 'assistant', text, seq: info.seq, stopped: info.stopped }),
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

/* ------------------- M8: session.update (VAD silence, transcription) */

{
  const { ws } = await connect({ keyterms: ['Mooroolbark', 'Chirnside Park'] });
  const update = ws.sent[0];
  check('session.update sends grok-transcribe with the glossary keyterms',
    JSON.stringify(update.session.audio.input.transcription) ===
      '{"model":"grok-transcribe","keyterms":["Mooroolbark","Chirnside Park"]}',
    JSON.stringify(update.session.audio.input.transcription));
  check('server VAD carries the end-of-turn silence',
    update.session.turn_detection.type === 'server_vad' &&
      update.session.turn_detection.silence_duration_ms === 1200,
    JSON.stringify(update.session.turn_detection));
}

{
  const { ws } = await connect({ keyterms: [] });
  check('an empty glossary sends no keyterms key',
    JSON.stringify(ws.sent[0].session.audio.input.transcription) === '{"model":"grok-transcribe"}');
}

/* -------------------- M9: full duplex, the mic is never held for Rubi */

{
  const { live, ws, capture } = await connect();
  live.start({ greet: true });
  check('the mic opens with the greeting request', capture.state === 'open' &&
    ws.types().includes('response.create'));
  ws.serverSend({ type: 'response.created', response: { id: 'r1' } });
  ws.serverSend({ type: 'response.output_audio_transcript.delta', response_id: 'r1', delta: 'Hello' });
  check('the mic stays open while Rubi speaks', capture.state === 'open' && capture.holds === 0);
  live.close();
  check('only close holds the mic', capture.holds === 1);
}

/* ------------------- M10: talking over Rubi, and the tool call */

{
  const { live, ws, turns } = await connect();
  live.start({ greet: false });
  ws.serverSend({ type: 'response.created', response: { id: 'r1' } });
  ws.serverSend({ type: 'response.output_audio_transcript.delta', response_id: 'r1', delta: 'I see you mentioned' });
  ws.serverSend({ type: 'input_audio_buffer.speech_started', item_id: 'u1' });
  ws.serverSend({ type: 'response.output_audio_transcript.delta', response_id: 'r1', delta: ' LATE WORDS' });
  ws.serverSend({ type: 'response.output_audio_transcript.done', response_id: 'r1', transcript: 'I see you mentioned LATE WORDS' });
  ws.serverSend({ type: 'response.done', response: { id: 'r1', status: 'cancelled' } });
  const rubi = turns.find((turn) => turn.speaker === 'assistant');
  check('a cut-off reply keeps only the words before he spoke, marked stopped',
    rubi && rubi.text === 'I see you mentioned' && rubi.stopped === true, JSON.stringify(rubi));
  check('the client never cancels or commits',
    !ws.types().includes('response.cancel') && !ws.types().includes('input_audio_buffer.commit'));
  live.close();
}

{
  let resolveTool;
  const { live, ws, capture } = await connect({
    handlers: { onToolCall: () => new Promise((resolve) => { resolveTool = resolve; }) },
  });
  live.start({ greet: false });
  ws.serverSend({ type: 'response.created', response: { id: 'r1' } });
  ws.serverSend({
    type: 'response.function_call_arguments.done',
    response_id: 'r1',
    call_id: 'call_1',
    arguments: '{"topic":"the creek"}',
  });
  ws.serverSend({ type: 'response.done', response: { id: 'r1' } });
  check('the mic stays open while the archive is read', capture.state === 'open' && capture.holds === 0);
  await wait(0);
  resolveTool('DOSSIER: the creek.');
  await wait(20);
  const tail = ws.sent.slice(-2);
  check('function_call_output, then one response.create',
    tail[0].item?.type === 'function_call_output' && tail[0].item.call_id === 'call_1' &&
      tail[1].type === 'response.create');
  live.close();
}

{
  let resolveTool;
  const { live, ws } = await connect({
    handlers: { onToolCall: () => new Promise((resolve) => { resolveTool = resolve; }) },
  });
  live.start({ greet: false });
  ws.serverSend({ type: 'response.created', response: { id: 'r1' } });
  ws.serverSend({
    type: 'response.function_call_arguments.done',
    response_id: 'r1',
    call_id: 'call_1',
    arguments: '{"topic":"the creek"}',
  });
  ws.serverSend({ type: 'response.done', response: { id: 'r1' } });
  // He speaks during the lookup and Grok starts answering him.
  ws.serverSend({ type: 'input_audio_buffer.speech_started', item_id: 'u1' });
  ws.serverSend({ type: 'response.created', response: { id: 'r2' } });
  const before = ws.sent.length;
  await wait(0);
  resolveTool('DOSSIER: the creek.');
  await wait(20);
  const after = ws.sent.slice(before).map((message) => message.type);
  check('a tool call landing while Grok replies is answered, with no second reply',
    after.length === 1 && after[0] === 'conversation.item.create', after.join(','));
  live.close();
}

/* ------------------------------- M11: Finish and the 30-second note */

{
  const { live, ws, turns } = await connect();
  live.start({ greet: false });
  ws.serverSend({ type: 'input_audio_buffer.speech_started', item_id: 'u1' });

  const drained = live.drain(1500);
  await wait(20);
  check('finish sends no buffer commit', !ws.types().includes('input_audio_buffer.commit'));

  ws.serverSend({
    type: 'conversation.item.input_audio_transcription.completed',
    item_id: 'u1',
    transcript: 'And that was the last thing I said.',
  });
  const started = Date.now();
  await drained;
  check('finish stops waiting as soon as his words arrive',
    Date.now() - started < 400 && turns.length === 1,
    `${Date.now() - started}ms, ${turns.length} turn(s)`);
  live.close();
}

{
  const { live } = await connect();
  live.start({ greet: false });
  const started = Date.now();
  await live.drain(1500);
  check('finish does not wait when he is not mid-sentence', Date.now() - started < 100,
    `${Date.now() - started}ms`);
  live.close();
}

{
  let dropped = false;
  const { live, ws } = await connect({ handlers: { onDrop: () => { dropped = true; } } });
  live.start({ greet: false });
  live.note('About 30 seconds left.');
  const note = ws.sent[ws.sent.length - 1];
  check('the wrap-up note is a system item and asks for no reply',
    note.type === 'conversation.item.create' && note.item.role === 'system' &&
      !ws.sent.slice(1).some((message) => message.type === 'response.create'));
  live.close();
  check('Finish closes the socket without reporting a drop', !dropped && ws.readyState === 3);
}

/* ------------------- M12: a turn keeps the place it was spoken in */

{
  const { live, ws, turns } = await connect();
  live.start({ greet: false });

  ws.serverSend({ type: 'input_audio_buffer.speech_started', item_id: 'u1' });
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

{
  const { live, ws, turns } = await connect();
  live.start({ greet: false });
  ws.serverSend({ type: 'input_audio_buffer.speech_started', item_id: 'u1' });
  ws.serverSend({ type: 'input_audio_buffer.speech_started', item_id: 'u2' });
  ws.serverSend({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u2', transcript: 'Second.' });
  ws.serverSend({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u1', transcript: 'First.' });
  const first = turns.find((turn) => turn.text === 'First.');
  const second = turns.find((turn) => turn.text === 'Second.');
  check('each utterance keeps its own slot, whatever order the finals land in',
    first && second && first.seq < second.seq, `first=${first && first.seq} second=${second && second.seq}`);
  live.close();
}

console.log(`\n${failures === 0 ? 'all driver checks passed' : `${failures} driver check(s) failed`}`);
process.exit(failures === 0 ? 0 : 1);
