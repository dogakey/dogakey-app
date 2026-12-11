'use strict';
// Unit tests for src/guard/diag.js, waitingforkey in src/guard/player-guard.js, and sanitizeDiag/attachMediaDiag in src/main.js.
// Usage: node test/diag-unit.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const DIAG_SRC = fs.readFileSync(path.join(ROOT, 'src', 'guard', 'diag.js'), 'utf8');
const MAIN_SRC = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
const GUARD_SRC = fs.readFileSync(path.join(ROOT, 'src', 'guard', 'player-guard.js'), 'utf8');

function pickFn(src, name) {
  const i = src.indexOf(`function ${name}(`);
  if (i < 0) throw new Error('missing ' + name);
  const end = src.indexOf('\n}', i);
  if (end < 0) throw new Error('unbalanced ' + name);
  return src.slice(i, end + 2);
}

const { sanitizeDiag, attachMediaDiag } = new Function(`${pickFn(MAIN_SRC, 'sanitizeDiag')}\n${pickFn(MAIN_SRC, 'attachMediaDiag')}\nreturn { sanitizeDiag, attachMediaDiag };`)();

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('PASS', name);
}

// 1. Virtual clock test: 10s sampling (max 60), 15m summary (<=1 line per 15m), 300 sbLog cap, wrapper pass-through + exceptions
test('diag.js SourceBuffer wrapper, exceptions, 300 cap, 10s samples (60 cap), 15m summary (<=1/15m)', () => {
  let vnow = Date.parse('2026-11-28T12:00:00Z');
  const timers = []; let tid = 0;
  class FDate extends Date { constructor(...a) { if (a.length) super(...a); else super(vnow); } static now() { return vnow; } }
  const infoLogs = [];
  const fakeRanges = [[0, 10]];
  const mkBuffered = () => ({ length: fakeRanges.length, start: (i) => fakeRanges[i][0], end: (i) => fakeRanges[i][1] });
  const fakeAudio = {
    id: 'apple-music-player',
    currentSrc: 'blob:https://music.apple.com/abc',
    currentTime: 5.25,
    readyState: 4,
    webkitAudioDecodedByteCount: 123456,
    get buffered() { return mkBuffered(); },
  };
  class FakeSourceBuffer {
    constructor() { this.calls = []; }
    get buffered() { return mkBuffered(); }
    appendBuffer(buf) {
      if (buf === 'quota') { const e = new Error('quota'); e.name = 'QuotaExceededError'; throw e; }
      this.calls.push(['append', buf.byteLength]);
      fakeRanges[0][1] += 1;
      return 'ok-append';
    }
    remove(s, e) {
      if (s > e) { const err = new Error('range'); err.name = 'TypeError'; throw err; }
      this.calls.push(['remove', s, e]);
      fakeRanges[0][0] = e;
      return 'ok-remove';
    }
    abort() {
      this.calls.push(['abort']);
      return 'ok-abort';
    }
  }
  const ctx = {
    Date: FDate,
    performance: { now: () => vnow - Date.parse('2026-11-28T12:00:00Z') },
    SourceBuffer: FakeSourceBuffer,
    document: { getElementById: (id) => (id === 'apple-music-player' ? fakeAudio : null), querySelectorAll: () => [fakeAudio] },
    console: { info: (...a) => infoLogs.push(a.join(' ')), warn() {}, error() {} },
    setInterval: (fn, ms) => { timers.push({ id: ++tid, at: vnow + ms, fn, every: ms }); return tid; },
    clearInterval: () => {},
    Number, String, Array, Object, Math, JSON, Error,
  };
  ctx.window = ctx;
  ctx.top = ctx;
  vm.createContext(ctx);
  vm.runInContext(DIAG_SRC, ctx);

  const sb = new FakeSourceBuffer();
  assert.strictEqual(sb.appendBuffer(new Uint8Array(4096)), 'ok-append');
  assert.strictEqual(sb.remove(0, 2.5), 'ok-remove');
  assert.strictEqual(sb.abort(), 'ok-abort');

  let caught = null;
  try { sb.appendBuffer('quota'); } catch (e) { caught = e; }
  assert.ok(caught && caught.name === 'QuotaExceededError', 'append exception rethrown unchanged');

  let caughtRem = null;
  try { sb.remove(10, 5); } catch (e) { caughtRem = e; }
  assert.ok(caughtRem && caughtRem.name === 'TypeError', 'remove exception rethrown unchanged');

  // Fill beyond 300
  for (let i = 0; i < 310; i++) sb.appendBuffer(new Uint8Array(100));
  assert.strictEqual(ctx.window.__dogakeyDiag.sbLog.length, 300, 'sbLog capped at 300');
  assert.strictEqual(ctx.window.__dogakeyDiag.counts.append, 312);
  assert.strictEqual(ctx.window.__dogakeyDiag.counts.remove, 2);
  assert.strictEqual(ctx.window.__dogakeyDiag.counts.abort, 1);
  assert.strictEqual(ctx.window.__dogakeyDiag.counts.err, 2);

  // Advance 45 virtual minutes (+1ms) in normal playback
  const end = vnow + 45 * 60 * 1000 + 1;
  while (vnow < end) {
    const next = timers.reduce((a, t) => (!a || t.at < a.at ? t : a), null);
    if (!next || next.at > end) { vnow = end; break; }
    vnow = next.at;
    next.at += next.every;
    next.fn();
  }
  assert.strictEqual(ctx.window.__dogakeyDiag.samples.length, 60, 'samples capped at 60');
  const summaries = infoLogs.filter((l) => l.includes('[dogakey] diag-summary'));
  assert.strictEqual(summaries.length, 3, 'exactly 3 summary lines in 45 min (1 per 15 min)');
  // The two exceptions thrown above (append quota, remove range) each produce one diag-sb-err detail line.
  const sbErr = infoLogs.filter((l) => l.includes('[dogakey] diag-sb-err'));
  assert.strictEqual(sbErr.length, 2, 'one diag-sb-err line per distinct failing operation here');
  assert.strictEqual(infoLogs.length - sbErr.length, 3, 'no other diag lines during normal playback');
});

// 2. Sanitization test (Criterion 5)
test('sanitizeDiag strips tokens, cookies, query strings, JWTs, license blobs', () => {
  const dirty = [
    'url=https://aod.itunes.apple.com/stream.m3u8?token=SECRET_TOK_123&key=999#frag',
    'authorization: Bearer SUPER_SECRET_BEARER_TOKEN',
    'music-user-token=MUT_SECRET_XYZ cookie: sid=COOKIE_SECRET_999',
    'license=LICENSE_PAYLOAD_SECRET',
    'jwt=eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
    'blob=' + 'A'.repeat(80) + '==',
  ].join(' ');
  const cleaned = sanitizeDiag(dirty);
  for (const forbidden of ['SECRET_TOK_123', 'key=999', 'SUPER_SECRET_BEARER_TOKEN', 'MUT_SECRET_XYZ', 'COOKIE_SECRET_999', 'LICENSE_PAYLOAD_SECRET', 'eyJhbGciOiJSUzI1NiIs', 'A'.repeat(64)]) {
    assert.ok(!cleaned.includes(forbidden), `must not contain ${forbidden}, got: ${cleaned}`);
  }
});

// 3. attachMediaDiag ring buffer (100 cap) + flush
test('attachMediaDiag buffers last 100 Media events/errors and flushes sanitized diag-media lines', () => {
  const listeners = {};
  const cmds = [];
  const wc = {
    debugger: {
      sendCommand: async (m, p) => { cmds.push([m, p]); return {}; },
      on: (ev, fn) => { listeners[ev] = fn; },
    },
  };
  const written = [];
  const flush = attachMediaDiag(wc, '/*diag*/', (line) => written.push(line));
  assert.ok(cmds.some((c) => c[0] === 'Page.enable'));
  assert.ok(cmds.some((c) => c[0] === 'Page.addScriptToEvaluateOnNewDocument'));
  assert.ok(cmds.some((c) => c[0] === 'Media.enable'));

  // Emit 120 events + 1 error with secret query string
  for (let i = 0; i < 120; i++) {
    listeners.message({}, 'Media.playerEventsAdded', {
      playerId: 'player-00001234',
      events: [{ timestamp: i, value: `{"event":"kPlay","n":${i},"url":"https://x.apple.com/a?token=TOPSECRET_${i}"}` }],
    });
  }
  listeners.message({}, 'Media.playerErrorsRaised', {
    playerId: 'player-00001234',
    errors: [{ errorType: 'pipeline_error', code: 3, data: { detail: 'cookie=MYCOOKIE' } }],
  });
  assert.strictEqual(written.length, 0, 'nothing written before flush');
  flush();
  assert.ok(written.length >= 13, 'chunked flush writes all 100 entries');
  const joined = written.join('\n');
  assert.ok(joined.includes('100/100]'), 'capped at 100 entries');
  assert.ok(!joined.includes('TOPSECRET_'), 'query token stripped');
  assert.ok(!joined.includes('MYCOOKIE'), 'cookie stripped');
  assert.ok(joined.includes('pipeline_error'), 'error recorded');
});

// 4. waitingforkey present in player-guard.js
test('player-guard.js includes waitingforkey in media event list', () => {
  assert.ok(GUARD_SRC.includes("'waitingforkey'"), 'waitingforkey in watchMedia list');
});

// 5. video/* SourceBuffer exclusion via MediaSource.addSourceBuffer + audio/* recording
test('diag.js excludes video/* SourceBuffer ops while passing through unchanged, and records audio/*', () => {
  const infoLogs = [];
  const fakeRanges = [[0, 5]];
  const mkBuffered = () => ({ length: fakeRanges.length, start: (i) => fakeRanges[i][0], end: (i) => fakeRanges[i][1] });
  class FakeSourceBuffer {
    constructor() { this.calls = []; }
    get buffered() { return mkBuffered(); }
    appendBuffer(buf) {
      if (buf === 'boom') { const e = new Error('boom'); e.name = 'InvalidStateError'; throw e; }
      this.calls.push(['append', buf.byteLength]);
      return 'appended';
    }
    remove(s, e) { this.calls.push(['remove', s, e]); return 'removed'; }
    abort() { this.calls.push(['abort']); return 'aborted'; }
  }
  class FakeMediaSource {
    addSourceBuffer(mime) {
      const sb = new FakeSourceBuffer();
      sb._mime = mime;
      return sb;
    }
  }
  const fakeAudio = { id: 'apple-music-player', currentTime: 3.5, readyState: 4, paused: false, seeking: false, get buffered() { return mkBuffered(); } };
  const ctx = {
    Date,
    performance: { now: () => 1000 },
    SourceBuffer: FakeSourceBuffer,
    MediaSource: FakeMediaSource,
    WeakMap,
    document: { getElementById: (id) => (id === 'apple-music-player' ? fakeAudio : null), querySelectorAll: () => [fakeAudio] },
    console: { info: (...a) => infoLogs.push(a.join(' ')), warn() {}, error() {} },
    setInterval: () => 1,
    clearInterval: () => {},
    Number, String, Array, Object, Math, JSON, Error,
  };
  ctx.window = ctx; ctx.top = ctx;
  vm.createContext(ctx);
  vm.runInContext(DIAG_SRC, ctx);

  const ms = new FakeMediaSource();
  const vsb = ms.addSourceBuffer('video/mp4; codecs="avc1.64001f"');
  assert.strictEqual(vsb.appendBuffer(new Uint8Array(2048)), 'appended');
  assert.strictEqual(vsb.remove(0, 1), 'removed');
  assert.strictEqual(vsb.abort(), 'aborted');
  let vErr = null;
  try { vsb.appendBuffer('boom'); } catch (e) { vErr = e.name; }
  assert.strictEqual(vErr, 'InvalidStateError', 'video SB exception rethrown unchanged');
  assert.strictEqual(ctx.window.__dogakeyDiag.sbLog.length, 0, 'video SB excluded from sbLog');
  assert.strictEqual(ctx.window.__dogakeyDiag.counts.append, 0, 'video SB excluded from append count');
  assert.strictEqual(ctx.window.__dogakeyDiag.counts.remove, 0, 'video SB excluded from remove count');
  assert.strictEqual(ctx.window.__dogakeyDiag.counts.abort, 0, 'video SB excluded from abort count');
  assert.strictEqual(ctx.window.__dogakeyDiag.counts.err, 0, 'video SB excluded from err count');
  assert.strictEqual(ctx.window.__dogakeyDiag.counts.videoSkipped, 4, 'video SB ops counted separately');

  const asb = ms.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  assert.strictEqual(asb.appendBuffer(new Uint8Array(1024)), 'appended');
  assert.strictEqual(ctx.window.__dogakeyDiag.counts.append, 1);
  assert.strictEqual(ctx.window.__dogakeyDiag.sbLog.length, 1);
  assert.strictEqual(ctx.window.__dogakeyDiag.sbLog[0].mime, 'audio/mp4');
});

// 6. No #apple-music-player (only blob: video) -> 0 lines on dump/summary/sample; waiting filter vs clock-frozen
test('diag.js ignores pages without #apple-music-player and filters waiting dumps (t>=1, rs<=2, !paused, !seeking)', () => {
  let vnow = Date.parse('2026-11-28T12:00:00Z');
  class FDate extends Date { constructor(...a) { if (a.length) super(...a); else super(vnow); } static now() { return vnow; } }
  const infoLogs = [];
  const mkBuffered = () => ({ length: 1, start: () => 0, end: () => 10 });
  const fakeVideo = { id: 'card-video', currentSrc: 'blob:https://music.apple.com/vid', currentTime: 5, readyState: 1, paused: false, seeking: false, get buffered() { return mkBuffered(); } };
  let playerEl = null;
  const ctx = {
    Date: FDate,
    performance: { now: () => 2000 },
    WeakMap,
    document: {
      getElementById: (id) => (id === 'apple-music-player' ? playerEl : null),
      querySelectorAll: () => (playerEl ? [fakeVideo, playerEl] : [fakeVideo]),
    },
    console: { info: (...a) => infoLogs.push(a.join(' ')), warn() {}, error() {} },
    setInterval: () => 1,
    clearInterval: () => {},
    Number, String, Array, Object, Math, JSON, Error,
  };
  ctx.window = ctx; ctx.top = ctx;
  vm.createContext(ctx);
  vm.runInContext(DIAG_SRC, ctx);

  // Without #apple-music-player: nothing recorded or logged
  ctx.window.__dogakeyDiag.takeSample();
  ctx.window.__dogakeyDiag.emitSummary();
  assert.strictEqual(ctx.window.__dogakeyDiag.dump('waiting'), false);
  assert.strictEqual(ctx.window.__dogakeyDiag.dump('clock-frozen'), false);
  assert.strictEqual(ctx.window.__dogakeyDiag.samples.length, 0);
  assert.strictEqual(infoLogs.length, 0);

  // With #apple-music-player: test waiting filters
  playerEl = { id: 'apple-music-player', currentTime: 0.2, readyState: 1, paused: false, seeking: false, get buffered() { return mkBuffered(); } };
  assert.strictEqual(ctx.window.__dogakeyDiag.dump('waiting'), false, 't<1 suppressed');
  playerEl.currentTime = 5.0; playerEl.paused = true;
  assert.strictEqual(ctx.window.__dogakeyDiag.dump('waiting'), false, 'paused suppressed');
  playerEl.paused = false; playerEl.seeking = true;
  assert.strictEqual(ctx.window.__dogakeyDiag.dump('waiting'), false, 'seeking suppressed');
  playerEl.seeking = false; playerEl.readyState = 3;
  assert.strictEqual(ctx.window.__dogakeyDiag.dump('waiting'), false, 'rs>2 suppressed');
  assert.strictEqual(infoLogs.length, 0, '0 lines written for all filtered waiting cases');

  // Real stall waiting: t>=1, rs<=2, !paused, !seeking -> dumps
  playerEl.readyState = 1;
  assert.strictEqual(ctx.window.__dogakeyDiag.dump('waiting'), true, 'real waiting stall dumps');
  assert.ok(infoLogs.some((l) => l.includes('diag-dump reason=waiting')));

  // clock-frozen dumps even when t<1 and rs=4
  const before = infoLogs.length;
  playerEl.currentTime = 0.2; playerEl.readyState = 4;
  assert.strictEqual(ctx.window.__dogakeyDiag.dump('clock-frozen'), true, 'clock-frozen dumps regardless of waiting filter');
  assert.ok(infoLogs.slice(before).some((l) => l.includes('diag-dump reason=clock-frozen')));
});

// 7. Audio remove clamping, exclusion rules, logging, sanitization, and error isolation
test('diag.js clamps audio remove end to currentTime-2 only when all conditions hold', () => {
  const infoLogs = [];
  let fakeRanges = [[0, 30]];
  const mkBuffered = () => ({ length: fakeRanges.length, start: (i) => fakeRanges[i][0], end: (i) => fakeRanges[i][1] });
  class FakeSourceBuffer {
    constructor() { this.calls = []; }
    get buffered() { return mkBuffered(); }
    remove(s, e) {
      if (arguments.length < 2 || typeof s !== 'number' || typeof e !== 'number' || Number.isNaN(s) || Number.isNaN(e) || s < 0 || e <= s) {
        const err = new Error('invalid remove'); err.name = 'TypeError'; throw err;
      }
      this.calls.push([s, e]);
      return 'ok';
    }
    appendBuffer() { return 'ok'; }
    abort() { return 'ok'; }
  }
  class FakeMediaSource {
    addSourceBuffer(mime) {
      const sb = new FakeSourceBuffer();
      sb._mime = mime;
      return sb;
    }
  }
  let playerEl = {
    id: 'apple-music-player',
    currentTime: 10.0,
    readyState: 4,
    paused: false,
    seeking: false,
    ended: false,
    get buffered() { return mkBuffered(); },
  };
  let throwOnGetEl = false;
  let throwOnDate = false;
  class MaybeBadDate extends Date {
    constructor(...a) {
      if (throwOnDate) throw new Error('diag date boom');
      super(...a);
    }
  }
  const ctx = {
    Date: MaybeBadDate,
    performance: { now: () => 5000 },
    SourceBuffer: FakeSourceBuffer,
    MediaSource: FakeMediaSource,
    WeakMap,
    document: {
      getElementById: (id) => {
        if (throwOnGetEl) throw new Error('getEl boom');
        return id === 'apple-music-player' ? playerEl : null;
      },
    },
    console: { info: (...a) => infoLogs.push(a.join(' ')), warn() {}, error() {} },
    setInterval: () => 1,
    clearInterval: () => {},
    Number, String, Array, Object, Math, JSON, Error,
  };
  ctx.window = ctx; ctx.top = ctx;
  vm.createContext(ctx);
  vm.runInContext(DIAG_SRC, ctx);

  const ms = new FakeMediaSource();
  const asb = ms.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const vsb = ms.addSourceBuffer('video/mp4; codecs="avc1.64001f"');
  const unknownSb = new FakeSourceBuffer();

  // Clamped case: start=0 < 10-2=8 < end=10.5 -> end clamped to 8
  assert.strictEqual(asb.remove(0, 10.5), 'ok');
  assert.deepStrictEqual(asb.calls.pop(), [0, 8]);
  assert.strictEqual(ctx.window.__dogakeyDiag.counts.clamp, 1);

  // Exclusion: start >= currentTime-2 (queue replacement / skip)
  asb.remove(8.0, 15.0);
  assert.deepStrictEqual(asb.calls.pop(), [8.0, 15.0]);
  asb.remove(9.5, 15.0);
  assert.deepStrictEqual(asb.calls.pop(), [9.5, 15.0]);

  // Exclusion: forward cleanup (currentTime < start)
  asb.remove(12.0, 20.0);
  assert.deepStrictEqual(asb.calls.pop(), [12.0, 20.0]);

  // Exclusion: end <= currentTime-2 (already safe)
  asb.remove(0, 8.0);
  assert.deepStrictEqual(asb.calls.pop(), [0, 8.0]);
  asb.remove(0, 5.0);
  assert.deepStrictEqual(asb.calls.pop(), [0, 5.0]);

  // Exclusion: paused, seeking, ended
  playerEl.paused = true;
  asb.remove(0, 10.5);
  assert.deepStrictEqual(asb.calls.pop(), [0, 10.5]);
  playerEl.paused = false;

  playerEl.seeking = true;
  asb.remove(0, 10.5);
  assert.deepStrictEqual(asb.calls.pop(), [0, 10.5]);
  playerEl.seeking = false;

  playerEl.ended = true;
  asb.remove(0, 10.5);
  assert.deepStrictEqual(asb.calls.pop(), [0, 10.5]);
  playerEl.ended = false;

  // Exclusion: currentTime < 2 or non-finite
  playerEl.currentTime = 1.5;
  asb.remove(0, 2.0);
  assert.deepStrictEqual(asb.calls.pop(), [0, 2.0]);
  playerEl.currentTime = NaN;
  asb.remove(0, 10.5);
  assert.deepStrictEqual(asb.calls.pop(), [0, 10.5]);
  playerEl.currentTime = 10.0;

  // Exclusion: video/* and unknown MIME
  vsb.remove(0, 10.5);
  assert.deepStrictEqual(vsb.calls.pop(), [0, 10.5]);
  unknownSb.remove(0, 10.5);
  assert.deepStrictEqual(unknownSb.calls.pop(), [0, 10.5]);

  // Exclusion: invalid arguments still throw identical TypeError
  for (const args of [[-1, 5], [10, 5], [5, 5], [NaN, 10], [0, NaN], ['0', 10], []]) {
    let errName = null;
    try { asb.remove(...args); } catch (e) { errName = e.name; }
    assert.strictEqual(errName, 'TypeError', 'invalid args must throw TypeError: ' + JSON.stringify(args));
  }

  // Fallback when clamp check throws (getEl throws) -> calls original remove once
  throwOnGetEl = true;
  asb.remove(0, 10.5);
  assert.deepStrictEqual(asb.calls.pop(), [0, 10.5]);
  throwOnGetEl = false;

  // Clamping survives diag logging failure (Date throws in tsStr)
  throwOnDate = true;
  asb.remove(0, 10.5);
  assert.deepStrictEqual(asb.calls.pop(), [0, 8]);
  throwOnDate = false;
  assert.strictEqual(ctx.window.__dogakeyDiag.counts.clamp, 2);

  // Check summary & dump formatting and sanitizeDiag pass-through
  ctx.window.__dogakeyDiag.emitSummary();
  const summaryLine = infoLogs.find((l) => l.includes('diag-summary'));
  assert.ok(summaryLine && summaryLine.includes('clamp=2'), 'summary includes clamp=2: ' + summaryLine);
  assert.strictEqual(sanitizeDiag(summaryLine), summaryLine, 'sanitizeDiag preserves diag-summary clamp=2');

  ctx.window.__dogakeyDiag.dump('clock-frozen');
  const sbLine = infoLogs.find((l) => l.includes('diag-sb') && l.includes('0..10.5->8'));
  assert.ok(sbLine, 'diag-sb includes original and clamped end (0..10.5->8)');
  assert.strictEqual(sanitizeDiag(sbLine), sbLine, 'sanitizeDiag preserves diag-sb clamped range');
});

// 8. Upper bound on clamped remove end (currentTime + 10) preserves track-skip / queue-replacement clears
test('diag.js clamps end <= currentTime+10 (inclusive) and passes through end > currentTime+10 and Infinity', () => {
  const mkBuffered = () => ({ length: 1, start: () => 0, end: () => 180 });
  class FakeSourceBuffer {
    constructor() { this.calls = []; }
    get buffered() { return mkBuffered(); }
    remove(s, e) { this.calls.push([s, e]); return 'ok'; }
    appendBuffer() { return 'ok'; }
    abort() { return 'ok'; }
  }
  class FakeMediaSource {
    addSourceBuffer(mime) {
      const sb = new FakeSourceBuffer();
      sb._mime = mime;
      return sb;
    }
  }
  const playerEl = {
    id: 'apple-music-player',
    currentTime: 10.0,
    readyState: 4,
    paused: false,
    seeking: false,
    ended: false,
    get buffered() { return mkBuffered(); },
  };
  const ctx = {
    Date,
    performance: { now: () => 5000 },
    SourceBuffer: FakeSourceBuffer,
    MediaSource: FakeMediaSource,
    WeakMap,
    document: { getElementById: (id) => (id === 'apple-music-player' ? playerEl : null) },
    console: { info() {}, warn() {}, error() {} },
    setInterval: () => 1,
    clearInterval: () => {},
    Number, String, Array, Object, Math, JSON, Error,
  };
  ctx.window = ctx; ctx.top = ctx;
  vm.createContext(ctx);
  vm.runInContext(DIAG_SRC, ctx);

  const ms = new FakeMediaSource();
  const asb = ms.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');

  // Below upper bound: end = t + 9.5 -> clamped to t - 2
  assert.strictEqual(asb.remove(0, 19.5), 'ok');
  assert.deepStrictEqual(asb.calls.pop(), [0, 8]);
  assert.strictEqual(ctx.window.__dogakeyDiag.counts.clamp, 1);

  // Exact upper boundary: end = t + 10 -> clamped to t - 2
  assert.strictEqual(asb.remove(0, 20.0), 'ok');
  assert.deepStrictEqual(asb.calls.pop(), [0, 8]);
  assert.strictEqual(ctx.window.__dogakeyDiag.counts.clamp, 2);

  // Just above upper bound: end = t + 10.001 -> untouched
  assert.strictEqual(asb.remove(0, 20.001), 'ok');
  assert.deepStrictEqual(asb.calls.pop(), [0, 20.001]);
  assert.strictEqual(ctx.window.__dogakeyDiag.counts.clamp, 2);

  // Large finite clear: end = 180 -> untouched
  assert.strictEqual(asb.remove(0, 180), 'ok');
  assert.deepStrictEqual(asb.calls.pop(), [0, 180]);
  assert.strictEqual(ctx.window.__dogakeyDiag.counts.clamp, 2);

  // Full buffer clear: end = Infinity -> untouched
  assert.strictEqual(asb.remove(0, Infinity), 'ok');
  assert.deepStrictEqual(asb.calls.pop(), [0, Infinity]);
  assert.strictEqual(ctx.window.__dogakeyDiag.counts.clamp, 2);
});

console.log(`ALL ${passed} UNIT TESTS PASS`);
