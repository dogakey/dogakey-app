'use strict';
// Isolated tests (mocked MusicKit page, virtual clock) for:
//   player-guard.js  MEDIA_LICENSE play() retries, sign-in check right after CONTENT_UNAVAILABLE / Apple 401 /
//                    isAuthorized true -> false (authorize(), song reload, page reload at once on failure),
//                    error-context line without token values
//   authtrace.js     document-start sign-in / token / failed-response trace without token values
//   keydelay         on by default, off only with {"enabled":false} (resolveConfig and the main.js doc-start block)
// Usage: node test/errretry-unit.test.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const nodeCrypto = require('crypto');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const GUARD_SRC = fs.readFileSync(path.join(ROOT, 'src', 'guard', 'player-guard.js'), 'utf8');
const TRACE_SRC = fs.readFileSync(path.join(ROOT, 'src', 'guard', 'authtrace.js'), 'utf8');
const KEYDELAY_PATH = path.join(ROOT, 'src', 'guard', 'keydelay.js');
const MAIN_SRC = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');

const b64url = (o) => Buffer.from(JSON.stringify(o)).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const DEV_EXP = Date.parse('2027-01-22T03:04:05Z') / 1000;
const DEV_TOKEN = `${b64url({ alg: 'ES256', kid: 'K' })}.${b64url({ iss: 'T', iat: 1, exp: DEV_EXP })}.SIGNATUREPARTxyz0123456789abcdef`;
const USER_TOKEN_1 = 'UT1secretUserTokenValue' + 'A1b2C3d4'.repeat(28); // 246 chars, not a JWT
const USER_TOKEN_2 = 'UT2secretUserTokenValue' + 'Z9y8X7w6'.repeat(28);
const sha6 = (v) => nodeCrypto.createHash('sha256').update(v).digest('hex').slice(0, 6);
// Synchronous digest behind a resolved promise, so the virtual clock does not race Node's thread pool.
const fakeCrypto = { subtle: { digest: async (_alg, data) => { const h = nodeCrypto.createHash('sha256').update(Buffer.from(data)).digest(); return h.buffer.slice(h.byteOffset, h.byteOffset + h.byteLength); } } };

function assertNoSecrets(lines, label) {
  const all = lines.join('\n');
  for (const s of [USER_TOKEN_1, USER_TOKEN_2, DEV_TOKEN, USER_TOKEN_1.slice(0, 24), USER_TOKEN_2.slice(0, 24), 'SIGNATUREPARTxyz', DEV_TOKEN.split('.')[1]]) {
    assert.ok(!all.includes(s), `${label}: log contains token material "${s.slice(0, 16)}..."`);
  }
}

// ---- guard harness ---------------------------------------------------------------------------------
function createGuard(opts = {}) {
  let vnow = Date.parse('2026-12-02T12:00:00Z');
  const timers = [];
  let tid = 0;
  const store = new Map(Object.entries(opts.store || {}));
  const localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  class FDate extends Date { constructor(...a) { if (a.length) super(...a); else super(vnow); } static now() { return vnow; } }
  const items = Array.from({ length: 50 }, (_, i) => ({ id: String(1000 + i), title: 'Song ' + i, playParams: { catalogId: String(1000 + i) } }));
  const state = { items, position: 3, playbackState: 2, startedAt: vnow, fixedTime: null, authorized: true, userToken: USER_TOKEN_1, playWorks: true, errorOnPlay: null, authorizeImpl: null };
  const counts = { play: 0, change: 0, reload: 0, authorize: 0, audioPause: 0, nudge: 0 };
  const events = [];
  const logs = [];
  const listeners = {};
  let reloadRequested = false;

  const audioEl = {
    id: 'apple-music-player', readyState: 4, networkState: 1, paused: false, seeking: false, duration: 200, playbackRate: 1, error: null,
    currentSrc: 'blob:https://music.apple.com/x', mediaKeys: {}, webkitAudioDecodedByteCount: 1,
    buffered: { length: 1, start: () => 0, end: () => 180 },
    get currentTime() { return state.fixedTime !== null ? state.fixedTime : ((vnow - state.startedAt) / 1000) % 200; },
    set currentTime(v) { counts.nudge++; },
    pause() { counts.audioPause++; }, async play() {}, addEventListener() {},
  };
  const queueObj = { get items() { return state.items; }, get position() { return state.position; }, remove: async (i) => { state.items.splice(i, 1); } };
  const emit = (name, e) => { for (const f of listeners[name] || []) f(e); };
  const m = {
    get isAuthorized() { return state.authorized; },
    repeatMode: 2, shuffleMode: 0, previewOnly: false, storefrontCountryCode: 'kr', storefrontId: 'kr',
    get musicUserToken() { return state.authorized ? state.userToken : null; },
    developerToken: DEV_TOKEN,
    get queue() { return queueObj; },
    get playbackState() { return state.playbackState; },
    get currentPlaybackTime() { return state.fixedTime !== null ? state.fixedTime : ((vnow - state.startedAt) / 1000) % 200; },
    get currentPlaybackTimeRemaining() { return Math.max(0, 200 - this.currentPlaybackTime); },
    get nowPlayingItem() { return state.items[state.position] || null; },
    api: { music: async (url) => (/storefront/.test(url) ? { data: { data: [{ id: 'kr' }] } } : { data: { data: state.items.map((it) => ({ id: it.playParams.catalogId })) } }) },
    changeToMediaAtIndex: async (i) => { counts.change++; events.push({ at: vnow, type: 'change', index: i }); state.position = i; },
    play: async () => {
      counts.play++; events.push({ at: vnow, type: 'play' });
      if (state.errorOnPlay) emit('mediaPlaybackError', state.errorOnPlay);
      else if (state.playWorks) { state.playbackState = 2; state.fixedTime = null; }
    },
    authorize: () => { counts.authorize++; events.push({ at: vnow, type: 'authorize' }); return state.authorizeImpl ? state.authorizeImpl() : Promise.resolve(state.userToken); },
    setQueue: async () => queueObj, playLater: async () => {},
    addEventListener(name, f) { (listeners[name] = listeners[name] || []).push(f); },
  };
  const document = {
    body: { appendChild() {} },
    getElementById: (id) => (id === 'apple-music-player' ? audioEl : null),
    createElement: () => ({ style: {}, remove() {} }), querySelector: () => null, querySelectorAll: () => [], addEventListener() {},
  };
  const ctx = {
    document, localStorage,
    console: { info: (...a) => logs.push([vnow, a.join(' ')]), warn() {}, log() {} },
    navigator: { onLine: true }, fetch: async () => ({}),
    AbortController, URL, Promise, JSON, Math, Set, Map, Array, Object, String, Number, RegExp, Error, Symbol,
    crypto: fakeCrypto, TextEncoder, Uint8Array, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    location: {
      href: 'https://music.apple.com/kr/library/playlist/p.TEST01', pathname: '/kr/library/playlist/p.TEST01', origin: 'https://music.apple.com', search: '',
      reload() { counts.reload++; events.push({ at: vnow, type: 'reload' }); reloadRequested = true; },
      set href(v) { counts.reload++; events.push({ at: vnow, type: 'reload', url: v }); reloadRequested = true; },
    },
    setTimeout: (fn, ms) => { timers.push({ id: ++tid, at: vnow + (ms || 0), fn }); return tid; },
    clearTimeout: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    setInterval: (fn, ms) => { timers.push({ id: ++tid, at: vnow + ms, fn, every: ms }); return tid; },
    clearInterval: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    Date: FDate,
  };
  ctx.window = ctx; ctx.window.postMessage = () => {}; ctx.window.MusicKit = { getInstance: () => m };
  vm.createContext(ctx);
  vm.runInContext(GUARD_SRC, ctx);
  const flush = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };
  async function advance(ms) {
    const end = vnow + ms;
    while (vnow < end) {
      const next = timers.reduce((a, t) => (!a || t.at < a.at ? t : a), null);
      if (!next || next.at > end) { vnow = end; break; }
      vnow = Math.max(vnow, next.at);
      if (next.every) next.at += next.every; else timers.splice(timers.indexOf(next), 1);
      Promise.resolve().then(() => next.fn()).catch(() => {});
      await flush();
      if (reloadRequested) break;
    }
  }
  // The page stops: MusicKit leaves playing and the clock stands still.
  const stall = () => { state.playbackState = 1; state.fixedTime = 50; };
  const fire = (code, mk) => emit('mediaPlaybackError', { errorCode: code, name: 'MKError', message: `MKError [${mk}] ${code}` });
  const logText = () => logs.map((l) => l[1]);
  const since = (t0) => logs.filter((l) => l[0] >= t0).map((l) => l[1]);
  return { state, counts, events, logs, logText, since, store, now: () => vnow, advance, stall, fire, listeners, ctx };
}

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log('PASS', name); }
const show = (lines, re) => lines.filter((l) => re.test(l)).map((l) => '    ' + l.replace('[dogakey] ', '').slice(0, 170)).join('\n');

(async () => {
  // ① MEDIA_LICENSE -> play() 1 s later -> plays -> nothing else happens
  await test('B1: MEDIA_LICENSE -> play() after 1 s -> playing -> no further steps', async () => {
    const h = createGuard();
    await h.advance(5000);
    h.stall(); h.state.playWorks = true;
    const t0 = h.now();
    h.fire('MEDIA_LICENSE', 'mk-007');
    await h.advance(60000);
    const plays = h.events.filter((e) => e.type === 'play');
    assert.strictEqual(plays.length, 1, 'exactly one play()');
    assert.strictEqual(plays[0].at - t0, 1000, `play() 1000 ms after the error, got ${plays[0].at - t0}`);
    assert.strictEqual(h.counts.change, 0); assert.strictEqual(h.counts.reload, 0); assert.strictEqual(h.counts.authorize, 0);
    assert.ok(h.since(t0).some((l) => /license retry 1 ok/.test(l)), 'success logged');
    assert.ok(!h.since(t0).some((l) => /recovery #/.test(l)), 'no circuit-breaker recovery');
    console.log(show(h.since(t0), /license retry|recovery #|error-context/));
  });

  // ②③④ two failures -> usual recovery (song reload, then page reload); no third retry; no duplicate recovery
  await test('B2/B3/B4: MEDIA_LICENSE twice -> song reload -> page reload; 2 retries only; no overlap with the guard', async () => {
    const h = createGuard();
    await h.advance(5000);
    h.stall(); h.state.playWorks = false;
    h.state.errorOnPlay = { errorCode: 'MEDIA_LICENSE', name: 'MKError', message: 'MKError [mk-007] MEDIA_LICENSE' };
    const t0 = h.now();
    h.fire('MEDIA_LICENSE', 'mk-007');
    await h.advance(90000);
    const L = h.since(t0);
    console.log(show(L, /license retry|recovery #|calling play|reload|stand-down/));
    const retries = L.filter((l) => /license retry \d\/2: calling play\(\)/.test(l));
    assert.strictEqual(retries.length, 2, 'B3: exactly 2 retries');
    assert.ok(!L.some((l) => /license retry 3/.test(l)), 'B3: no third retry');
    const plays = h.events.filter((e) => e.type === 'play');
    const change = h.events.filter((e) => e.type === 'change');
    const reload = h.events.filter((e) => e.type === 'reload');
    assert.strictEqual(plays[0].at - t0, 1000, 'first retry 1 s after the error');
    assert.ok(plays[1].at - plays[0].at >= 1000 && plays[1].at - plays[0].at <= 1500, `second retry ~1 s after the repeated error, got ${plays[1].at - plays[0].at}`);
    assert.strictEqual(change.length, 1, 'B2: one song reload');
    assert.ok(change[0].at > plays[1].at, 'song reload after the 2nd retry');
    assert.strictEqual(reload.length, 1, 'B2: one page reload');
    const gap = reload[0].at - change[0].at;
    assert.ok(gap >= 20000 && gap <= 22000, `B2: page reload ~20 s after the song reload, got ${gap}`);
    // B4: during the run the guard starts nothing of its own; in total 2 retries + 1 play() after the song reload.
    assert.strictEqual(plays.length, 3, `B4: play() calls 2 retries + 1 after song reload, got ${plays.length}`);
    assert.ok(!L.some((l) => /not playing for \d+s .*calling play\(\)/.test(l)), 'B4: no guard not-playing play()');
    const rec = L.filter((l) => /recovery #/.test(l));
    assert.deepStrictEqual(rec.map((l) => l.replace(/.*recovery (#\d+ \([^)]*\)).*/, '$1')), ['#1 (license error: reload song)', '#2 (reload page)'], 'B4: breaker sees song reload then page reload, nothing else');
  });

  // ④ a MEDIA_LICENSE while the guard's own recovery already runs does not start a second one
  await test('B4b: MEDIA_LICENSE while the guard recovery (stage 1) runs -> stand-down, no extra play()', async () => {
    const h = createGuard();
    await h.advance(5000);
    h.stall(); h.state.playWorks = false;
    await h.advance(12000); // guard: not playing for 10 s -> play() (stage 1)
    const before = h.counts.play;
    assert.strictEqual(before, 1, 'guard play() ran');
    const t0 = h.now();
    h.fire('MEDIA_LICENSE', 'mk-007');
    await h.advance(3000);
    assert.strictEqual(h.counts.play, before, 'no extra play()');
    assert.ok(h.since(t0).some((l) => /license retry stand-down \(guard recovery stage 1 running\)/.test(l)), 'stand-down logged');
    console.log(show(h.since(t0 - 13000), /license retry|recovery #/));
  });

  // ⑤ CONTENT_UNAVAILABLE -> authorize() at once -> song reload -> playing -> no page reload
  await test('B5: CONTENT_UNAVAILABLE -> authorize() at once -> song reload -> playing -> no page reload', async () => {
    const h = createGuard();
    await h.advance(5000);
    h.stall(); h.state.playWorks = false;
    h.state.authorizeImpl = () => new Promise((r) => { h.state.userToken = USER_TOKEN_2; h.state.playWorks = true; r(USER_TOKEN_2); });
    const t0 = h.now();
    h.fire('CONTENT_UNAVAILABLE', 'mk-160');
    await h.advance(90000);
    const L = h.since(t0);
    console.log(show(L, /auth-trace fast|recovery #|reload/));
    assert.strictEqual(h.counts.authorize, 1, 'authorize() once');
    assert.strictEqual(h.counts.reload, 0, 'no page reload');
    const auth = h.events.find((e) => e.type === 'authorize');
    assert.ok(auth.at - t0 <= 1000, `authorize within 1 s of the error, got ${auth.at - t0}`);
    assert.ok(L.some((l) => /auth-trace fast authorize result=ok/.test(l)));
    assert.ok(L.some((l) => new RegExp(`auth-trace fast tok-before=${sha6(USER_TOKEN_1)} tok-after=${sha6(USER_TOKEN_2)} changed=yes`).test(l)), 'token hash line');
    assert.ok(L.some((l) => /auth-trace fast playing again elapsed=\d+ms/.test(l)));
    assertNoSecrets(h.logText(), 'B5');
  });

  await test('B5b: CONTENT_UNAVAILABLE -> authorize() ok, token same, still not playing -> page reload at the 10 s mark', async () => {
    const h = createGuard();
    await h.advance(5000);
    h.stall(); h.state.playWorks = false;
    h.state.authorizeImpl = () => Promise.resolve(USER_TOKEN_1);
    const t0 = h.now();
    h.fire('CONTENT_UNAVAILABLE', 'mk-160');
    await h.advance(90000);
    const L = h.since(t0);
    console.log(show(L, /auth-trace fast|recovery #|reload/));
    assert.strictEqual(h.counts.authorize, 1);
    assert.strictEqual(h.counts.reload, 1);
    const rel = h.events.find((e) => e.type === 'reload');
    assert.ok(rel.at - t0 >= 9000 && rel.at - t0 <= 10600, `page reload at ~10 s, got ${rel.at - t0}`);
    assert.ok(L.some((l) => /changed=no/.test(l)));
  });

  await test('B5c: authorize() that never settles -> 5 s timeout -> page reload at once', async () => {
    const h = createGuard();
    await h.advance(5000);
    h.stall(); h.state.playWorks = false;
    h.state.authorizeImpl = () => new Promise(() => {});
    const t0 = h.now();
    h.fire('CONTENT_UNAVAILABLE', 'mk-160');
    await h.advance(90000);
    const L = h.since(t0);
    assert.strictEqual(h.counts.authorize, 1);
    assert.strictEqual(h.counts.reload, 1);
    assert.ok(L.some((l) => /auth-trace fast authorize result=timeout took=5000ms/.test(l)), 'timeout logged');
    const rel = h.events.find((e) => e.type === 'reload');
    assert.ok(rel.at - t0 <= 5600, `reload right after the timeout, got ${rel.at - t0}`);
    console.log(show(L, /authorize result|reload/));
  });

  // ⑥ no authorize() when isAuthorized is false, and not over the 2-in-60-s limit
  await test('B6: isAuthorized=false after CONTENT_UNAVAILABLE -> authorize() never called, no reload', async () => {
    const h = createGuard();
    await h.advance(5000);
    h.stall(); h.state.playWorks = false;
    const t0 = h.now();
    h.fire('CONTENT_UNAVAILABLE', 'mk-160');
    h.state.authorized = false;
    await h.advance(90000);
    const L = h.since(t0);
    console.log(show(L, /auth|signed out|reload|error-context/));
    assert.strictEqual(h.counts.authorize, 0, 'authorize() not called');
    assert.strictEqual(h.counts.reload, 0, 'signed-out page is not reloaded');
    assert.ok(L.some((l) => /error-context kind=CONTENT_UNAVAILABLE authorized=true/.test(l)));
  });

  await test('B6b: 2 authorize() runs already in the last 60 s -> skipped, page reload as before', async () => {
    const base = Date.parse('2026-12-02T12:00:00Z');
    const h = createGuard({ store: { 'dogakey.authRetry': JSON.stringify({ runs: [base + 30000, base + 35000] }) } });
    await h.advance(5000);
    h.stall(); h.state.playWorks = false;
    const t0 = h.now();
    h.fire('CONTENT_UNAVAILABLE', 'mk-160');
    await h.advance(90000);
    const L = h.since(t0);
    console.log(show(L, /auth|reload/));
    assert.strictEqual(h.counts.authorize, 0);
    assert.strictEqual(h.counts.reload, 1);
    assert.ok(L.some((l) => /auth retry skipped before reload: already ran 2 times in 60 s/.test(l)));
  });

  // ⑦ token values never reach the log; error-context line carries presence, hash and developer token exp only
  await test('B7: error-context line has authorized/utok/devexp, no token values in any guard line', async () => {
    const h = createGuard();
    await h.advance(5000);
    h.stall(); h.state.playWorks = true;
    h.fire('MEDIA_LICENSE', 'mk-007');
    await h.advance(3000);
    h.fire('CONTENT_UNAVAILABLE', 'mk-160');
    await h.advance(1000);
    const ctxLines = h.logText().filter((l) => /auth-trace error-context/.test(l));
    console.log(ctxLines.map((l) => '    ' + l).join('\n'));
    assert.strictEqual(ctxLines.length, 2);
    for (const l of ctxLines) {
      assert.ok(/authorized=true utok=yes/.test(l) && l.includes(`utok-h=${sha6(USER_TOKEN_1)}`) && l.includes('devexp=2027-01-22T03:04:05.000Z'), l);
    }
    assertNoSecrets(h.logText(), 'B7');
  });

  // ---- sign-in check (2nd round) ----------------------------------------------------------------
  // ① Apple 401 seen by authtrace in the same page -> authorize() within 1 s
  await test('R1: Apple 401 (fetch through authtrace) -> signal to the guard -> authorize() within 1 s', async () => {
    const h = createGuard();
    h.ctx.Response = Response;
    h.ctx.fetch = async (u) => (String(u).includes('storefronts') ? new Response(`{"errors":[{"status":"401","x":"${USER_TOKEN_1}"}]}`, { status: 401 }) : new Response('ok', { status: 200 }));
    vm.runInContext(TRACE_SRC, h.ctx);
    h.ctx.__dogakeyAuthTrace.install();
    await h.advance(5000);
    h.stall(); h.state.playWorks = false;
    h.state.authorizeImpl = () => new Promise((r) => { h.state.playWorks = true; r(USER_TOKEN_1); });
    const t0 = h.now();
    await h.ctx.fetch('https://amp-api.music.apple.com/v1/storefronts?limit=1');
    await h.advance(20000);
    const L = h.since(t0);
    console.log(show(L, /auth-trace (fast|http)|recovery #|reload/));
    const auth = h.events.find((e) => e.type === 'authorize');
    assert.ok(auth && auth.at - t0 <= 1000, `authorize within 1 s of the 401, got ${auth && auth.at - t0}`);
    assert.ok(L.some((l) => /auth-trace fast detected kind=http-401 detail=amp-api\.music\.apple\.com\/v1\/storefronts/.test(l)), 'detection line with host/path');
    assert.strictEqual(h.counts.authorize, 1);
    assert.strictEqual(h.counts.reload, 0);
    assertNoSecrets(h.logText(), 'R1');
  });

  await test('R1b: Apple 401 while playing normally -> no authorize(), no song reload', async () => {
    const h = createGuard();
    await h.advance(5000);
    const t0 = h.now();
    h.ctx.__dogakeyOnAppleAuthFail({ status: 401, where: 'amp-api.music.apple.com/v1/me/x' });
    await h.advance(5000);
    const L = h.since(t0);
    console.log(show(L, /auth-trace fast/));
    assert.strictEqual(h.counts.authorize, 0); assert.strictEqual(h.counts.change, 0); assert.strictEqual(h.counts.reload, 0);
    assert.ok(L.some((l) => /stand-down \(401 while playing normally\)/.test(l)));
  });

  // ② authorize() taking 2 s, song reload, playing again: all inside 10 s of the detection (virtual clock)
  await test('R2: detection -> authorize (2 s) -> song reload -> playing within 10 s', async () => {
    const h = createGuard();
    await h.advance(5000);
    h.stall(); h.state.playWorks = false;
    h.state.authorizeImpl = () => new Promise((r) => h.ctx.setTimeout(() => { h.state.userToken = USER_TOKEN_2; h.state.playWorks = true; r(USER_TOKEN_2); }, 2000));
    const t0 = h.now();
    h.fire('CONTENT_UNAVAILABLE', 'mk-160');
    await h.advance(30000);
    const L = h.since(t0);
    console.log(show(L, /auth-trace fast|recovery #/));
    const auth = h.events.find((e) => e.type === 'authorize');
    const change = h.events.find((e) => e.type === 'change');
    const play = h.events.filter((e) => e.type === 'play').pop();
    assert.ok(auth.at - t0 <= 1000, 'authorize within 1 s');
    assert.ok(change && change.at > auth.at && change.at - t0 < 10000, `song reload after authorize, inside 10 s: ${change && change.at - t0}`);
    assert.strictEqual(change.index, 3, 'the current song (index 3) again');
    assert.ok(play && play.at >= change.at);
    const ok = L.find((l) => /auth-trace fast playing again elapsed=(\d+)ms/.test(l));
    const ms = Number(/elapsed=(\d+)ms/.exec(ok)[1]);
    assert.ok(ms <= 10000, `playing again ${ms} ms after detection`);
    assert.ok(L.some((l) => /auth-trace fast authorize result=ok took=2000ms/.test(l)));
    assert.strictEqual(h.counts.reload, 0);
  });

  // ③ isAuthorized false -> authorize() never called (true -> false is detected by the guard within 1 s)
  await test('R3: isAuthorized true -> false (and 401 while signed out) -> detected, authorize() not called, no reload', async () => {
    const h = createGuard();
    await h.advance(5000);
    h.stall(); h.state.playWorks = false;
    const t0 = h.now();
    h.state.authorized = false;
    await h.advance(1000);
    h.ctx.__dogakeyOnAppleAuthFail({ status: 401, where: 'amp-api.music.apple.com/v1/storefronts' });
    await h.advance(30000);
    const L = h.since(t0);
    console.log(show(L, /auth-trace fast|signed out|reload/));
    const det = h.logs.find((l) => l[0] >= t0 && /auth-trace fast detected kind=signed-out/.test(l[1]));
    assert.ok(det && det[0] - t0 <= 1000, `true -> false detected within 1 s, got ${det && det[0] - t0}`);
    assert.strictEqual(h.counts.authorize, 0, 'authorize() not called');
    assert.strictEqual(h.counts.reload, 0, 'signed-out page not reloaded');
    assert.ok(L.some((l) => /authorize skipped: not signed in/.test(l)));
  });

  // ④ authorize() fails -> page reload at once, without the 10 s / 20 s guard steps
  await test('R4: authorize() rejects -> page reload at once (no 12 s / 20 s waits)', async () => {
    const h = createGuard();
    await h.advance(5000);
    h.stall(); h.state.playWorks = false;
    h.state.authorizeImpl = () => Promise.reject(Object.assign(new Error('x'), { errorCode: 'AUTHORIZATION_ERROR' }));
    const t0 = h.now();
    h.fire('CONTENT_UNAVAILABLE', 'mk-160');
    await h.advance(60000);
    const L = h.since(t0);
    console.log(show(L, /auth-trace fast|recovery #|reload|not playing/));
    const rel = h.events.find((e) => e.type === 'reload');
    assert.ok(rel && rel.at - t0 <= 1500, `page reload right away, got ${rel && rel.at - t0}`);
    assert.strictEqual(h.counts.reload, 1);
    assert.strictEqual(h.counts.play, 0, 'no guard play() step before the reload');
    assert.ok(!L.some((l) => /not playing for \d+s/.test(l)), 'no 10 s not-playing step');
    assert.ok(L.some((l) => /authorize result=error-AUTHORIZATION_ERROR/.test(l)));
    assert.deepStrictEqual(L.filter((l) => /recovery #/.test(l)).map((l) => l.replace(/.*recovery (#\d+ \([^)]*\)).*/, '$1')), ['#1 (reload page)']);
  });

  // ⑤ no duplicate run for the same failure; at most 2 authorize() in 60 s
  await test('R5: mk-160 + 401 + mk-160 together -> one run; third failure within 60 s -> authorize() skipped', async () => {
    const h = createGuard();
    await h.advance(5000);
    let n = 0;
    h.state.authorizeImpl = () => { n++; h.state.playWorks = true; return Promise.resolve(USER_TOKEN_1); };
    const failOnce = async () => { h.stall(); h.state.playWorks = false; h.fire('CONTENT_UNAVAILABLE', 'mk-160'); h.ctx.__dogakeyOnAppleAuthFail({ status: 401, where: 'amp-api.music.apple.com/v1/storefronts' }); h.fire('CONTENT_UNAVAILABLE', 'mk-160'); };
    const t0 = h.now();
    await failOnce();
    await h.advance(15000);
    assert.strictEqual(h.counts.authorize, 1, 'one authorize() for three signals');
    assert.ok(h.since(t0).filter((l) => /already running/.test(l)).length === 2, 'two signals ignored while running');
    await failOnce();
    await h.advance(15000);
    assert.strictEqual(h.counts.authorize, 2);
    const t2 = h.now();
    await failOnce();
    await h.advance(3000);
    const L = h.since(t0);
    console.log(show(L, /auth-trace fast (detected|authorize|playing|reload)|recovery #/));
    assert.strictEqual(h.counts.authorize, 2, 'third authorize() within 60 s not called');
    assert.ok(h.since(t2).some((l) => /authorize skipped: authorize\(\) already ran 2 times in 60 s/.test(l)));
    assert.strictEqual(n, 2);
  });

  // ⑥ no token material in any line of the runs above (also checked inside R1/B5); one more with a changing token
  await test('R6: sign-in check lines carry hashes only, no token values', async () => {
    const h = createGuard();
    await h.advance(5000);
    h.stall(); h.state.playWorks = false;
    h.state.authorizeImpl = () => { h.state.userToken = USER_TOKEN_2; return Promise.resolve(USER_TOKEN_2); };
    h.fire('CONTENT_UNAVAILABLE', 'mk-160');
    await h.advance(20000);
    const fast = h.logText().filter((l) => /auth-trace fast/.test(l));
    console.log(fast.map((l) => '    ' + l.slice(0, 170)).join('\n'));
    assert.ok(fast.length >= 5);
    assertNoSecrets(h.logText(), 'R6');
    assertNoSecrets(JSON.parse(h.store.get('dogakey.log') || '[]'), 'R6 stored log');
  });

  // ---- authtrace ----------------------------------------------------------------------------------
  await test('B7/trace: authtrace logs doc-start, MusicKit, first sign-in, token changes, events, failed Apple responses; no token values', async () => {
    let vnow = Date.parse('2026-12-02T12:00:00Z');
    const timers = []; let tid = 0;
    class FDate extends Date { constructor(...a) { if (a.length) super(...a); else super(vnow); } static now() { return vnow; } }
    const logs = [];
    const listeners = {};
    const st = { authorized: false, tok: null };
    const inst = {
      get isAuthorized() { return st.authorized; }, get musicUserToken() { return st.tok; }, developerToken: DEV_TOKEN, storefrontCountryCode: 'kr',
      addEventListener(n, f) { (listeners[n] = listeners[n] || []).push(f); },
    };
    const MK = { version: '3.2.1', PlaybackStates: { none: 0, loading: 1, playing: 2, paused: 3, stopped: 4 }, getInstance: () => inst };
    const pageReads = [];
    const realFetch = async (u) => {
      if (String(u).includes('storefronts')) return new Response(`{"errors":[{"status":"401","detail":"bad ${USER_TOKEN_1}","auth":"Bearer ${USER_TOKEN_1}","jwt":"${DEV_TOKEN}"}]}`, { status: 401 });
      if (String(u).includes('example.org')) return new Response('nope', { status: 500 });
      return new Response('ok', { status: 200 });
    };
    class FakeXHR {
      constructor() { this.l = {}; this.status = 0; this.responseType = ''; this.responseText = ''; this.responseURL = ''; }
      addEventListener(n, f) { this.l[n] = f; }
      send() { this.status = 503; this.responseText = 'Service Unavailable. '.repeat(20); this.responseURL = this.u; this.l.loadend && this.l.loadend(); }
    }
    FakeXHR.prototype.open = function (m, u) { this.u = u; };
    const ctx = {
      console: { info: (...a) => logs.push([vnow, a.join(' ')]), warn() {}, log() {} },
      location: { host: 'music.apple.com', pathname: '/kr/home', href: 'https://music.apple.com/kr/home' },
      fetch: realFetch, XMLHttpRequest: FakeXHR, Response, URL, Promise, JSON, Math, Object, String, Number, Array, RegExp, Error,
      crypto: fakeCrypto, TextEncoder, Uint8Array, atob: (s) => Buffer.from(s, 'base64').toString('binary'),
      setTimeout: (fn, ms) => { timers.push({ id: ++tid, at: vnow + (ms || 0), fn }); return tid; },
      Date: FDate,
    };
    ctx.window = ctx; ctx.globalThis = ctx;
    vm.createContext(ctx);
    vm.runInContext(TRACE_SRC, ctx);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(ctx.__dogakeyAuthTrace.install())), { installed: true });
    const flush = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); await new Promise((r) => setImmediate(r)); };
    async function advance(ms) {
      const end = vnow + ms;
      while (vnow < end) {
        const next = timers.reduce((a, t) => (!a || t.at < a.at ? t : a), null);
        if (!next || next.at > end) { vnow = end; break; }
        vnow = Math.max(vnow, next.at); timers.splice(timers.indexOf(next), 1);
        next.fn(); await flush();
      }
    }
    await advance(1500);
    ctx.MusicKit = MK; // MusicKit loads 1.5 s after document start
    await advance(1000);
    st.authorized = true; st.tok = USER_TOKEN_1; // signed in 2.5 s after document start
    await advance(1000);
    for (const f of listeners.authorizationStatusDidChange || []) f({ authorizationStatus: 3 });
    for (const f of listeners.playbackStateDidChange || []) f({ oldState: 1, state: 2, nowPlayingItem: { title: 'x' } });
    for (const f of listeners.userTokenDidChange || []) f({ userToken: USER_TOKEN_2 });
    st.tok = USER_TOKEN_2; // token replaced
    await advance(1000);
    // the page's own reader still gets the body after the trace cloned it
    const r = await ctx.fetch('https://amp-api.music.apple.com/v1/storefronts?limit=1&secretq=1');
    pageReads.push(await r.text());
    await ctx.fetch('https://example.org/x?y=1');
    const x = new FakeXHR(); x.open('GET', 'https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/webPlayback?q=2'); x.send();
    await flush(); await flush();
    st.authorized = false; st.tok = null; // signed out
    await advance(1000);
    const L = logs.map((l) => l[1]);
    console.log(L.map((l) => '    ' + l.slice(0, 200)).join('\n'));
    const find = (re) => L.find((l) => re.test(l));
    assert.ok(L.every((l) => l.startsWith('[dogakey] auth-trace ')), 'every line has the auth-trace prefix');
    assert.ok(find(/doc-start \+0ms at=\d\d:\d\d:\d\d\.\d{3} url=music\.apple\.com\/kr\/home/), '1 doc-start');
    // MusicKit was set at +1500 ms; the trace polls every 250 ms, so it is seen at the next poll.
    assert.ok(find(/musickit-global \+1750ms .* version=3\.2\.1/), '2 musickit-global');
    assert.ok(find(/musickit-instance \+1750ms .* dev-tok=present dev-exp=2027-01-22T03:04:05\.000Z/), '2 musickit-instance + dev exp');
    assert.ok(find(/authorized start -> false/), 'initial signed-out state');
    assert.ok(find(/authorized-first \+2750ms .* elapsed=2750ms/), '3 authorized-first with elapsed ms');
    assert.ok(find(new RegExp(`user-tok present h=${sha6(USER_TOKEN_1)} was=none \\+2750ms`)), '4 user-tok appeared');
    assert.ok(find(new RegExp(`user-tok present h=${sha6(USER_TOKEN_2)} was=${sha6(USER_TOKEN_1)}`)), '4 user-tok changed');
    assert.ok(find(new RegExp(`user-tok absent h=none was=${sha6(USER_TOKEN_2)}`)), '4 user-tok gone');
    assert.ok(find(/mk-event authorizationStatusDidChange status=3 authorized=true/), '5 auth event');
    assert.ok(find(/mk-event playbackStateDidChange state=loading\(1\)->playing\(2\)/), '5 playback event');
    assert.ok(find(/mk-event userTokenDidChange utok=present/), '5 token event without its payload');
    assert.ok(find(/authorized true -> false/), 'sign-out seen');
    const http = find(/http 401 GET amp-api\.music\.apple\.com\/v1\/storefronts /);
    assert.ok(http && !/secretq|limit=/.test(http) && /body=\{"errors"/.test(http) && /\[REDACTED\]/.test(http), '6 http 401 without query, body cut: ' + http);
    assert.ok(http.split('body=')[1].length <= 200, '6 body at most 200 chars');
    assert.ok(find(/http 503 GET play\.itunes\.apple\.com\/WebObjects\/MZPlay\.woa\/wa\/webPlayback .* body=(Service Unavailable\. ){9}Service Una$/), '6 XHR 503 with 200-char body');
    assert.ok(!find(/example\.org/), 'non-Apple host not logged');
    assert.ok(pageReads[0].includes('"errors"'), 'page still reads the response body');
    assertNoSecrets(L, 'authtrace');
  });

  // ---- keydelay -----------------------------------------------------------------------------------
  await test('B8: keydelay on by default (20 s, maxPending 6), off only with enabled:false', async () => {
    delete require.cache[KEYDELAY_PATH];
    const kd = require(KEYDELAY_PATH);
    assert.deepStrictEqual(kd.resolveConfig(null), { enabled: true, delayMs: 20000, mode: 'immediate', maxPending: 6 });
    assert.deepStrictEqual(kd.resolveConfig({}), { enabled: true, delayMs: 20000, mode: 'immediate', maxPending: 6 });
    assert.strictEqual(kd.resolveConfig({ enabled: false }), null);
    assert.deepStrictEqual(kd.resolveConfig({ enabled: true, delayMs: 4000, mode: 'deferred', maxPending: 3 }), { enabled: true, delayMs: 4000, mode: 'deferred', maxPending: 3 });
    // The doc-start block from main.js, run as the page would run it.
    const m = /`(if \(window === window\.top\) \{ try \{\n  let cfg = null;[\s\S]*?keydelay start failed[^`]*)`/.exec(MAIN_SRC);
    assert.ok(m, 'keydelay doc-start block found in main.js');
    const block = m[1].replace('${KEYDELAY}', fs.readFileSync(KEYDELAY_PATH, 'utf8'));
    const runBlock = (stored) => {
      const out = [];
      class MediaKeySession { close() { return Promise.resolve(); } remove() { return Promise.resolve(); } }
      const ctx = { console: { info: (s) => out.push(s), warn: (s, e) => out.push('WARN ' + s + ' ' + e) }, localStorage: { getItem: () => stored }, MediaKeySession, setTimeout, clearTimeout, Promise, Date, Math, JSON, Object, Number, String, Array, Error, Map, Set, WeakMap, WeakSet, Symbol };
      ctx.window = ctx; ctx.top = ctx; ctx.globalThis = ctx;
      vm.createContext(ctx);
      vm.runInContext(block, ctx);
      return out;
    };
    const none = runBlock(null), off = runBlock('{"enabled":false}'), custom = runBlock('{"enabled":true,"delayMs":4000}'), bad = runBlock('{oops');
    console.log('    no setting   :', none.filter((s) => /keydelay (on|off|not)/.test(s)).join(' | '));
    console.log('    enabled:false:', off.join(' | '));
    console.log('    delayMs 4000 :', custom.filter((s) => /keydelay (on|off|not)/.test(s)).join(' | '));
    console.log('    broken JSON  :', bad.filter((s) => /keydelay (on|off|not)/.test(s)).join(' | '));
    assert.ok(none.includes('[dogakey] keydelay on delayMs=20000 mode=immediate maxPending=6'));
    assert.deepStrictEqual(off, ['[dogakey] keydelay off (dogakey.keydelay enabled:false)']);
    assert.ok(custom.includes('[dogakey] keydelay on delayMs=4000 mode=immediate maxPending=6'));
    assert.ok(bad.includes('[dogakey] keydelay on delayMs=20000 mode=immediate maxPending=6'));
  });

  console.log(`ALL ${passed} TESTS PASSED`);
})().catch((e) => { console.error('TEST FAILED:', e && e.stack || e); process.exit(1); });
