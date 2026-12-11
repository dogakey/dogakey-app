'use strict';
// Unit tests for EME key observation in src/guard/diag.js, waitingforkey hook in src/guard/player-guard.js,
// and attachKeyHttpDiag/sanitizeDiag in src/main.js.
// Usage: node test/key-unit.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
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

const { sanitizeDiag, attachKeyHttpDiag } = new Function(
  `${pickFn(MAIN_SRC, 'sanitizeDiag')}\n${pickFn(MAIN_SRC, 'attachKeyHttpDiag')}\nreturn { sanitizeDiag, attachKeyHttpDiag };`
)();

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log('PASS', name);
}

function makeFakeEnv() {
  let vnow = Date.parse('2026-11-29T12:00:00Z');
  const intervals = [];
  const timeouts = [];
  let tid = 0;
  class FDate extends Date {
    constructor(...a) { if (a.length) super(...a); else super(vnow); }
    static now() { return vnow; }
  }
  const infoLogs = [];
  const docListeners = new Map();

  function mkEmitter() {
    const map = new Map();
    return {
      addEventListener(type, fn) {
        if (!map.has(type)) map.set(type, []);
        map.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const arr = map.get(type);
        if (!arr) return;
        const idx = arr.indexOf(fn);
        if (idx >= 0) arr.splice(idx, 1);
      },
      dispatchEvent(ev) {
        const arr = (map.get(ev.type) || []).slice();
        for (const fn of arr) fn(ev);
      },
    };
  }

  class FakeMediaKeySession {
    constructor(type) {
      this._em = mkEmitter();
      this._type = type;
      this.keyStatuses = new Map();
    }
    addEventListener(t, fn) { this._em.addEventListener(t, fn); }
    removeEventListener(t, fn) { this._em.removeEventListener(t, fn); }
    dispatchEvent(ev) { this._em.dispatchEvent(ev); }
    generateRequest(initDataType, initData) {
      if (initDataType === 'bad') {
        const e = new Error('unsupported initDataType');
        e.name = 'NotSupportedError';
        return Promise.reject(e);
      }
      this._lastInit = { initDataType, len: initData.byteLength };
      return Promise.resolve('gen-ok');
    }
    update(response) {
      if (response && response.byteLength === 1) {
        const e = new Error('invalid license');
        e.name = 'TypeError';
        return Promise.reject(e);
      }
      return Promise.resolve('upd-ok');
    }
    close() { return Promise.resolve('close-ok'); }
    remove() {
      const e = new Error('remove not supported');
      e.name = 'NotSupportedError';
      return Promise.reject(e);
    }
  }

  class FakeMediaKeys {
    createSession(sessionType) {
      if (sessionType === 'invalid') {
        const e = new Error('bad session type');
        e.name = 'TypeError';
        throw e;
      }
      return new FakeMediaKeySession(sessionType || 'temporary');
    }
  }

  class FakeHTMLMediaElement {
    constructor(id) {
      this._em = mkEmitter();
      this.id = id;
      this.currentTime = 0;
      this.readyState = 4;
      this.paused = false;
      this.seeking = false;
      this.ended = false;
      this.mediaKeys = null;
      this.buffered = { length: 1, start: () => 0, end: () => 30 };
      this.webkitAudioDecodedByteCount = 50000;
    }
    addEventListener(t, fn) { this._em.addEventListener(t, fn); }
    removeEventListener(t, fn) { this._em.removeEventListener(t, fn); }
    dispatchEvent(ev) {
      ev.target = this;
      const cap = (docListeners.get(ev.type) || []).slice();
      for (const fn of cap) fn(ev);
      this._em.dispatchEvent(ev);
    }
    setMediaKeys(mk) {
      if (mk === 'fail') {
        const e = new Error('setMediaKeys failed');
        e.name = 'InvalidStateError';
        return Promise.reject(e);
      }
      this.mediaKeys = mk;
      return Promise.resolve('mk-ok');
    }
  }

  class FakeNavigator {
    requestMediaKeySystemAccess(ks) {
      if (ks === 'com.invalid.drm') {
        const e = new Error('unsupported key system');
        e.name = 'NotSupportedError';
        return Promise.reject(e);
      }
      return Promise.resolve({ keySystem: ks, createMediaKeys: () => Promise.resolve(new FakeMediaKeys()) });
    }
  }

  const fakeAudio = new FakeHTMLMediaElement('apple-music-player');
  const fakeNav = new FakeNavigator();

  const ctx = {
    Date: FDate,
    performance: { now: () => vnow - Date.parse('2026-11-29T12:00:00Z') },
    Navigator: FakeNavigator,
    navigator: fakeNav,
    HTMLMediaElement: FakeHTMLMediaElement,
    MediaKeys: FakeMediaKeys,
    MediaKeySession: FakeMediaKeySession,
    document: {
      getElementById: (id) => (id === 'apple-music-player' ? fakeAudio : null),
      addEventListener: (type, fn) => {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      },
    },
    console: { info: (...a) => infoLogs.push(a.join(' ')), warn() {}, error() {} },
    setInterval: (fn, ms) => { intervals.push({ id: ++tid, at: vnow + ms, fn, every: ms }); return tid; },
    clearInterval: () => {},
    setTimeout: (fn, ms) => { const item = { id: ++tid, at: vnow + ms, fn, cancelled: false }; timeouts.push(item); return item.id; },
    clearTimeout: (id) => { const t = timeouts.find((x) => x.id === id); if (t) t.cancelled = true; },
    Number, String, Array, Object, Math, JSON, Error, Promise,
  };
  ctx.window = ctx;
  ctx.top = ctx;
  vm.createContext(ctx);
  vm.runInContext(DIAG_SRC, ctx);

  function advance(ms) {
    const end = vnow + ms;
    while (vnow < end) {
      let next = null;
      for (const t of intervals) if (!next || t.at < next.item.at) next = { kind: 'i', item: t };
      for (const t of timeouts) if (!t.cancelled && (!next || t.at < next.item.at)) next = { kind: 't', item: t };
      if (!next || next.item.at > end) { vnow = end; break; }
      vnow = next.item.at;
      if (next.kind === 'i') {
        next.item.at += next.item.every;
        next.item.fn();
      } else {
        next.item.cancelled = true;
        next.item.fn();
      }
    }
  }

  return { ctx, fakeAudio, fakeNav, infoLogs, advance, setNow: (t) => { vnow = t; }, getNow: () => vnow };
}

(async () => {
  // 1. SHA-256 helper accuracy against Node crypto
  await test('sha256Hex8 matches Node crypto SHA-256 first 8 hex chars across sizes', () => {
    const { ctx } = makeFakeEnv();
    const { sha256Hex8 } = ctx.window.__dogakeyDiag;
    const samples = [
      Buffer.alloc(0),
      Buffer.from('abc'),
      Buffer.alloc(55, 0x41),
      Buffer.alloc(56, 0x42),
      Buffer.alloc(64, 0x43),
      crypto.randomBytes(257),
    ];
    for (const buf of samples) {
      const expected = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8);
      const gotU8 = sha256Hex8(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
      const gotAb = sha256Hex8(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
      assert.strictEqual(gotU8, expected, `Uint8Array len=${buf.length}`);
      assert.strictEqual(gotAb, expected, `ArrayBuffer len=${buf.length}`);
    }
  });

  // 2. Full EME lifecycle, return values, exceptions, SHA-256 hashes, 300 cap, 0 normal-playback lines + ksc in 15m summary
  await test('EME wrappers preserve return/Promise/exceptions, hash initData/keyId, cap at 300, emit 0 extra lines in normal playback', async () => {
    const { ctx, fakeAudio, fakeNav, infoLogs, advance } = makeFakeEnv();
    const diag = ctx.window.__dogakeyDiag;

    const initRaw = Buffer.from('SECRET_INIT_DATA_BYTES_0123456789');
    const initHash = crypto.createHash('sha256').update(initRaw).digest('hex').slice(0, 8);
    const keyIdRaw = Buffer.from('SECRET_KEYID_BYTES_ABCDEF0123456');
    const keyIdHash = crypto.createHash('sha256').update(keyIdRaw).digest('hex').slice(0, 8);
    const licRespRaw = Buffer.from('SECRET_LICENSE_RESPONSE_KEY_MATERIAL_9999');

    // encrypted event
    fakeAudio.dispatchEvent({ type: 'encrypted', initDataType: 'cenc', initData: initRaw.buffer.slice(initRaw.byteOffset, initRaw.byteOffset + initRaw.byteLength) });

    // requestMediaKeySystemAccess (ok + reject)
    const access = await fakeNav.requestMediaKeySystemAccess('org.w3.clearkey', [{}]);
    assert.strictEqual(access.keySystem, 'org.w3.clearkey');
    await assert.rejects(() => fakeNav.requestMediaKeySystemAccess('com.invalid.drm', [{}]), { name: 'NotSupportedError' });

    // createMediaKeys + setMediaKeys (ok + reject)
    const mk = await access.createMediaKeys();
    assert.strictEqual(await fakeAudio.setMediaKeys(mk), 'mk-ok');
    await assert.rejects(() => fakeAudio.setMediaKeys('fail'), { name: 'InvalidStateError' });

    // createSession (ok + sync throw)
    const s1 = mk.createSession('temporary');
    assert.throws(() => mk.createSession('invalid'), { name: 'TypeError' });

    // generateRequest (ok + reject)
    assert.strictEqual(await s1.generateRequest('cenc', new Uint8Array(initRaw)), 'gen-ok');
    await assert.rejects(() => s1.generateRequest('bad', new Uint8Array(initRaw)), { name: 'NotSupportedError' });

    // message event
    s1.dispatchEvent({ type: 'message', messageType: 'license-request', message: Buffer.from('CHALLENGE_SECRET_DATA').buffer });

    // update (ok + reject)
    assert.strictEqual(await s1.update(new Uint8Array(licRespRaw)), 'upd-ok');
    await assert.rejects(() => s1.update(new Uint8Array([1])), { name: 'TypeError' });

    // keystatuseschange
    s1.keyStatuses.set(new Uint8Array(keyIdRaw), 'usable');
    s1.dispatchEvent({ type: 'keystatuseschange' });

    // close + remove (reject)
    assert.strictEqual(await s1.close(), 'close-ok');
    await assert.rejects(() => s1.remove(), { name: 'NotSupportedError' });

    // Verify no lines logged during normal playback
    assert.strictEqual(infoLogs.length, 0, '0 lines logged before 15m summary');
    assert.strictEqual(diag.counts.keyStatusChange, 1);

    // Advance 15m + 1ms -> exactly 1 summary line with ksc=1
    advance(15 * 60 * 1000 + 1);
    const summaries = infoLogs.filter((l) => l.startsWith('[dogakey] diag-summary '));
    assert.strictEqual(summaries.length, 1, 'exactly 1 summary line in 15m');
    assert.ok(summaries[0].includes('ksc=1'), 'summary includes ksc=1: ' + summaries[0]);

    // Dump key log via clock-frozen and inspect formatted output
    diag.dump('clock-frozen');
    const keyLines = infoLogs.filter((l) => l.startsWith('[dogakey] diag-key'));
    const joined = keyLines.join('\n');
    for (const token of ['encrypted', 'reqMKSA', 'setMediaKeys', 'createSession', 'generateRequest', 'message', 'mtype=license-request', 'update', 'keystatuseschange', 'close', 'remove', `h=${initHash}`, `keys=[${keyIdHash}:usable]`, 'err=NotSupportedError', 'err=TypeError', 'err=InvalidStateError', 's1']) {
      assert.ok(joined.includes(token), `diag-key must include ${token}\nGot:\n${joined}`);
    }
    for (const secret of ['SECRET_INIT_DATA', 'SECRET_KEYID_BYTES', 'SECRET_LICENSE_RESPONSE', 'CHALLENGE_SECRET_DATA']) {
      assert.ok(!joined.includes(secret), `must not leak ${secret}`);
    }

    // Verify sanitizeDiag preserves all diag-key lines without corrupting fields
    for (const l of keyLines) {
      assert.strictEqual(sanitizeDiag(l), l, 'sanitizeDiag must not mangle clean diag-key line: ' + l);
    }

    // Verify 300-entry ring buffer cap
    for (let i = 0; i < 320; i++) {
      s1.dispatchEvent({ type: 'message', messageType: 'license-renewal', message: new Uint8Array(16) });
    }
    assert.strictEqual(diag.keyLog.length, 300, 'keyLog capped at 300');
  });

  // 3. waitingforkey cooldown (5s), resolved ("풀림 N ms"), and unresolved ("안 풀림")
  await test('waitingforkey emits diag-key with 5s cooldown, 풀림 N ms on resume, 안 풀림 on 5s timeout', () => {
    const { ctx, fakeAudio, infoLogs, advance } = makeFakeEnv();
    const diag = ctx.window.__dogakeyDiag;

    // Trigger waitingforkey #1, resolve after 1200ms via timeupdate
    fakeAudio.currentTime = 0;
    fakeAudio.readyState = 4;
    fakeAudio.dispatchEvent({ type: 'waitingforkey' });
    // Immediate burst within 5s cooldown should be ignored
    const countAfterFirst = infoLogs.length;
    fakeAudio.dispatchEvent({ type: 'waitingforkey' });
    assert.strictEqual(infoLogs.length, countAfterFirst, 'cooldown suppresses duplicate waitingforkey burst');

    advance(1200);
    fakeAudio.currentTime = 0.25;
    fakeAudio.dispatchEvent({ type: 'timeupdate' });
    const resolvedLine = infoLogs.find((l) => l.includes('waitingforkey 풀림 1200 ms'));
    assert.ok(resolvedLine, 'expected "풀림 1200 ms" line, got: ' + infoLogs.join('\n'));

    // Wait past 5s cooldown, trigger waitingforkey #2, never advance -> "안 풀림" after 5000ms
    advance(5000);
    fakeAudio.dispatchEvent({ type: 'waitingforkey' });
    advance(5001);
    const unresolvedLine = infoLogs.find((l) => l.includes('waitingforkey 안 풀림'));
    assert.ok(unresolvedLine, 'expected "안 풀림" line, got: ' + infoLogs.join('\n'));
  });

  // 4. attachKeyHttpDiag: path filter, duration/status/error, pending, 300 cap, existing pageLog preserved, no secrets
  await test('attachKeyHttpDiag records matching key/playback URLs, preserves pageLog, strips query/secrets, caps at 300', () => {
    const handlers = {};
    const webRequest = {
      onBeforeRequest: (fn) => { handlers.before = fn; },
      onCompleted: (fn) => { handlers.completed = fn; },
      onErrorOccurred: (fn) => { handlers.error = fn; },
    };
    const pageLogs = [];
    const written = [];
    const noQuery = (s) => String(s).replace(/[?#][^\s"')]*/g, (x) => x[0] + '..');
    const flush = attachKeyHttpDiag(webRequest, noQuery, (l) => pageLogs.push(l), (l) => written.push(l));

    let cbCalled = 0;
    // Matching license request with secret query string -> 200
    handlers.before({ id: 1, method: 'POST', url: 'https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/widevineLicense?token=SECRET_Q1&mu=SECRET_Q2' }, () => { cbCalled++; });
    assert.strictEqual(cbCalled, 1, 'onBeforeRequest must invoke callback');
    handlers.completed({ id: 1, method: 'POST', url: 'https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/widevineLicense?token=SECRET_Q1&mu=SECRET_Q2', statusCode: 200 });

    // Matching webPlayback -> 500 (also triggers existing pageLog!)
    handlers.before({ id: 2, method: 'POST', url: 'https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/webPlayback?k=SECRET_Q3' }, () => {});
    handlers.completed({ id: 2, method: 'POST', url: 'https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/webPlayback?k=SECRET_Q3', statusCode: 500 });

    // Matching playback -> network error (also triggers existing pageLog!)
    handlers.before({ id: 3, method: 'GET', url: 'https://amp-api.music.apple.com/v1/playback/assets?jwt=SECRET_Q4' }, () => {});
    handlers.error({ id: 3, method: 'GET', url: 'https://amp-api.music.apple.com/v1/playback/assets?jwt=SECRET_Q4', error: 'net::ERR_TIMED_OUT' });

    // Non-matching URL with 404 (not in keyHttp, still in pageLog!)
    handlers.before({ id: 4, method: 'GET', url: 'https://music.apple.com/assets/icon.png?playback=1' }, () => {});
    handlers.completed({ id: 4, method: 'GET', url: 'https://music.apple.com/assets/icon.png?playback=1', statusCode: 404 });

    // In-flight pending key request
    handlers.before({ id: 5, method: 'POST', url: 'https://127.0.0.1:9999/license?secret=SECRET_Q5' }, () => {});

    assert.strictEqual(pageLogs.length, 3, 'existing pageLog preserved for 500, ERR_TIMED_OUT, and 404');
    assert.strictEqual(flush.buf.length, 3, 'only 3 path-matching completed/errored requests recorded (query-only match ignored)');

    flush();
    const out = written.join('\n');
    assert.ok(out.includes('status=200') && out.includes('play.itunes.apple.com/WebObjects/MZPlay.woa/wa/widevineLicense'));
    assert.ok(out.includes('status=500') && out.includes('play.itunes.apple.com/WebObjects/MZPlay.woa/wa/webPlayback'));
    assert.ok(out.includes('err=net::ERR_TIMED_OUT') && out.includes('amp-api.music.apple.com/v1/playback/assets'));
    assert.ok(out.includes('pending') && out.includes('127.0.0.1:9999/license'));
    for (const secret of ['SECRET_Q1', 'SECRET_Q2', 'SECRET_Q3', 'SECRET_Q4', 'SECRET_Q5']) {
      assert.ok(!out.includes(secret), 'query secret must not appear: ' + secret);
    }

    // Cap at 300
    for (let i = 10; i < 330; i++) {
      handlers.before({ id: i, method: 'POST', url: `https://example.com/license/${i}` }, () => {});
      handlers.completed({ id: i, method: 'POST', url: `https://example.com/license/${i}`, statusCode: 200 });
    }
    assert.strictEqual(flush.buf.length, 300, 'httpBuf capped at 300');
  });

  // 5. player-guard.js wires waitingforkey -> __dogakeyDiag.onWaitingForKey
  await test('player-guard.js wires waitingforkey to __dogakeyDiag.onWaitingForKey', () => {
    assert.ok(GUARD_SRC.includes('onWaitingForKey'), 'player-guard.js calls onWaitingForKey');
  });

  console.log(`ALL ${passed} KEY UNIT TESTS PASS`);
})().catch((e) => {
  console.error('KEY UNIT TEST FAILED:', e);
  process.exit(1);
});
