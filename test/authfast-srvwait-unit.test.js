'use strict';
// Isolated Node tests for server-wait vs authFast suppression, host-aware probing, stage reset, and 401-outage replay.
// 서버 대기 중 authFast 억제, 원인 호스트별 재확인, 복구 단계 초기화, 401 동반 무응답 재연을 격리 시험한다.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const nodeCrypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const GUARD_SRC = fs.readFileSync(path.join(ROOT, 'src', 'guard', 'player-guard.js'), 'utf8');
const srvwaitMain = require(path.join(ROOT, 'src', 'guard', 'srvwait-main.js'));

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

  const items = Array.from({ length: 20 }, (_, i) => ({
    id: String(3000 + i),
    title: 'Song ' + i,
    playParams: { catalogId: String(3000 + i) },
  }));
  const state = {
    items,
    position: 1,
    playbackState: 2,
    startedAt: vnow,
    fixedTime: null,
    elOffset: 100,
    authorized: true,
    userToken: 'DUMMY_USER_TOKEN_FOR_TEST',
    playWorks: true,
    authorizeDelayMs: opts.authorizeDelayMs || 0,
    authorizeOk: opts.authorizeOk !== false,
    queueMissing: false,
  };
  const counts = { play: 0, change: 0, reload: 0, nudge: 0, authorize: 0 };
  const events = [];
  const logs = [];
  const httpRequests = [];
  const kitListeners = {};
  const audioListeners = {};
  const docListeners = {};
  const domById = new Map();
  let reloadRequested = false;

  const mkEl = (tag) => ({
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
    querySelector(sel) { return sel.startsWith('#') ? (domById.get(sel.slice(1)) || null) : null; },
    closest() { return null; },
    getAttribute() { return ''; },
  });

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
    pause() {},
    async play() {},
    addEventListener(ev, fn) { (audioListeners[ev] = audioListeners[ev] || []).push(fn); },
  };
  domById.set('apple-music-player', audioEl);

  const emitAudio = (ev, payload) => { for (const f of audioListeners[ev] || []) f(payload || {}); };
  const emitKit = (ev, payload) => { for (const f of kitListeners[ev] || []) f(payload || {}); };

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
    get queue() { return state.queueMissing ? null : queueObj; },
    get playbackState() { return state.playbackState; },
    get currentPlaybackTime() { return state.fixedTime !== null ? state.fixedTime : ((vnow - state.startedAt) / 1000) % 200; },
    get currentPlaybackTimeRemaining() { return Math.max(0, 200 - this.currentPlaybackTime); },
    get nowPlayingItem() { return state.items[state.position] || null; },
    api: {
      music: async (url) => (/storefront/.test(url)
        ? { data: { data: [{ id: 'kr' }] } }
        : { data: { data: state.items.map((it) => ({ id: it.playParams.catalogId })) } }),
    },
    authorize: () => {
      counts.authorize++;
      events.push({ at: vnow, type: 'authorize' });
      return new Promise((resolve, reject) => {
        const done = () => {
          if (state.authorizeOk) resolve('DUMMY_REFRESHED_TOKEN');
          else reject(Object.assign(new Error('auth failed'), { errorCode: 'AUTH_ERR' }));
        };
        if (state.authorizeDelayMs > 0) ctx.setTimeout(done, state.authorizeDelayMs);
        else done();
      });
    },
    changeToMediaAtIndex: async (i) => {
      counts.change++;
      events.push({ at: vnow, type: 'change', index: i });
      state.position = i;
    },
    play: async () => {
      counts.play++;
      events.push({ at: vnow, type: 'play' });
      if (state.playWorks) {
        state.playbackState = 2;
        state.startedAt = vnow - (state.fixedTime || 10) * 1000;
        state.fixedTime = null;
        audioEl.readyState = 4;
        audioEl.paused = false;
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

  let mainBridge = null;
  const ctx = {
    document,
    localStorage,
    console: {
      info: (...a) => {
        const line = a.join(' ');
        logs.push([vnow, line]);
        if (mainBridge) mainBridge.onConsole(line);
      },
      warn: (...a) => logs.push([vnow, a.join(' ')]),
      log() {},
    },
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

  // Wire attachSrvWaitMain to virtual timers and a fake httpGet so host routing is tested end-to-end.
  // 원인 호스트별 라우팅을 종단 간 검증하기 위해 attachSrvWaitMain을 가짜 httpGet과 가상 시간에 연결한다.
  let httpResponder = opts.httpResponder || (() => ({ timeout: true }));
  const fakeWc = {
    isDestroyed: () => false,
    executeJavaScript: (code) => { vm.runInContext(code, ctx); return Promise.resolve(); },
  };
  mainBridge = srvwaitMain.attachSrvWaitMain(fakeWc, {
    probe: (probeOpts) => {
      const url = (probeOpts && probeOpts.url) || srvwaitMain.DEFAULT_PROBE_URL;
      const u = new URL(url);
      const host = u.hostname.toLowerCase();
      httpRequests.push({ at: vnow, url, host });
      const plan = httpResponder({ at: vnow, url, host }) || { timeout: true };
      const delayMs = plan.timeout ? (plan.delayMs || 4000) : (plan.delayMs || 50);
      return new Promise((resolve) => {
        ctx.setTimeout(() => {
          if (plan.timeout) resolve({ ok: false, status: 0, result: 'timeout', ms: delayMs, host });
          else {
            const status = Number(plan.status) || 200;
            const ok = status >= 200 && status < 500;
            resolve({ ok, status, result: `http-${status}`, ms: delayMs, host });
          }
        }, delayMs);
      });
    },
  });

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

  return {
    state,
    counts,
    events,
    logs,
    httpRequests,
    audioEl,
    domById,
    ctx,
    now: () => vnow,
    advance,
    emitAudio,
    emitKit,
    setHttpResponder: (fn) => { httpResponder = fn; },
    netEvent: (ev) => mainBridge.onWebEvent(Object.assign({ at: vnow }, ev)),
    rawNetEvent: (payload) => ctx.window.__dogakeyOnServerNet(payload),
    trigger401: (where) => ctx.window.__dogakeyOnAppleAuthFail({ status: 401, where: where || 'amp-api.music.apple.com/v1/me/storefront' }),
    banner: () => domById.get('dogakey-srvwait') || null,
    logLines: () => logs.map((l) => l[1]),
    stop: () => { mainBridge.dispose(); if (ctx.window.__dogakeyStop) ctx.window.__dogakeyStop(); },
  };
}

let passed = 0;
async function runTest(name, fn) {
  await fn();
  passed++;
  console.log('PASS', name);
}

(async () => {
  // ① 401 during server wait -> authFast 0, reload 0, 1 stand-down log line.
  // ① 서버 대기 중 401 → authFast 0회, 새로고침 0회, stand-down 로그 1줄.
  await runTest('C1: 401 during srv-wait -> authFast 0, reload 0, stand-down log 1 line', async () => {
    const h = createHarness();
    await h.advance(3000);
    h.state.playbackState = 1;
    h.state.fixedTime = 15;
    h.audioEl.readyState = 2;
    h.netEvent({
      phase: 'error',
      id: 't1',
      url: 'https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/acquireWebPlaybackLicense',
      error: 'net::ERR_CONNECTION_TIMED_OUT',
      durMs: 12000,
    });
    h.trigger401('amp-api.music.apple.com/v1/me/storefront');
    await h.advance(20000);
    const standDowns = h.logLines().filter((l) => l.includes('auth-trace fast stand-down (server wait)'));
    assert.strictEqual(standDowns.length, 1, `expected 1 stand-down line, got ${standDowns.length}`);
    assert.strictEqual(h.counts.authorize, 0, 'authorize() must be 0');
    assert.strictEqual(h.counts.reload, 0, 'reload must be 0');
    console.log('    ' + standDowns[0]);
    h.stop();
  });

  // ② CONTENT_UNAVAILABLE during server wait -> authFast 0, reload 0, 1 stand-down log line.
  // ② 서버 대기 중 CONTENT_UNAVAILABLE → authFast 0회, 새로고침 0회, stand-down 로그 1줄.
  await runTest('C2: CONTENT_UNAVAILABLE during srv-wait -> authFast 0, reload 0, stand-down log 1 line', async () => {
    const h = createHarness();
    await h.advance(3000);
    h.state.playbackState = 1;
    h.state.fixedTime = 15;
    h.audioEl.readyState = 2;
    h.netEvent({
      phase: 'done',
      id: 't2',
      url: 'https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/widevineCert',
      status: 503,
      durMs: 800,
    });
    h.emitKit('mediaPlaybackError', { errorCode: 'CONTENT_UNAVAILABLE', name: 'MKError', message: 'MKError [mk-160] CONTENT_UNAVAILABLE' });
    await h.advance(20000);
    const standDowns = h.logLines().filter((l) => l.includes('auth-trace fast stand-down (server wait)'));
    assert.strictEqual(standDowns.length, 1, `expected 1 stand-down line, got ${standDowns.length}`);
    assert.strictEqual(h.counts.authorize, 0, 'authorize() must be 0');
    assert.strictEqual(h.counts.reload, 0, 'reload must be 0');
    console.log('    ' + standDowns[0]);
    h.stop();
  });

  // ③ Server wait enters while authFast is in flight -> authFast aborts, reload 0.
  // ③ authFast 진행 중 서버 대기 진입 → authFast 중단, 새로고침 0회.
  await runTest('C3: srv-wait enters during authFast -> authFast aborted, reload 0', async () => {
    const h = createHarness({ authorizeDelayMs: 3000, authorizeOk: false });
    await h.advance(3000);
    h.state.playbackState = 1;
    h.state.fixedTime = 20;
    h.state.playWorks = false;
    h.audioEl.readyState = 2;
    h.trigger401('amp-api.music.apple.com/v1/me/storefront');
    await h.advance(500);
    assert.strictEqual(h.counts.authorize, 1, 'authFast started authorize()');
    h.netEvent({
      phase: 'error',
      id: 't3',
      url: 'https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/acquireWebPlaybackLicense',
      error: 'net::ERR_CONNECTION_TIMED_OUT',
      durMs: 8000,
    });
    await h.advance(25000);
    assert.strictEqual(h.counts.reload, 0, 'aborted authFast must not reload page');
    assert.strictEqual(h.counts.change, 0, 'aborted authFast must not reload song');
    assert.ok(!h.logLines().some((l) => /auth-trace fast failed.*reloading/.test(l)), 'no authFast reload log');
    console.log('    authFast aborted cleanly on srv-wait enter, reload=0, change=0');
    h.stop();
  });

  // ④ play.music.apple.com outage probes play.music; stays waiting if only play.itunes returns 200.
  // ④ play.music.apple.com 원인일 때 play.music을 확인하며, play.itunes만 200이고 play.music이 시간 초과면 계속 대기한다.
  await runTest('C4: play.music.apple.com outage probes play.music and waits while play.music times out', async () => {
    let musicUp = false;
    const h = createHarness({
      httpResponder: ({ host }) => {
        if (host === 'play.itunes.apple.com') return { status: 200, delayMs: 40 };
        if (host === 'play.music.apple.com') return musicUp ? { status: 200, delayMs: 60 } : { timeout: true, delayMs: 4000 };
        return { timeout: true };
      },
    });
    await h.advance(3000);
    h.state.playbackState = 1;
    h.state.fixedTime = 25;
    h.audioEl.readyState = 2;
    h.netEvent({
      phase: 'done',
      id: 't4',
      url: 'https://play.music.apple.com/WebObjects/MZPlay.woa/wa/webPlayback',
      status: 503,
      durMs: 500,
    });
    await h.advance(25000);
    assert.ok(h.httpRequests.length >= 2, `expected >=2 probes, got ${h.httpRequests.length}`);
    assert.ok(h.httpRequests.every((r) => r.host === 'play.music.apple.com'), `all probes must target play.music.apple.com, got ${h.httpRequests.map((r) => r.host).join(',')}`);
    assert.ok(h.httpRequests.every((r) => r.url === 'https://play.music.apple.com/WebObjects/MZPlay.woa/wa/widevineCert'), 'probe URL must use widevineCert on play.music.apple.com');
    assert.ok(h.banner(), 'still waiting while play.music times out');
    assert.strictEqual(h.counts.play, 0, 'must not play while play.music is down');
    assert.strictEqual(h.counts.reload, 0, 'reload=0');

    musicUp = true;
    await h.advance(35000);
    assert.strictEqual(h.counts.play, 1, 'play() called once play.music answers');
    const probeLogs = h.logLines().filter((l) => /srv-wait probe /.test(l));
    assert.ok(probeLogs.every((l) => l.includes('host=play.music.apple.com')), 'probe logs include target host');
    for (const l of probeLogs) console.log('    ' + l.replace('[dogakey] ', ''));
    h.stop();
  });

  // ⑤ Unknown failing host probes both hosts and recovers only when both answer.
  // ⑤ 원인 호스트를 모를 때 두 호스트 모두에 확인 요청을 보내고 둘 다 응답해야 해제된다.
  await runTest('C5: unknown host probes both hosts and exits only when both answer', async () => {
    let itunesUp = true;
    let musicUp = false;
    const h = createHarness({
      httpResponder: ({ host }) => {
        if (host === 'play.itunes.apple.com') return itunesUp ? { status: 200, delayMs: 50 } : { timeout: true, delayMs: 4000 };
        if (host === 'play.music.apple.com') return musicUp ? { status: 200, delayMs: 60 } : { timeout: true, delayMs: 4000 };
        return { timeout: true };
      },
    });
    await h.advance(3000);
    h.state.playbackState = 1;
    h.state.fixedTime = 25;
    h.audioEl.readyState = 2;
    // Inject an error event with no known host to exercise unknown-host dual probing.
    // 원인 호스트가 비어 있는 오류를 주입해 양쪽 호스트 동시 확인 경로를 검증한다.
    h.rawNetEvent({ type: 'error', id: 't5', host: '', ep: 'widevineCert', error: 'net::ERR_CONNECTION_TIMED_OUT', durMs: 7000 });
    await h.advance(9500); // probe #1 at +5s (4s timeout on music) -> finishes at +9s
    assert.ok(h.banner(), 'still waiting when only play.itunes answered');
    assert.strictEqual(h.counts.play, 0, 'no play when only play.itunes answered');
    assert.deepStrictEqual(h.httpRequests.slice(0, 2).map((r) => r.host).sort(), ['play.itunes.apple.com', 'play.music.apple.com']);

    // Flip: only play.music answers, play.itunes times out -> still waiting.
    // 반대로 play.music만 응답하고 play.itunes가 시간 초과여도 계속 대기한다.
    itunesUp = false;
    musicUp = true;
    await h.advance(15000); // probe #2 at +19s (4s timeout on itunes) -> finishes at +23s
    assert.ok(h.banner(), 'still waiting when only play.music answered');
    assert.strictEqual(h.counts.play, 0, 'no play when only play.music answered');

    // Both answer -> recovers.
    // 두 호스트 모두 응답하면 대기를 해제하고 재생한다.
    itunesUp = true;
    musicUp = true;
    await h.advance(30000);
    assert.strictEqual(h.counts.play, 1, 'play() called once both hosts answer');
    assert.strictEqual(h.counts.reload, 0, 'reload=0');
    const probeLogs = h.logLines().filter((l) => /srv-wait probe /.test(l));
    assert.ok(probeLogs.every((l) => l.includes('host=play.itunes.apple.com,play.music.apple.com')), 'probe logs show both hosts');
    for (const l of probeLogs) console.log('    ' + l.replace('[dogakey] ', ''));
    h.stop();
  });

  // ⑥ After fix: fastfix stage 1 -> srv-wait -> same-track exit -> 0 reloads within 30 s.
  // ⑥ 수정 후: fastfix stage 1 중 서버 대기 → 해제 → 30초 안에 새로고침 0회.
  await runTest('C6: stale recovery stage cleared -> fastfix stage 1 -> srv-wait -> exit -> 0 reloads within 30s', async () => {
    let probeUp = false;
    const h = createHarness({
      httpResponder: () => (probeUp ? { status: 200, delayMs: 50 } : { timeout: true, delayMs: 4000 }),
    });
    await h.advance(3000);
    h.state.playbackState = 2;
    h.state.fixedTime = 30;
    h.audioEl.readyState = 2;
    h.emitAudio('waitingforkey');
    await h.advance(3500); // fastfix enters stage 1 (step0)
    h.netEvent({
      phase: 'error',
      id: 'd3-fix',
      url: 'https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/widevineCert',
      error: 'net::ERR_CONNECTION_TIMED_OUT',
      durMs: 6000,
    });
    // Wait longer than stage2Ms (20s) while in srv-wait.
    // 서버 대기 상태에서 stage2Ms(20초)보다 오래 경과한다.
    await h.advance(25000);
    probeUp = true;
    h.state.queueMissing = true;
    await h.advance(20000); // probe succeeds -> srv-wait exit reason=not-ready on same track
    const exitLine = h.logs.find((l) => /srv-wait exit reason=not-ready/.test(l[1]));
    assert.ok(exitLine, 'srv-wait exited with not-ready');
    const tExit = exitLine[0];
    h.state.queueMissing = false;
    h.state.playbackState = 1; // still not playing on the same track
    h.state.playWorks = false;
    const remaining = Math.max(0, (tExit + 30000) - h.now());
    await h.advance(remaining);
    assert.strictEqual(h.counts.reload, 0, 'reload must be 0 within 30s after srv-wait exit');
    console.log(`    exited at +${tExit - Date.parse('2026-12-04T04:44:00Z')}ms, checked until +30000ms after exit: reload=${h.counts.reload}`);
    h.stop();
  });

  // ⑦ Outage replay with concurrent storefronts 401 -> 0 reloads, playback <= 10 s after server recovers.
  // ⑦ 서버 무응답 + storefronts 401 동반 재연 → 새로고침 0회, 응답 후 재생까지 10초 이하.
  await runTest('C7: outage + storefronts 401 replay -> reload=0, playback <= 10s after recovery', async () => {
    let itunesUp = false;
    const h = createHarness({
      startIso: '2026-12-04T04:44:40Z',
      httpResponder: ({ host }) => {
        if (host === 'play.music.apple.com') return { status: 200, delayMs: 50 };
        return itunesUp ? { status: 200, delayMs: 200 } : { timeout: true, delayMs: 4000 };
      },
    });
    await h.advance(8000); // 04:44:48 started = true
    h.netEvent({
      phase: 'start',
      id: 'lic-1',
      url: 'https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/acquireWebPlaybackLicense',
    });
    await h.advance(15000); // 04:45:03 pending=15s
    h.state.position = 2;
    h.state.playbackState = 1;
    h.state.fixedTime = 1.0;
    h.audioEl.readyState = 2;
    h.emitAudio('waitingforkey');
    await h.advance(1000);

    // Concurrent storefronts 401 arrives during server wait.
    // 서버 대기 도중 storefronts 401이 동반 발생한다.
    h.trigger401('amp-api.music.apple.com/v1/me/storefront');
    await h.advance(117000); // advance to 04:47:01
    assert.strictEqual(h.counts.reload, 0, '0 reloads during outage + 401');
    assert.strictEqual(h.counts.authorize, 0, '0 authorize calls during server wait');

    const tRecoverStart = h.now();
    itunesUp = true;
    h.netEvent({
      phase: 'error',
      id: 'lic-1',
      url: 'https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/widevineCert',
      error: 'net::ERR_CONNECTION_TIMED_OUT',
      durMs: 133000,
    });
    h.emitKit('mediaPlaybackError', { errorCode: 'MEDIA_LICENSE', name: 'MKError', message: 'MKError [mk-007] MEDIA_LICENSE' });
    await h.advance(15000);

    const playEvt = h.events.find((e) => e.type === 'play');
    assert.ok(playEvt, 'play() must run after recovery');
    const recoverMs = playEvt.at - tRecoverStart;
    assert.ok(recoverMs <= 10000, `expected recovery <= 10000ms, got ${recoverMs}ms`);
    assert.strictEqual(h.counts.reload, 0, '0 reloads');
    assert.strictEqual(h.state.playbackState, 2, 'playing again');
    const standDowns = h.logLines().filter((l) => l.includes('auth-trace fast stand-down (server wait)'));
    assert.strictEqual(standDowns.length, 1, '401 stood down during server wait');
    console.log(`    recovery after server answers: ${recoverMs}ms (limit <= 10000ms), reload=0, stand-downs=${standDowns.length}`);
    h.stop();
  });

  console.log(`ALL ${passed} AUTHFAST-SRVWAIT TESTS PASSED`);
})().catch((e) => {
  console.error('FAIL:', e);
  process.exit(1);
});
