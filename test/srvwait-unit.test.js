'use strict';
// Isolated Node tests (mocked MusicKit, virtual clock, fake network) for server-wait behavior and outage replay.
// 가짜 MusicKit·가짜 시간·가짜 네트워크로 서버 대기 동작과 무응답 장애 재연을 검증한다.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const nodeCrypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const GUARD_SRC = fs.readFileSync(path.join(ROOT, 'src', 'guard', 'player-guard.js'), 'utf8');
const srvwaitMain = require(path.join(ROOT, 'src', 'guard', 'srvwait-main.js'));

const SECRET_TOKEN = 'MUT_SUPER_SECRET_TOKEN_9876543210ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890';
const SECRET_COOKIE = 'media-user-token=COOKIE_SECRET_XYZ1234567890; itunes_session=SESS_999999';
const SECRET_QUERY = 'dsid=12345678&token=' + SECRET_TOKEN;

const fakeCrypto = {
  subtle: {
    digest: async (_alg, data) => {
      const h = nodeCrypto.createHash('sha256').update(Buffer.from(data)).digest();
      return h.buffer.slice(h.byteOffset, h.byteOffset + h.byteLength);
    },
  },
};

function createHarness(opts = {}) {
  let vnow = Date.parse(opts.startIso || '2026-12-04T04:44:00Z');
  const timers = [];
  let tid = 0;
  const store = new Map(Object.entries(opts.store || {}));
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  class FDate extends Date {
    constructor(...a) { if (a.length) super(...a); else super(vnow); }
    static now() { return vnow; }
  }

  const items = Array.from({ length: 30 }, (_, i) => ({
    id: String(2000 + i),
    title: i === 2 ? '행복' : 'Song ' + i,
    playParams: { catalogId: String(2000 + i) },
  }));
  const state = {
    items,
    position: 1,
    playbackState: 2,
    startedAt: vnow,
    fixedTime: null,
    elOffset: 100,
    authorized: true,
    userToken: SECRET_TOKEN,
    playWorks: true,
    playDelayMs: 0,
    errorOnPlay: null,
  };
  const counts = { play: 0, change: 0, reload: 0, nudge: 0, audioPause: 0, probe: 0 };
  const events = [];
  const logs = [];
  const probeCalls = [];
  const kitListeners = {};
  const audioListeners = {};
  const docListeners = {};
  const domById = new Map();
  let reloadRequested = false;

  const mkEl = (tag) => {
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      id: '',
      textContent: '',
      style: {},
      children: [],
      dataset: {},
      appendChild(child) {
        this.children.push(child);
        if (child && child.id) domById.set(child.id, child);
        return child;
      },
      remove() {
        if (this.id) domById.delete(this.id);
        for (const c of this.children) if (c && c.id) domById.delete(c.id);
      },
      querySelector(sel) {
        if (sel.startsWith('#')) return domById.get(sel.slice(1)) || null;
        return null;
      },
      closest() { return null; },
      getAttribute() { return ''; },
    };
    return el;
  };

  const audioEl = {
    id: 'apple-music-player',
    readyState: 4,
    networkState: 1,
    paused: false,
    seeking: false,
    isConnected: true,
    duration: 240,
    playbackRate: 1,
    error: null,
    currentSrc: 'blob:https://music.apple.com/test',
    mediaKeys: {},
    webkitAudioDecodedByteCount: 100,
    buffered: { length: 1, start: () => 0, end: () => 220 },
    get currentTime() {
      return state.fixedTime !== null ? state.elOffset + state.fixedTime : state.elOffset + ((vnow - state.startedAt) / 1000) % 200;
    },
    set currentTime(v) {
      counts.nudge++;
      events.push({ at: vnow, type: 'seek', to: v });
    },
    pause() { counts.audioPause++; },
    async play() {},
    addEventListener(ev, fn) { (audioListeners[ev] = audioListeners[ev] || []).push(fn); },
  };
  domById.set('apple-music-player', audioEl);

  const emitAudio = (ev, payload) => { for (const f of audioListeners[ev] || []) f(payload || {}); };
  const emitKit = (ev, payload) => { for (const f of kitListeners[ev] || []) f(payload || {}); };
  const emitDoc = (ev, payload) => { for (const f of docListeners[ev] || []) f(payload || {}); };

  const queueObj = {
    get items() { return state.items; },
    get position() { return state.position; },
    remove: async (i) => { state.items.splice(i, 1); },
  };

  const m = {
    get isAuthorized() { return state.authorized; },
    repeatMode: 2,
    shuffleMode: 0,
    previewOnly: false,
    storefrontCountryCode: 'kr',
    storefrontId: 'kr',
    get musicUserToken() { return state.authorized ? state.userToken : null; },
    developerToken: 'eyJhbGciOiJFUzI1NiJ9.eyJleHAiOjE4OTM0NTYwMDB9.SIG',
    get queue() { return queueObj; },
    get playbackState() { return state.playbackState; },
    get currentPlaybackTime() { return state.fixedTime !== null ? state.fixedTime : ((vnow - state.startedAt) / 1000) % 200; },
    get currentPlaybackTimeRemaining() { return Math.max(0, 200 - this.currentPlaybackTime); },
    get nowPlayingItem() { return state.items[state.position] || null; },
    api: {
      music: async (url) => (/storefront/.test(url)
        ? { data: { data: [{ id: 'kr' }] } }
        : { data: { data: state.items.map((it) => ({ id: it.playParams.catalogId })) } }),
    },
    changeToMediaAtIndex: async (i) => {
      counts.change++;
      events.push({ at: vnow, type: 'change', index: i });
      state.position = i;
    },
    play: async () => {
      counts.play++;
      events.push({ at: vnow, type: 'play' });
      if (state.errorOnPlay) {
        emitKit('mediaPlaybackError', state.errorOnPlay);
        return;
      }
      if (state.playWorks) {
        const resume = () => {
          state.playbackState = 2;
          state.startedAt = vnow - (state.fixedTime || 10) * 1000;
          state.fixedTime = null;
          audioEl.readyState = 4;
          audioEl.paused = false;
        };
        if (state.playDelayMs > 0) {
          ctx.setTimeout(resume, state.playDelayMs);
        } else {
          resume();
        }
      }
    },
    setQueue: async () => queueObj,
    playLater: async () => {},
    addEventListener(ev, fn) { (kitListeners[ev] = kitListeners[ev] || []).push(fn); },
  };

  const document = {
    body: {
      appendChild(el) { if (el && el.id) domById.set(el.id, el); return el; },
    },
    getElementById: (id) => domById.get(id) || null,
    createElement: (tag) => mkEl(tag),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(ev, fn) { (docListeners[ev] = docListeners[ev] || []).push(fn); },
  };

  const ctx = {
    document,
    localStorage,
    console: { info: (...a) => logs.push([vnow, a.join(' ')]), warn: (...a) => logs.push([vnow, a.join(' ')]), log() {} },
    navigator: { onLine: true },
    fetch: async () => ({}),
    AbortController,
    URL,
    Promise,
    JSON,
    Math,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    RegExp,
    Error,
    Symbol,
    crypto: fakeCrypto,
    TextEncoder,
    Uint8Array,
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    location: {
      href: 'https://music.apple.com/kr/library/playlist/p.EXAMPLE0001',
      pathname: '/kr/library/playlist/p.EXAMPLE0001',
      origin: 'https://music.apple.com',
      search: '',
      reload() { counts.reload++; events.push({ at: vnow, type: 'reload' }); reloadRequested = true; },
      set href(v) { counts.reload++; events.push({ at: vnow, type: 'reload', url: v }); reloadRequested = true; },
    },
    setTimeout: (fn, ms) => { timers.push({ id: ++tid, at: vnow + Math.max(0, ms || 0), fn }); return tid; },
    clearTimeout: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    setInterval: (fn, ms) => { timers.push({ id: ++tid, at: vnow + ms, fn, every: ms }); return tid; },
    clearInterval: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    Date: FDate,
  };
  ctx.window = ctx;
  ctx.window.postMessage = () => {};
  ctx.window.MusicKit = { getInstance: () => m };

  // Fake main-process probe handler wired to the virtual clock.
  // 가짜 시간에 맞춰 동작하는 main 프로세스 재확인 핸들러.
  let probeHandler = opts.probeHandler || (() => ({ ok: false, status: 0, result: 'timeout', delayMs: 0 }));
  ctx.window.__dogakeySrvWaitProbe = (req) => {
    counts.probe++;
    const at = vnow;
    probeCalls.push({ at, id: req.id, n: req.n });
    const plan = probeHandler({ at, id: req.id, n: req.n });
    const delay = plan.delayMs || 0;
    return new Promise((resolve) => {
      if (delay > 0) {
        ctx.setTimeout(() => resolve({ ok: !!plan.ok, status: plan.status || 0, result: plan.result, ms: delay }), delay);
      } else {
        resolve({ ok: !!plan.ok, status: plan.status || 0, result: plan.result, ms: plan.ms != null ? plan.ms : 50 });
      }
    });
  };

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

  // Feed a raw webRequest event through srvwait-main.js to verify host/path filtering and sanitization too.
  // 실제 main 프로세스 필터링과 토큰 제거까지 검증하기 위해 srvwait-main.js를 거쳐 네트워크 이벤트를 주입한다.
  const fakeWc = {
    isDestroyed: () => false,
    executeJavaScript: (code) => { vm.runInContext(code, ctx); return Promise.resolve(); },
  };
  const mainBridge = srvwaitMain.attachSrvWaitMain(fakeWc);

  return {
    state,
    counts,
    events,
    logs,
    probeCalls,
    audioEl,
    domById,
    ctx,
    now: () => vnow,
    advance,
    emitAudio,
    emitKit,
    emitDoc,
    setProbeHandler: (fn) => { probeHandler = fn; },
    netEvent: (ev) => mainBridge.onWebEvent(Object.assign({ at: vnow }, ev)),
    banner: () => domById.get('dogakey-srvwait') || null,
    bannerText: () => {
      const b = domById.get('dogakey-srvwait');
      if (!b) return '';
      return (b._textEl ? b._textEl.textContent : b.textContent) || '';
    },
    logLines: () => logs.map((l) => l[1]),
    stop: () => { if (ctx.window.__dogakeyStop) ctx.window.__dogakeyStop(); },
  };
}

let passed = 0;
async function runTest(name, fn) {
  await fn();
  passed++;
  console.log('PASS', name);
}

(async () => {
  // ① 5 s pending license request -> enter srv-wait within 5 s; step0/step1/step2/reload all 0.
  // ① 허가 요청 5초 무응답 → 5초 안에 서버 대기 진입, step0·step1·step2·reload 모두 0회.
  await runTest('C1-1: 5s pending license request -> srv-wait within 5s, step0/1/2/reload=0', async () => {
    const h = createHarness();
    await h.advance(3000); // started = true
    const t0 = h.now();
    h.state.playbackState = 1;
    h.state.fixedTime = 12;
    h.audioEl.readyState = 2;
    h.netEvent({
      phase: 'start',
      id: 'req-1',
      url: 'https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/acquireWebPlaybackLicense?' + SECRET_QUERY,
    });
    h.emitAudio('waitingforkey');
    await h.advance(5100);
    const enterLine = h.logs.find((l) => /srv-wait enter reason=pending/.test(l[1]));
    assert.ok(enterLine, 'must enter srv-wait on 5s pending');
    assert.ok(enterLine[0] - t0 <= 5000, `entered within 5000ms, got ${enterLine[0] - t0}ms`);
    await h.advance(25000);
    assert.strictEqual(h.counts.nudge, 0, 'step0 seek must be 0');
    assert.strictEqual(h.counts.change, 0, 'step1 changeToMediaAtIndex must be 0');
    assert.strictEqual(h.counts.reload, 0, 'step2/guard reload must be 0');
    assert.ok(!h.logLines().some((l) => /fastfix step[012]/.test(l)), 'no fastfix step0/1/2 logs');
    console.log('    ' + enterLine[1]);
    h.stop();
  });

  // ② ERR_CONNECTION_TIMED_OUT and HTTP 5xx each trigger srv-wait.
  // ② ERR_CONNECTION_TIMED_OUT과 HTTP 5xx 각각 서버 대기 진입.
  await runTest('C1-2: ERR_CONNECTION_TIMED_OUT and HTTP 5xx each enter srv-wait', async () => {
    const h1 = createHarness();
    await h1.advance(3000);
    h1.netEvent({
      phase: 'error',
      id: 'e1',
      url: 'https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/widevineCert?' + SECRET_QUERY,
      error: 'net::ERR_CONNECTION_TIMED_OUT',
      durMs: 21000,
    });
    const l1 = h1.logLines().find((l) => /srv-wait enter reason=net-err err=ERR_CONNECTION_TIMED_OUT/.test(l));
    assert.ok(l1, 'ERR_CONNECTION_TIMED_OUT enters srv-wait');
    assert.ok(h1.banner(), 'banner shown on ERR_CONNECTION_TIMED_OUT');
    console.log('    ' + l1);
    h1.stop();

    const h2 = createHarness();
    await h2.advance(3000);
    h2.netEvent({
      phase: 'done',
      id: 'e2',
      url: 'https://play.music.apple.com/WebObjects/MZPlay.woa/wa/webPlayback?' + SECRET_QUERY,
      status: 503,
      durMs: 420,
    });
    const l2 = h2.logLines().find((l) => /srv-wait enter reason=http-5xx status=503/.test(l));
    assert.ok(l2, 'HTTP 503 enters srv-wait');
    assert.ok(h2.banner(), 'banner shown on 503');
    console.log('    ' + l2);
    h2.stop();
  });

  // ③ Probe backoff intervals follow 5s -> 10s -> 20s -> 30s -> 30s on virtual clock.
  // ③ 확인 간격이 가짜 시간 기준으로 5·10·20·30초 순서로 동작한다.
  await runTest('C1-3: probe intervals follow 5s, 10s, 20s, 30s, 30s', async () => {
    const h = createHarness({
      probeHandler: () => ({ ok: false, status: 0, result: 'timeout', delayMs: 0, ms: 4000 }),
    });
    await h.advance(3000);
    const tEnter = h.now();
    h.netEvent({
      phase: 'error',
      id: 'e3',
      url: 'https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/widevineCert',
      error: 'net::ERR_CONNECTION_RESET',
      durMs: 1000,
    });
    await h.advance(100000);
    assert.ok(h.probeCalls.length >= 5, `expected >= 5 probes, got ${h.probeCalls.length}`);
    const gaps = [
      h.probeCalls[0].at - tEnter,
      h.probeCalls[1].at - h.probeCalls[0].at,
      h.probeCalls[2].at - h.probeCalls[1].at,
      h.probeCalls[3].at - h.probeCalls[2].at,
      h.probeCalls[4].at - h.probeCalls[3].at,
    ];
    assert.deepStrictEqual(gaps, [5000, 10000, 20000, 30000, 30000], `unexpected probe gaps: ${gaps.join(',')}`);
    console.log('    probe gaps (ms):', gaps.join(', '));
    h.stop();
  });

  // ④ 3rd probe answers -> play() called once -> playback resumes -> banner shows reconnected then closes; no local recovery.
  // ④ 3번째 확인에서 응답 → play() 1회 호출 후 재생되면 띠가 「다시 연결되었습니다」 표시 뒤 닫히고 기존 복구 0회.
  await runTest('C1-4: 3rd probe succeeds -> play() once -> banner closes, no local recovery', async () => {
    const h = createHarness({
      probeHandler: ({ n }) => (n === 3
        ? { ok: true, status: 200, result: 'http-200', delayMs: 0, ms: 120 }
        : { ok: false, status: 503, result: 'http-503', delayMs: 0, ms: 300 }),
    });
    await h.advance(3000);
    h.state.playbackState = 1;
    h.state.fixedTime = 30;
    h.audioEl.readyState = 2;
    h.netEvent({
      phase: 'done',
      id: 'e4',
      url: 'https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/acquireWebPlaybackLicense',
      status: 502,
      durMs: 500,
    });
    await h.advance(36500); // 5+10+20=35s probe #3 -> play() -> playback detected within 1s
    assert.strictEqual(h.counts.probe, 3, 'stopped probing after 3rd probe');
    assert.strictEqual(h.counts.play, 1, 'play() called exactly once');
    assert.strictEqual(h.counts.change, 0, 'no step1');
    assert.strictEqual(h.counts.nudge, 0, 'no step0');
    assert.strictEqual(h.counts.reload, 0, 'no reload');
    assert.strictEqual(h.bannerText(), '다시 연결되었습니다', 'reconnected banner shown');
    await h.advance(3500); // 3s later banner closes
    assert.strictEqual(h.banner(), null, 'banner closed after 3s');
    const exitLine = h.logLines().find((l) => /srv-wait exit reason=recovered/.test(l));
    assert.ok(exitLine, 'exit recovered logged');
    console.log('    ' + exitLine);
    h.stop();
  });

  // ⑤ Server answers, play() does not resume within 5s -> fastfix step1 called once.
  // ⑤ 서버 응답 뒤 5초 안에 재생되지 않으면 fastfix step1이 1번 호출된다.
  await runTest('C1-5: probe succeeds but no playback in 5s -> fastfix step1 called once', async () => {
    const h = createHarness({
      probeHandler: () => ({ ok: true, status: 200, result: 'http-200', delayMs: 0, ms: 80 }),
    });
    await h.advance(3000);
    h.state.playbackState = 1;
    h.state.fixedTime = 40;
    h.state.playWorks = false;
    h.audioEl.readyState = 2;
    h.netEvent({
      phase: 'error',
      id: 'e5',
      url: 'https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/acquireWebPlaybackLicense',
      error: 'net::ERR_CONNECTION_TIMED_OUT',
      durMs: 8000,
    });
    await h.advance(10500); // 5s probe + 5s recover watch -> fallback to step1
    assert.strictEqual(h.counts.change, 1, 'step1 changeToMediaAtIndex called once');
    const step1Lines = h.logLines().filter((l) => /fastfix step1 retry-song/.test(l));
    assert.strictEqual(step1Lines.length, 1, 'fastfix step1 logged once');
    const exitLine = h.logLines().find((l) => /srv-wait exit reason=fallback-step1/.test(l));
    assert.ok(exitLine, 'exit fallback-step1 logged');
    console.log('    ' + exitLine);
    console.log('    ' + step1Lines[0]);
    h.stop();
  });

  // ⑥ User pause and user next-track each cancel srv-wait, close banner, and stop probes.
  // ⑥ 서버 대기 중 사용자 일시정지·다음 곡 조작 시 대기가 풀리고 띠가 닫히며 확인 요청이 멈춘다.
  await runTest('C1-6: user pause and user next-track exit srv-wait and stop probes', async () => {
    // 6a: user pause
    const h1 = createHarness();
    await h1.advance(3000);
    h1.state.playbackState = 1;
    h1.state.fixedTime = 20;
    h1.netEvent({
      phase: 'error',
      id: 'u1',
      url: 'https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/widevineCert',
      error: 'net::ERR_CONNECTION_TIMED_OUT',
      durMs: 6000,
    });
    await h1.advance(6000); // 1 probe happened
    const probesBeforePause = h1.counts.probe;
    assert.strictEqual(probesBeforePause, 1);
    h1.state.playbackState = 3; // paused by user
    h1.emitKit('playbackStateDidChange', { state: 3 });
    await h1.advance(40000);
    assert.strictEqual(h1.banner(), null, 'banner closed on user pause');
    assert.strictEqual(h1.counts.probe, probesBeforePause, 'probes stopped after user pause');
    assert.ok(h1.logLines().some((l) => /srv-wait exit reason=user-pause/.test(l)), 'user-pause exit logged');
    h1.stop();

    // 6b: user next track
    const h2 = createHarness();
    await h2.advance(3000);
    h2.state.playbackState = 1;
    h2.state.fixedTime = 20;
    h2.netEvent({
      phase: 'error',
      id: 'u2',
      url: 'https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/widevineCert',
      error: 'net::ERR_NAME_NOT_RESOLVED',
      durMs: 6000,
    });
    await h2.advance(6000);
    const probesBeforeNext = h2.counts.probe;
    assert.strictEqual(probesBeforeNext, 1);
    h2.state.position = 2; // user pressed next
    h2.emitKit('queuePositionDidChange', {});
    await h2.advance(40000);
    assert.strictEqual(h2.banner(), null, 'banner closed on user next');
    assert.strictEqual(h2.counts.probe, probesBeforeNext, 'probes stopped after user next');
    assert.ok(h2.logLines().some((l) => /srv-wait exit reason=user-track-change/.test(l)), 'user-track-change exit logged');
    h2.stop();
  });

  // ⑦ After 30 minutes without response -> 60s probe interval, "30분째 응답 없음" banner, reload=0.
  // ⑦ 30분 경과 후 60초 간격으로 확인하고 띠에 「30분째 응답 없음」을 표시하며 reload는 0회다.
  await runTest('C1-7: 30m elapsed -> 60s probe interval, 30m message, reload=0', async () => {
    const h = createHarness({
      probeHandler: () => ({ ok: false, status: 0, result: 'timeout', delayMs: 0, ms: 4000 }),
    });
    await h.advance(3000);
    h.state.playbackState = 1;
    h.state.fixedTime = 15;
    const tEnter = h.now();
    h.netEvent({
      phase: 'error',
      id: 'l1',
      url: 'https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/acquireWebPlaybackLicense',
      error: 'net::ERR_INTERNET_DISCONNECTED',
      durMs: 5000,
    });
    await h.advance(33 * 60000);
    assert.strictEqual(h.counts.reload, 0, 'reload must be 0 even after 33 minutes');
    assert.ok(h.bannerText().includes('30분째 응답 없음'), `expected 30m text, got: ${h.bannerText()}`);
    const after30 = h.probeCalls.filter((p) => p.at >= tEnter + 30 * 60000);
    assert.ok(after30.length >= 3, `expected >=3 probes after 30m, got ${after30.length}`);
    const lateGaps = [after30[1].at - after30[0].at, after30[2].at - after30[1].at];
    assert.deepStrictEqual(lateGaps, [60000, 60000], `expected 60s gaps after 30m, got ${lateGaps.join(',')}`);
    console.log('    banner:', h.bannerText());
    console.log('    gaps after 30m (ms):', lateGaps.join(', '));
    h.stop();
  });

  // ⑧ Zero duplicate play() calls between srv-wait and MEDIA_LICENSE retry.
  // ⑧ 서버 대기와 MEDIA_LICENSE 재시도 사이에 play() 중복 호출이 0이다.
  await runTest('C1-8: no duplicate play() with MEDIA_LICENSE retry', async () => {
    const h = createHarness({
      probeHandler: () => ({ ok: true, status: 200, result: 'http-200', delayMs: 0, ms: 100 }),
    });
    await h.advance(3000);
    h.state.playbackState = 1;
    h.state.fixedTime = 25;
    // MEDIA_LICENSE fires first, then ERR_CONNECTION_TIMED_OUT arrives 200ms later (before 1s retry).
    h.emitKit('mediaPlaybackError', { errorCode: 'MEDIA_LICENSE', name: 'MKError', message: 'MKError [mk-007] MEDIA_LICENSE' });
    await h.advance(200);
    h.netEvent({
      phase: 'error',
      id: 'dup1',
      url: 'https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/widevineCert',
      error: 'net::ERR_CONNECTION_TIMED_OUT',
      durMs: 12000,
    });
    // Another MEDIA_LICENSE fires while in srv-wait.
    h.emitKit('mediaPlaybackError', { errorCode: 'MEDIA_SESSION', name: 'MKError', message: 'MKError [mk-007] MEDIA_KEY' });
    await h.advance(10000);
    assert.strictEqual(h.counts.play, 1, `expected exactly 1 play() call, got ${h.counts.play}`);
    assert.ok(h.logLines().some((l) => /license retry stand-down \(server wait active\)/.test(l)), 'license retry stood down');
    h.stop();
  });

  // ⑨ No token or cookie values in logs or probe requests.
  // ⑨ 로그와 재확인 요청에 토큰·쿠키 값이 전혀 남지 않는다.
  await runTest('C1-9: no token or cookie values in logs or probe requests', async () => {
    // 9a: probeCert sends no Cookie or Authorization headers
    let capturedHeaders = null;
    const probeRes = await srvwaitMain.probeCert({
      url: 'https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/widevineCert',
      httpGet: (_url, opts, cb) => {
        capturedHeaders = opts.headers || {};
        cb({ statusCode: 400, resume() {} });
        return { on() {}, destroy() {} };
      },
    });
    assert.strictEqual(probeRes.ok, true, '4xx counts as server reachable');
    assert.strictEqual(capturedHeaders.Cookie, undefined, 'no Cookie header');
    assert.strictEqual(capturedHeaders.Authorization, undefined, 'no Authorization header');
    assert.strictEqual(capturedHeaders['Media-User-Token'], undefined, 'no Media-User-Token header');

    // 9b: logs never contain token, cookie, or query parameters
    const h = createHarness();
    await h.advance(3000);
    h.netEvent({
      phase: 'error',
      id: 'sec1',
      url: `https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/acquireWebPlaybackLicense?${SECRET_QUERY}&cookie=${encodeURIComponent(SECRET_COOKIE)}`,
      error: 'net::ERR_CONNECTION_TIMED_OUT',
      durMs: 15000,
    });
    await h.advance(6000);
    const joined = h.logLines().join('\n');
    for (const bad of [SECRET_TOKEN, SECRET_TOKEN.slice(0, 20), 'COOKIE_SECRET', 'SESS_999999', 'dsid=12345678']) {
      assert.ok(!joined.includes(bad), `secret leaked to log: ${bad}`);
    }
    h.stop();
  });

  // Outage replay: 15s pending -> timeout -> server recovers -> playback <= 10s, 0 reloads.
  // 무응답 장애 재연: 15초 pending → 시간 초과 → 서버 회복 → 10초 이하 재생, 새로고침 0회.
  await runTest('C2: license-server timeout replay -> srv-wait -> recovers within 10s after timeout clears, reload=0', async () => {
    const h = createHarness({ startIso: '2026-12-04T04:44:40Z' });
    let serverUp = false;
    h.setProbeHandler(() => (serverUp
      ? { ok: true, status: 200, result: 'http-200', delayMs: 200, ms: 200 }
      : { ok: false, status: 0, result: 'timeout', delayMs: 4000, ms: 4000 }));

    await h.advance(8000); // 04:44:48 (started = true, previous song still playing)
    h.netEvent({
      phase: 'start',
      id: 'lic-044448',
      url: 'https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/acquireWebPlaybackLicense',
    });

    await h.advance(15000); // 04:45:03: track boundary, waitingforkey, pending = 15000ms
    h.state.position = 2; // 행복
    h.state.playbackState = 2;
    h.state.fixedTime = 1.0;
    h.audioEl.readyState = 2;
    // play.music.apple.com succeeds in 297ms while play.itunes.apple.com stays pending
    h.netEvent({ phase: 'start', id: 'wp-1', url: 'https://play.music.apple.com/WebObjects/MZPlay.woa/wa/webPlayback' });
    h.netEvent({ phase: 'done', id: 'wp-1', url: 'https://play.music.apple.com/WebObjects/MZPlay.woa/wa/webPlayback', status: 200, durMs: 297 });
    h.emitAudio('waitingforkey');

    // Advance to 04:47:01 (118s later) while play.itunes.apple.com remains unresponsive.
    await h.advance(118000);
    assert.strictEqual(h.counts.reload, 0, '0 reloads during outage');
    assert.strictEqual(h.counts.nudge, 0, '0 step0 seeks during outage');
    assert.strictEqual(h.counts.change, 0, '0 step1 song reloads during outage');

    // 04:47:01: ERR_CONNECTION_TIMED_OUT + MEDIA_SESSION/mk-007, and server recovers right after.
    const tRecoveredStart = h.now();
    serverUp = true;
    h.netEvent({
      phase: 'error',
      id: 'lic-044448',
      url: 'https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/widevineCert',
      error: 'net::ERR_CONNECTION_TIMED_OUT',
      durMs: 133000,
    });
    h.emitKit('mediaPlaybackError', {
      errorCode: 'MEDIA_SESSION',
      name: 'MKError',
      message: 'MEDIA_SESSION; MKError: [mk-007] MEDIA_KEY; TypeError: Failed to fetch',
    });

    await h.advance(15000);
    const playEvt = h.events.find((e) => e.type === 'play');
    assert.ok(playEvt, 'play() must be called after server recovers');
    const recoverMs = playEvt.at - tRecoveredStart;
    assert.ok(recoverMs <= 10000, `expected playback within 10s after timeout clears, got ${recoverMs}ms`);
    assert.strictEqual(h.counts.play, 1, 'single play() call (no duplicate with license retry)');
    assert.strictEqual(h.counts.reload, 0, 'zero page reloads');
    assert.strictEqual(h.counts.nudge, 0, 'zero step0 seeks');
    assert.strictEqual(h.counts.change, 0, 'zero step1 song reloads');
    assert.strictEqual(h.state.playbackState, 2, 'playing again');
    assert.strictEqual(h.banner(), null, 'banner closed after reconnected notice');

    console.log(`    replay recovery after timeout cleared: ${recoverMs}ms (limit <= 10000ms)`);
    for (const line of h.logLines().filter((l) => /srv-wait/.test(l))) {
      console.log('    ' + line.replace('[dogakey] ', ''));
    }
    h.stop();
  });

  console.log(`ALL ${passed} SRVWAIT TESTS PASSED`);
})().catch((e) => {
  console.error('FAIL:', e);
  process.exit(1);
});
