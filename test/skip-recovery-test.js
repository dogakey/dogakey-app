'use strict';
// Unit tests for rapid-skip false-positive prevention and chained no-sound recovery
// in src/guard/player-guard.js.
// Usage: node test/skip-recovery-test.js [src/guard/player-guard.js]
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const guardPath = process.argv[2] || path.join(__dirname, '..', 'src', 'guard', 'player-guard.js');
const SRC = fs.readFileSync(guardPath, 'utf8');

function createHarness(opts = {}) {
  let vnow = Date.parse('2026-11-29T12:00:00Z');
  const timers = [];
  let tid = 0;
  const store = new Map();
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  class FDate extends Date {
    constructor(...a) { if (a.length) super(...a); else super(vnow); }
    static now() { return vnow; }
  }

  const items = Array.from({ length: 400 }, (_, i) => ({
    id: String(1000 + i),
    title: 'Song ' + i,
    playParams: { catalogId: String(1000 + i) },
  }));

  const state = {
    items,
    position: 0,
    playbackState: 2,
    currentTime: 0,
    startedAt: vnow,
    online: true,
    fixedTime: null, // when non-null, currentPlaybackTime returns this exact value
    authorized: true,
    repeatMode: 2,
    hasQueue: true,
    hasResumeButton: false,
  };

  const events = [];
  const counts = { play: 0, change: 0, reload: 0, nudge: 0, audioPause: 0, audioPlay: 0 };
  const logs = [];
  let reloadRequested = false;

  const audioEl = {
    id: 'apple-music-player',
    readyState: 4,
    networkState: 1,
    paused: false,
    seeking: false,
    duration: 200,
    playbackRate: 1,
    error: null,
    currentSrc: 'blob:https://music.apple.com/mock',
    mediaKeys: {},
    webkitAudioDecodedByteCount: 1000,
    buffered: {
      length: 1,
      start: () => 0,
      end: () => 180,
    },
    get currentTime() {
      return state.fixedTime !== null ? state.fixedTime : ((vnow - state.startedAt) / 1000) % 200;
    },
    set currentTime(v) {
      counts.nudge++;
      events.push({ at: vnow, type: 'nudge', value: v });
    },
    pause() {
      counts.audioPause++;
      events.push({ at: vnow, type: 'audioPause' });
      this.paused = true;
    },
    async play() {
      counts.audioPlay++;
      events.push({ at: vnow, type: 'audioPlay' });
      this.paused = false;
    },
    addEventListener() {},
  };

  const queueObj = {
    get items() { return state.items; },
    get position() { return state.position; },
    remove: async (i) => { state.items.splice(i, 1); },
  };

  const m = {
    get isAuthorized() { return state.authorized; },
    get repeatMode() { return state.repeatMode; },
    set repeatMode(v) { state.repeatMode = v; },
    shuffleMode: 0,
    previewOnly: false,
    storefrontCountryCode: 'kr',
    storefrontId: 'kr',
    musicUserToken: 'mock-user',
    get queue() { return state.hasQueue ? queueObj : null; },
    get playbackState() { return state.playbackState; },
    get currentPlaybackTime() {
      return state.fixedTime !== null ? state.fixedTime : ((vnow - state.startedAt) / 1000) % 200;
    },
    get currentPlaybackTimeRemaining() { return Math.max(0, 200 - this.currentPlaybackTime); },
    get nowPlayingItem() { return state.items[state.position] || null; },
    api: {
      music: async (url) => {
        if (/storefront/.test(url)) return { data: { data: [{ id: 'kr' }] } };
        return { data: { data: state.items.map((it) => ({ id: it.playParams.catalogId })) } };
      },
    },
    changeToMediaAtIndex: async (i) => {
      counts.change++;
      events.push({ at: vnow, type: 'change', index: i });
      state.position = i;
      state.startedAt = vnow;
    },
    play: async () => {
      counts.play++;
      events.push({ at: vnow, type: 'play', pos: state.position });
      if (opts.playResumes) state.playbackState = 2;
    },
    setQueue: async () => m.queue,
    playLater: async () => {},
    addEventListener() {},
  };

  const resumeBtnEl = { id: 'dogakey-resume', remove() { state.hasResumeButton = false; } };
  const document = {
    body: { appendChild() {} },
    getElementById: (id) => {
      if (id === 'apple-music-player') return audioEl;
      if (id === 'dogakey-resume') return state.hasResumeButton ? resumeBtnEl : null;
      return null;
    },
    createElement: () => ({ style: {}, remove() {} }),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  };

  const ctx = {
    document,
    localStorage,
    console: { info: (...a) => logs.push([vnow, a.join(' ')]), warn() {}, log() {} },
    navigator: { get onLine() { return state.online; } },
    fetch: async () => {
      if (!state.online) throw new Error('offline');
      return {};
    },
    AbortController, URL, Promise, JSON, Math, Set, Map, Array, Object, String, Number, RegExp, Error, Symbol,
    crypto: { subtle: { digest: async () => new Uint8Array(16).buffer } },
    TextEncoder, Uint8Array,
    location: {
      href: 'https://music.apple.com/kr/library/playlist/p.TEST01',
      pathname: '/kr/library/playlist/p.TEST01',
      origin: 'https://music.apple.com',
      search: '',
      reload() { counts.reload++; events.push({ at: vnow, type: 'reload' }); reloadRequested = true; },
      set href(v) { counts.reload++; events.push({ at: vnow, type: 'reload', url: v }); reloadRequested = true; },
    },
    setTimeout: (fn, ms) => { timers.push({ id: ++tid, at: vnow + (ms || 0), fn }); return tid; },
    clearTimeout: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    setInterval: (fn, ms) => { timers.push({ id: ++tid, at: vnow + ms, fn, every: ms }); return tid; },
    clearInterval: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    Date: FDate,
  };
  ctx.window = ctx;
  ctx.window.postMessage = () => {};
  ctx.window.MusicKit = { getInstance: () => m };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);

  const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
  async function advance(ms) {
    const end = vnow + ms;
    while (vnow < end) {
      const next = timers.reduce((a, t) => (!a || t.at < a.at ? t : a), null);
      if (!next || next.at > end) { vnow = end; break; }
      vnow = Math.max(vnow, next.at);
      if (next.every) next.at += next.every;
      else timers.splice(timers.indexOf(next), 1);
      Promise.resolve().then(() => next.fn()).catch(() => {});
      await flush();
      if (reloadRequested) break;
    }
  }

  return {
    state, counts, events, logs,
    now: () => vnow,
    advance,
    totalRecoveries: () => counts.play + counts.change + counts.reload + counts.nudge + counts.audioPause,
  };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log('PASS', name);
}

(async () => {
  // Criterion 1: 1s track skip with >= 0.3s playback per track -> 0 recoveries over 5 minutes
  await test('C1: 1s track changes with >=0.3s playback per song -> 0 recoveries in 5 minutes', async () => {
    const h = createHarness();
    await h.advance(5000); // initial healthy playback
    assert.strictEqual(h.totalRecoveries(), 0);

    for (let sec = 0; sec < 300; sec++) {
      h.state.position = (h.state.position + 1) % h.state.items.length;
      h.state.playbackState = 2;
      // Every song plays at least 0.3s (simulate identical 0.30s sampling point across songs,
      // which previously triggered false clock-frozen detection).
      h.state.fixedTime = 0.30;
      await h.advance(1000);
    }
    assert.strictEqual(h.counts.play, 0, 'play() must not be called');
    assert.strictEqual(h.counts.nudge, 0, 'nudge must not be called');
    assert.strictEqual(h.counts.audioPause, 0, 'audio restart must not be called');
    assert.strictEqual(h.counts.reload, 0, 'reload must not be called');
    assert.strictEqual(h.counts.change, 0, 'changeToMediaAtIndex must not be called');
    assert.ok(!h.logs.some((l) => /clock frozen/.test(l[1])), 'must not log clock frozen');
  });

  // Criterion 2: same track clock frozen -> first recovery at 10s, stage 2 reload 20s later
  await test('C2: same track clock frozen -> nudge/restart after 10s, reload 20s later', async () => {
    const h = createHarness();
    await h.advance(5000);
    // Freeze clock on the same song
    h.state.fixedTime = 42.0;
    const freezeStart = h.now();
    await h.advance(60000);

    const firstNudge = h.events.find((e) => e.type === 'nudge');
    const firstReload = h.events.find((e) => e.type === 'reload');
    assert.ok(firstNudge, 'expected nudge recovery');
    assert.ok(firstReload, 'expected reload recovery');
    // First frozen observation is 1s after fixedTime set (when lastT === 42), then >10s -> 12s from freezeStart
    const tNudge = (firstNudge.at - freezeStart) / 1000;
    const tReloadDiff = (firstReload.at - firstNudge.at) / 1000;
    assert.ok(tNudge >= 10 && tNudge <= 13, `expected first recovery ~10-12s, got ${tNudge}s`);
    assert.ok(tReloadDiff >= 20 && tReloadDiff <= 22, `expected reload ~20-21s after first recovery, got ${tReloadDiff}s`);
  });

  // Criterion 3: same track loading (state 1) -> play() at 10s, reload 20s later;
  // when stalling after rapid skips, timer starts from the last track change
  await test('C3: state 1 loading after rapid skips -> play() 10s after last track change, reload 20s later', async () => {
    const h = createHarness();
    await h.advance(5000);

    // Rapidly skip 8 tracks in state 1 (loading) every 1s
    h.state.playbackState = 1;
    h.state.fixedTime = 0;
    for (let i = 0; i < 8; i++) {
      h.state.position++;
      await h.advance(1000);
    }
    assert.strictEqual(h.counts.play, 0, 'no play() while still changing tracks');
    assert.strictEqual(h.counts.reload, 0, 'no reload while still changing tracks');

    // Last track change, then stay stuck in state 1
    h.state.position++;
    const lastChangeAt = h.now();
    await h.advance(45000);

    const firstPlay = h.events.find((e) => e.type === 'play');
    const firstReload = h.events.find((e) => e.type === 'reload');
    assert.ok(firstPlay, 'expected play() recovery');
    assert.ok(firstReload, 'expected reload recovery');
    const tPlay = (firstPlay.at - lastChangeAt) / 1000;
    const tReloadDiff = (firstReload.at - firstPlay.at) / 1000;
    assert.ok(tPlay >= 10 && tPlay <= 12, `expected play() ~10-11s after last track change, got ${tPlay}s`);
    assert.ok(tReloadDiff >= 20 && tReloadDiff <= 22, `expected reload ~20-21s after play(), got ${tReloadDiff}s`);
  });

  // Criterion 4: state 4 (stopped) -> next track after 4s, reload 20s later if still stopped
  await test('C4: state 4 stopped -> changeToMediaAtIndex after 4s, reload 20s later', async () => {
    const h = createHarness();
    await h.advance(5000);
    const stoppedAt = h.now();
    h.state.playbackState = 4;
    await h.advance(35000);

    const firstChange = h.events.find((e) => e.type === 'change');
    const firstReload = h.events.find((e) => e.type === 'reload');
    assert.ok(firstChange, 'expected changeToMediaAtIndex');
    assert.ok(firstReload, 'expected reload 20s after change');
    const tChange = (firstChange.at - stoppedAt) / 1000;
    const tReloadDiff = (firstReload.at - firstChange.at) / 1000;
    assert.ok(tChange >= 4 && tChange <= 6, `expected change ~4-5s, got ${tChange}s`);
    assert.ok(tReloadDiff >= 20 && tReloadDiff <= 22, `expected reload ~20-21s after change, got ${tReloadDiff}s`);
  });

  // Criterion 5a: tracks keep changing with state 1 (no sound) -> recovery starts within 60s of last sound
  await test('C5a: continuous track changes with state 1 (no sound) -> recovery within 60s', async () => {
    const h = createHarness();
    await h.advance(5000);
    const lastSoundAt = h.now();

    h.state.playbackState = 1;
    h.state.fixedTime = 0;
    for (let sec = 0; sec < 90; sec++) {
      h.state.position++;
      await h.advance(1000);
      if (h.counts.reload > 0) break;
    }

    const firstPlay = h.events.find((e) => e.type === 'play');
    assert.ok(firstPlay, 'expected recovery play() for chained no-sound');
    const elapsed = (firstPlay.at - lastSoundAt) / 1000;
    assert.ok(elapsed <= 60, `recovery must start within 60s of last sound, got ${elapsed}s`);
    assert.ok(h.counts.reload >= 1, 'expected reload if no sound persists');
  });

  // Criterion 5b: tracks keep changing with state 2 but currentTime=0 (no sound) -> recovery within 60s
  await test('C5b: continuous track changes with state 2 and t=0 (no sound) -> recovery within 60s', async () => {
    const h = createHarness();
    await h.advance(5000);
    const lastSoundAt = h.now();

    h.state.playbackState = 2;
    h.state.fixedTime = 0;
    for (let sec = 0; sec < 70; sec++) {
      h.state.position++;
      await h.advance(1000);
    }

    const firstPlay = h.events.find((e) => e.type === 'play');
    assert.ok(firstPlay, 'expected recovery play() when t=0 across track changes');
    const elapsed = (firstPlay.at - lastSoundAt) / 1000;
    assert.ok(elapsed <= 60, `recovery must start within 60s of last sound, got ${elapsed}s`);
  });

  // Criterion 6: user pause & network down unchanged
  await test('C6: user pause and network down suppress recovery and resume cleanly', async () => {
    // 6a: user pause
    const h1 = createHarness();
    await h1.advance(5000);
    h1.state.playbackState = 3; // user pauses
    await h1.advance(120000); // 2 minutes paused
    assert.strictEqual(h1.totalRecoveries(), 0, 'no recovery while user paused');
    h1.state.playbackState = 2;
    h1.state.startedAt = h1.now();
    await h1.advance(10000);
    assert.strictEqual(h1.totalRecoveries(), 0, 'no false recovery after user resumes');

    // 6b: network down
    const h2 = createHarness({ playResumes: true });
    await h2.advance(5000);
    h2.state.online = false;
    h2.state.playbackState = 1;
    h2.state.fixedTime = 0;
    for (let sec = 0; sec < 120; sec++) {
      if (sec % 2 === 0) h2.state.position++;
      await h2.advance(1000);
    }
    assert.strictEqual(h2.totalRecoveries(), 0, 'no recovery while network is down');
    h2.state.online = true;
    h2.state.fixedTime = null;
    h2.state.startedAt = h2.now();
    await h2.advance(10000);
    assert.ok(h2.counts.play >= 1, 'play() called to resume when network comes back');
    assert.strictEqual(h2.counts.reload, 0, 'no reload when network comes back');
  });

  // Idle / non-monitored paths must not accumulate chained no-sound time:
  // after a long idle period, picking a new track with 3s loading -> 0 recoveries,
  // and stuck loading > 10s -> single play() at ~10s (never immediate no-sound recovery).
  async function assertPostIdleLoading(label, enterIdle, leaveIdle, idleMs = 600000) {
    // Part A: 3s loading then normal playback -> 0 recoveries
    const hA = createHarness();
    await hA.advance(5000);
    await enterIdle(hA);
    await hA.advance(idleMs);
    if (leaveIdle) await leaveIdle(hA);
    const beforeA = { ...hA.counts };
    const logIdxA = hA.logs.length;
    hA.state.position = 5;
    hA.state.playbackState = 1;
    hA.state.fixedTime = 0;
    await hA.advance(3000);
    hA.state.playbackState = 2;
    hA.state.fixedTime = null;
    hA.state.startedAt = hA.now();
    await hA.advance(30000);
    assert.strictEqual(hA.counts.play - beforeA.play, 0, `${label} (3s load): play() must not fire`);
    assert.strictEqual(hA.counts.reload - beforeA.reload, 0, `${label} (3s load): reload must not fire`);
    assert.strictEqual(hA.counts.change - beforeA.change, 0, `${label} (3s load): change must not fire`);
    assert.ok(!hA.logs.slice(logIdxA).some((l) => /no sound/.test(l[1])), `${label} (3s load): must not log no sound`);

    // Part B: stuck loading > 10s -> play() at ~10s, not immediately
    const hB = createHarness();
    await hB.advance(5000);
    await enterIdle(hB);
    await hB.advance(idleMs);
    const evIdxB = hB.events.length;
    const logIdxB = hB.logs.length;
    if (leaveIdle) await leaveIdle(hB);
    const evAfterLeaveB = hB.events.length;
    const logAfterLeaveB = hB.logs.length;
    hB.state.position = 5;
    hB.state.playbackState = 1;
    hB.state.fixedTime = 0;
    const pickAt = hB.now();
    await hB.advance(15000);
    const plays = hB.events.slice(evAfterLeaveB).filter((e) => e.type === 'play');
    assert.strictEqual(plays.length, 1, `${label} (>10s load): expected exactly 1 play() in 15s, got ${plays.length}`);
    const tPlay = (plays[0].at - pickAt) / 1000;
    assert.ok(tPlay >= 10 && tPlay <= 12, `${label} (>10s load): expected play() at 10-12s, got ${tPlay}s`);
    assert.ok(!hB.logs.slice(logAfterLeaveB).some((l) => /no sound/.test(l[1])), `${label} (>10s load): must not trigger no-sound`);
    assert.ok(evIdxB <= evAfterLeaveB && logIdxB <= logAfterLeaveB);
  }

  await test('Idle-S1: queue finished (repeat off, state 10) -> pick new track', async () => {
    await assertPostIdleLoading('S1-finished', async (h) => {
      h.state.position = h.state.items.length - 1;
      h.state.fixedTime = 199.5;
      await h.advance(3000);
      h.state.repeatMode = 0;
      h.state.playbackState = 10;
    });
  });

  await test('Idle-S2: paused while loading (state 1 -> state 3, not userPaused) -> pick new track', async () => {
    await assertPostIdleLoading('S2-paused-while-loading', async (h) => {
      h.state.playbackState = 1;
      h.state.fixedTime = 0;
      await h.advance(2000);
      h.state.playbackState = 3;
    });
  });

  await test('Idle-S3: signed out 10m -> signed in + grace period elapsed -> pick new track', async () => {
    await assertPostIdleLoading('S3-signed-out', async (h) => {
      h.state.authorized = false;
      h.state.playbackState = 0;
    }, async (h) => {
      h.state.authorized = true;
      h.state.playbackState = 0; // wait just past the 2m sign-in grace period
      await h.advance(121000);
    });
  });

  await test('Idle-S4: player not ready (no queue) 55s -> ready -> pick new track', async () => {
    await assertPostIdleLoading('S4-not-ready', async (h) => {
      h.state.hasQueue = false;
      h.state.playbackState = 0;
    }, async (h) => {
      h.state.hasQueue = true;
    }, 55000);
  });

  await test('Idle-S5: resume button shown 2m -> dismissed -> pick new track', async () => {
    await assertPostIdleLoading('S5-resume-button', async (h) => {
      h.state.hasResumeButton = true;
      h.state.playbackState = 0;
    }, async (h) => {
      h.state.hasResumeButton = false;
    }, 120000);
  });

  await test('Idle-S6: userPaused 10m -> resume into loading -> pick new track', async () => {
    await assertPostIdleLoading('S6-user-paused', async (h) => {
      h.state.playbackState = 3; // playing -> paused sets userPaused
    }, async (h) => {
      // User resumes briefly (clears userPaused) then immediately picks another song
      h.state.playbackState = 2;
      h.state.fixedTime = 0;
      await h.advance(1000);
    });
  });

  console.log(`ALL ${passed} TESTS PASSED`);
})().catch((e) => {
  console.error('FAIL', e);
  process.exit(1);
});
