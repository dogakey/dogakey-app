'use strict';
// Isolated Node tests for fast-start 1-song-first + playlist cache in src/guard/player-guard.js.
// Covers acceptance criteria 1~5 with mock MusicKit, virtual clock, fake network delays, and seeded RNG.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const guardPath = process.argv[2] || path.join(__dirname, '..', 'src', 'guard', 'player-guard.js');
const SRC = fs.readFileSync(guardPath, 'utf8');

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function createHarness(opts = {}) {
  let vnow = opts.startTime != null ? opts.startTime : Date.parse('2026-12-07T02:00:00Z');
  const timers = [];
  let tid = 0;

  const storeMap = new Map();
  if (opts.initialStore) {
    for (const [k, v] of Object.entries(opts.initialStore)) {
      storeMap.set(k, typeof v === 'string' ? v : JSON.stringify(v));
    }
  }
  const blockStorage = !!opts.blockStorage;
  const localStorage = {
    getItem: (k) => {
      if (blockStorage) throw new Error('SecurityError: storage blocked');
      return storeMap.has(k) ? storeMap.get(k) : null;
    },
    setItem: (k, v) => {
      if (blockStorage) throw new Error('SecurityError: storage blocked');
      storeMap.set(k, String(v));
    },
    removeItem: (k) => {
      if (blockStorage) throw new Error('SecurityError: storage blocked');
      storeMap.delete(k);
    },
  };

  class FDate extends Date {
    constructor(...a) { if (a.length) super(...a); else super(vnow); }
    static now() { return vnow; }
  }

  const defaultTracks = (prefix, baseId, count) => Array.from({ length: count }, (_, i) => ({
    id: `i.${prefix}${i}`,
    attributes: {
      name: `Secret Title ${baseId + i}`,
      playParams: { id: `i.${prefix}${i}`, catalogId: String(baseId + i) },
    },
  }));

  const playlists = opts.playlists || {
    'p.PL01': defaultTracks('A', 100000, 15),
    'p.BIG01': defaultTracks('B', 200000, 130),
  };

  const missingInCatalog = new Set((opts.missingInCatalog || []).map(String));
  const unresolvedInSetQueue = new Set((opts.unresolvedInSetQueue || []).map(String));
  const failPageOffsets = new Set(opts.failPageOffsets || []);
  const delays = Object.assign({
    readPageMs: 0,
    catalogCheckMs: 0,
    setQueueMs: 0,
    playLaterMs: 0,
  }, opts.delays || {});

  const logs = [];
  const calls = {
    readPage: [],
    catalogCheck: [],
    origSetQueue: [],
    playLater: [],
    changeToMediaAtIndex: [],
    play: [],
  };

  const kitState = {
    items: [],
    position: 0,
    playbackState: 0,
    started: vnow,
  };

  const listeners = new Map();
  const shuffler = {
    _unshuffledIDs: [],
    unshuffleQueue() {
      const rank = new Map();
      shuffler._unshuffledIDs.forEach((id, i) => rank.set(String(id), i));
      const cur = kitState.items[kitState.position];
      const known = [], extra = [];
      for (const it of kitState.items) {
        const r = rank.has(String(it.id)) ? rank.get(String(it.id)) : -1;
        if (r >= 0) known.push({ r, it });
        else extra.push(it);
      }
      known.sort((a, b) => a.r - b.r);
      kitState.items = known.map((x) => x.it).concat(extra);
      if (cur) {
        const ni = kitState.items.indexOf(cur);
        if (ni >= 0) kitState.position = ni;
      }
    },
  };
  const playbackController = { _shuffler: shuffler };
  let shuffleModeVal = opts.shuffleMode != null ? opts.shuffleMode : 0;

  function emit(ev) {
    for (const fn of listeners.get(ev) || []) fn();
  }

  class MockMusicKit {
    get shuffleMode() { return shuffleModeVal; }
    set shuffleMode(v) {
      const next = v ? 1 : 0;
      if (next === shuffleModeVal) return;
      shuffleModeVal = next;
      if (next === 0 && shuffler._unshuffledIDs.length) shuffler.unshuffleQueue();
      emit('shuffleModeDidChange');
    }
    set shuffle(v) { this.shuffleMode = v ? 1 : 0; }
    getPlaybackController() { return playbackController; }
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    }
  }

  const m = new MockMusicKit();

  let ctx;
  const vdelay = (ms) => (ms > 0 ? new Promise((r) => ctx.setTimeout(r, ms)) : Promise.resolve());

  Object.defineProperties(m, Object.getOwnPropertyDescriptors({
    isAuthorized: true,
    repeatMode: opts.repeatMode != null ? opts.repeatMode : 2,
    previewOnly: false,
    storefrontCountryCode: 'kr',
    storefrontId: 'kr',
    musicUserToken: 'SECRET_USER_TOKEN_DO_NOT_SAVE',
    queue: {
      get items() { return kitState.items; },
      get position() { return kitState.position; },
      remove: async (i) => { kitState.items.splice(i, 1); },
    },
    get playbackState() { return kitState.playbackState; },
    set playbackState(v) { kitState.playbackState = v; },
    get currentPlaybackTime() { return ((vnow - kitState.started) / 1000) % 200; },
    get currentPlaybackTimeRemaining() { return 200 - this.currentPlaybackTime; },
    get nowPlayingItem() { return kitState.items[kitState.position] || null; },
    api: {
      music: async (url, params = {}) => {
        if (/\/v1\/me\/storefront/.test(url)) return { data: { data: [{ id: 'kr' }] } };
        const plm = /\/v1\/me\/library\/playlists\/([^/]+)\/tracks/.exec(url);
        if (plm) {
          const off = Number(params.offset || 0);
          const lim = Number(params.limit || 100);
          calls.readPage.push({ pl: plm[1], offset: off, limit: lim, at: vnow });
          await vdelay(delays.readPageMs);
          if (failPageOffsets.has(off)) throw new Error(`page ${off} failed`);
          const all = playlists[plm[1]] || [];
          const slice = all.slice(off, off + lim);
          return { data: { data: slice, meta: { total: all.length } } };
        }
        if (/\/v1\/catalog\/[^/]+\/songs/.test(url)) {
          const ids = String(params.ids || '').split(',').filter(Boolean);
          calls.catalogCheck.push({ ids, at: vnow });
          await vdelay(delays.catalogCheckMs);
          const ok = ids.filter((id) => !missingInCatalog.has(id));
          return { data: { data: ok.map((id) => ({ id })) } };
        }
        return { data: { data: [] } };
      },
    },
    setQueue: async (d) => {
      calls.origSetQueue.push({ d: d ? JSON.parse(JSON.stringify(d)) : d, at: vnow });
      await vdelay(delays.setQueueMs);
      if (d && Array.isArray(d.songs)) {
        const songs = Array.from(d.songs);
        const bad = songs.filter((id) => unresolvedInSetQueue.has(String(id)));
        if (bad.length) {
          throw new Error(`One or more items could not be resolved: ${bad.join(', ')}`);
        }
        kitState.items = songs.map((id) => ({
          id: String(id),
          title: `Song ${id}`,
          playParams: { catalogId: String(id), id: String(id) },
        }));
        kitState.position = 0;
        kitState.playbackState = 1; // loading until playing
        kitState.started = vnow;
        shuffler._unshuffledIDs = kitState.items.map((it) => it.id);
      } else {
        kitState.items = [{ id: '999999', title: 'Other', playParams: { catalogId: '999999' } }];
        kitState.position = 0;
        kitState.playbackState = 1;
      }
      return m.queue;
    },
    playLater: async (d) => {
      calls.playLater.push({ songs: d && d.songs ? d.songs.slice() : [], at: vnow });
      await vdelay(delays.playLaterMs);
      if (d && Array.isArray(d.songs)) {
        for (const id of d.songs) {
          kitState.items.push({
            id: String(id),
            title: `Song ${id}`,
            playParams: { catalogId: String(id), id: String(id) },
          });
        }
      }
    },
    changeToMediaAtIndex: async (i) => {
      calls.changeToMediaAtIndex.push(i);
      kitState.position = i;
      kitState.started = vnow;
      kitState.playbackState = 2;
      emit('queuePositionDidChange');
      emit('nowPlayingItemDidChange');
    },
    skipToNextItem: async () => {
      if (kitState.position + 1 < kitState.items.length) {
        kitState.position++;
        emit('queuePositionDidChange');
        emit('nowPlayingItemDidChange');
      }
    },
    skipToPreviousItem: async () => {
      if (kitState.position > 0) {
        kitState.position--;
        emit('queuePositionDidChange');
        emit('nowPlayingItemDidChange');
      }
    },
    play: async () => {
      calls.play.push(kitState.position);
      kitState.playbackState = 2;
      kitState.started = vnow;
      emit('playbackStateDidChange');
    },
  }));

  const audioListeners = new Map();
  const audioEl = {
    id: 'apple-music-player',
    currentSrc: 'blob:https://music.apple.com/1',
    src: '',
    readyState: 4,
    networkState: 1,
    paused: false,
    seeking: false,
    currentTime: 0,
    duration: 200,
    playbackRate: 1,
    buffered: { length: 0 },
    error: null,
    mediaKeys: {},
    webkitAudioDecodedByteCount: 1,
    addEventListener(ev, fn) {
      if (!audioListeners.has(ev)) audioListeners.set(ev, []);
      audioListeners.get(ev).push(fn);
    },
  };

  const doc = {
    body: { contains: () => true, appendChild: () => {} },
    documentElement: {},
    getElementById: (id) => (id === 'apple-music-player' ? audioEl : null),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    createElement: () => ({ style: {}, dataset: {}, appendChild() {}, remove() {} }),
  };

  const rng = opts.seed != null ? makeRng(opts.seed) : Math.random;
  const FMath = Object.create(Math);
  FMath.random = rng;

  ctx = {
    Date: FDate,
    Math: FMath,
    localStorage,
    document: doc,
    location: { origin: 'https://music.apple.com', href: 'https://music.apple.com/kr/library/playlist/p.PL01', pathname: '/kr/library/playlist/p.PL01' },
    navigator: { onLine: true },
    fetch: async () => ({}),
    AbortController,
    console: {
      info: (...a) => {
        const s = a.join(' ');
        if (s.startsWith('[dogakey] ')) logs.push(s.slice('[dogakey] '.length));
      },
      warn: () => {},
      log: () => {},
    },
    setTimeout: (fn, ms) => {
      const id = ++tid;
      timers.push({ id, fn, at: vnow + Math.max(0, Number(ms) || 0), interval: 0, cleared: false });
      return id;
    },
    clearTimeout: (id) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    setInterval: (fn, ms) => {
      const id = ++tid;
      const iv = Math.max(1, Number(ms) || 1);
      timers.push({ id, fn, at: vnow + iv, interval: iv, cleared: false });
      return id;
    },
    clearInterval: (id) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
  };
  ctx.window = ctx;
  ctx.window.MusicKit = { getInstance: () => m };
  ctx.window.postMessage = () => {};
  ctx.window.addEventListener = () => {};

  vm.createContext(ctx);
  vm.runInContext(SRC, ctx, { filename: 'player-guard.js' });

  async function flushMicrotasks(n = 30) {
    for (let i = 0; i < n; i++) await Promise.resolve();
  }

  async function advance(ms) {
    const target = vnow + ms;
    while (true) {
      await flushMicrotasks();
      let next = null;
      for (const t of timers) {
        if (!t.cleared && t.at <= target && (!next || t.at < next.at)) next = t;
      }
      if (!next) break;
      vnow = next.at;
      if (next.interval) {
        next.at += next.interval;
      } else {
        next.cleared = true;
      }
      try { next.fn(); } catch (e) { /* surface in test */ throw e; }
      await flushMicrotasks();
    }
    vnow = target;
    await flushMicrotasks();
  }

  function triggerPlaying() {
    kitState.playbackState = 2;
    kitState.started = vnow;
    emit('playbackStateDidChange');
  }

  function getStore(k) {
    return storeMap.has(k) ? JSON.parse(storeMap.get(k)) : null;
  }

  function clearCalls() {
    for (const k of Object.keys(calls)) calls[k].length = 0;
  }

  return {
    m, logs, calls, storeMap, getStore, advance, flushMicrotasks, triggerPlaying, clearCalls, playlists,
    now: () => vnow,
    setNow: (t) => { vnow = t; },
    stop: () => ctx.window.__dogakeyStop && ctx.window.__dogakeyStop(),
  };
}

async function runTests() {
  let passed = 0;
  async function test(name, fn) {
    await fn();
    passed++;
    console.log(`PASS ${name}`);
  }

  // ---- Criterion 1: Cache hit (sequential & shuffle, 0 network reads/checks, 1-song setQueue, timing logs) ----
  await test('C1a: cache hit (sequential) -> 0 reads/checks before setQueue, picks ids[0], timing logs', async () => {
    const ids = Array.from({ length: 15 }, (_, i) => String(100000 + i));
    const h = createHarness({
      shuffleMode: 0,
      delays: { readPageMs: 300, catalogCheckMs: 250, setQueueMs: 420, playLaterMs: 200 },
      initialStore: {
        'dogakey.plCache.p.PL01': { ids, total: 15, savedAt: Date.parse('2026-12-07T01:00:00Z') },
      },
    });
    await h.advance(1100); // install setQueue patch

    const p = h.m.setQueue({ playlist: 'p.PL01' });
    // Advance exactly 420ms so setQueue finishes while background fill readPage (300ms) has not finished
    await h.advance(420);
    await p;

    assert.strictEqual(h.calls.origSetQueue.length, 1, 'orig setQueue must be called once');
    assert.deepStrictEqual(h.calls.origSetQueue[0].d, { songs: ['100000'] }, 'sequential must pick ids[0]');
    assert.strictEqual(h.m.queue.items.length, 1, '1 song queued immediately');
    // At the exact moment setQueue completed, zero catalog checks and zero pre-queue reads happened
    const queuedAt = h.calls.origSetQueue[0].at + 420;
    const preReads = h.calls.readPage.filter((c) => c.at < queuedAt);
    const preChecks = h.calls.catalogCheck.filter((c) => c.at < queuedAt);
    assert.strictEqual(preReads.length, 0, '0 playlist reads before setQueue on cache hit');
    assert.strictEqual(preChecks.length, 0, '0 catalog checks before setQueue on cache hit');

    const qLog = h.logs.find((l) => l.startsWith('fast start: 1 songs queued after '));
    assert.ok(qLog, 'must log fast start queued line');
    assert.match(qLog, / \| path=cache steps head=0 page=0 check=0 queue=420 retries=0$/, 'step log format must match: ' + qLog);

    // Simulate playing starting 350ms after queued
    await h.advance(350);
    h.triggerPlaying();
    await h.flushMicrotasks();
    // Triggering playing again must not duplicate log
    await h.advance(100);
    h.triggerPlaying();
    await h.flushMicrotasks();
    const playLogs = h.logs.filter((l) => l.startsWith('fast start: first playing '));
    assert.strictEqual(playLogs.length, 1, 'first playing must be logged exactly once');
    assert.strictEqual(playLogs[0], 'fast start: first playing 350ms after queued');

    // Let background fill finish and verify cache contents contain no titles/tokens
    await h.advance(2000);
    const saved = h.getStore('dogakey.plCache.p.PL01');
    assert.ok(saved && Array.isArray(saved.ids) && saved.ids.length === 15);
    assert.deepStrictEqual(Object.keys(saved).sort(), ['ids', 'savedAt', 'total']);
    const rawStr = h.storeMap.get('dogakey.plCache.p.PL01');
    assert.ok(!/Secret Title|SECRET_USER_TOKEN/.test(rawStr), 'cache must not store titles or tokens');
    h.stop();
  });

  await test('C1b: cache hit (shuffle) -> reproducible uniform random pick with fixed seed, 0 pre-reads/checks', async () => {
    const ids = Array.from({ length: 15 }, (_, i) => String(100000 + i));
    const pickWithSeed = async (seed) => {
      const h = createHarness({
        shuffleMode: 1,
        seed,
        delays: { readPageMs: 300, catalogCheckMs: 250, setQueueMs: 100 },
        initialStore: {
          'dogakey.plCache.p.PL01': { ids, total: 15, savedAt: Date.parse('2026-12-07T01:00:00Z') },
        },
      });
      await h.advance(1100);
      const p = h.m.setQueue({ playlists: ['p.PL01'], startWith: { id: 'p.PL01', type: 'playlists' } });
      await h.advance(100);
      await p;
      const queuedAt = h.calls.origSetQueue[0].at + 100;
      assert.strictEqual(h.calls.readPage.filter((c) => c.at < queuedAt).length, 0);
      assert.strictEqual(h.calls.catalogCheck.filter((c) => c.at < queuedAt).length, 0);
      assert.strictEqual(h.calls.origSetQueue.length, 1);
      assert.strictEqual(h.calls.origSetQueue[0].d.songs.length, 1);
      const picked = h.calls.origSetQueue[0].d.songs[0];
      h.stop();
      return picked;
    };

    // Reproducibility with same seed
    const a1 = await pickWithSeed(42);
    const a2 = await pickWithSeed(42);
    assert.strictEqual(a1, a2, 'same seed must pick exact same song');
    const expectedIdx = Math.floor(makeRng(42)() * ids.length);
    assert.strictEqual(a1, ids[expectedIdx], 'must match Math.floor(Math.random() * ids.length)');

    // Spread across different seeds (uniform coverage)
    const distinct = new Set();
    for (let s = 1; s <= 40; s++) distinct.add(await pickWithSeed(s * 97));
    assert.ok(distinct.size >= 10, `expected uniform spread across seeds, got ${distinct.size} distinct picks`);
  });

  // ---- Criterion 2: No cache / blocked storage / expired (>14d) / empty ids -> read path with FAST_FIRST=1 ----
  await test('C2: missing cache, blocked storage, >14d expired, empty ids -> read path with 1-song first batch', async () => {
    const now = Date.parse('2026-12-07T02:00:00Z');
    const cases = [
      { label: 'no cache', opts: {} },
      { label: 'blocked storage', opts: { blockStorage: true } },
      {
        label: 'expired (>14d)',
        opts: {
          initialStore: {
            'dogakey.plCache.p.PL01': { ids: ['100000', '100001'], total: 15, savedAt: now - (14 * 86400000 + 1000) },
          },
        },
      },
      {
        label: 'empty ids',
        opts: {
          initialStore: {
            'dogakey.plCache.p.PL01': { ids: [], total: 15, savedAt: now - 1000 },
          },
        },
      },
    ];

    for (const tc of cases) {
      const h = createHarness(Object.assign({
        startTime: now,
        shuffleMode: 1,
        seed: 7,
        delays: { readPageMs: 120, catalogCheckMs: 80, setQueueMs: 150, playLaterMs: 50 },
      }, tc.opts));
      await h.advance(1100);
      const p = h.m.setQueue({ playlist: 'p.PL01' });
      await h.advance(1000);
      await p;

      assert.strictEqual(h.calls.origSetQueue.length, 1, `${tc.label}: orig setQueue once`);
      assert.strictEqual(h.calls.origSetQueue[0].d.songs.length, 1, `${tc.label}: first batch must be 1 song`);
      const qLog = h.logs.find((l) => l.startsWith('fast start: 1 songs queued after '));
      assert.ok(qLog && / \| path=read steps head=120 /.test(qLog), `${tc.label}: expected path=read log, got ${qLog}`);
      await h.advance(2000);
      assert.strictEqual(h.m.queue.items.length, 15, `${tc.label}: full queue filled`);
      h.stop();
    }
  });

  // ---- Criterion 3: Unresolved / unplayable song on cache path (1 retry, 2 retries, 3 failures -> read fallback) ----
  await test('C3: cache unresolved -> remove from cache & retry (1x, 2x), 3rd fail -> fallback to read path', async () => {
    const ids = Array.from({ length: 15 }, (_, i) => String(100000 + i));
    const savedAt = Date.parse('2026-12-07T01:00:00Z');

    // Case 3a: 1st song fails, 2nd succeeds (1 retry)
    {
      const h = createHarness({
        shuffleMode: 0,
        unresolvedInSetQueue: ['100000'],
        delays: { readPageMs: 200, setQueueMs: 100, playLaterMs: 200 },
        initialStore: { 'dogakey.plCache.p.PL01': { ids, total: 15, savedAt } },
      });
      await h.advance(1100);
      const p = h.m.setQueue({ playlist: 'p.PL01' });
      await h.advance(200);
      await p;
      assert.strictEqual(h.calls.origSetQueue.length, 2, '3a: 2 origSetQueue calls (1 fail + 1 ok)');
      assert.deepStrictEqual(h.calls.origSetQueue[0].d, { songs: ['100000'] });
      assert.deepStrictEqual(h.calls.origSetQueue[1].d, { songs: ['100001'] });
      const cacheAfterFail = h.getStore('dogakey.plCache.p.PL01');
      assert.ok(!cacheAfterFail.ids.includes('100000'), '3a: failed id removed from stored cache');
      const qLog = h.logs.find((l) => l.startsWith('fast start: 1 songs queued after '));
      assert.match(qLog, / \| path=cache steps head=0 page=0 check=0 queue=200 retries=1$/);
      h.stop();
    }

    // Case 3b: 1st & 2nd fail, 3rd succeeds (2 retries)
    {
      const h = createHarness({
        shuffleMode: 0,
        unresolvedInSetQueue: ['100000', '100001'],
        delays: { readPageMs: 200, setQueueMs: 100, playLaterMs: 200 },
        initialStore: { 'dogakey.plCache.p.PL01': { ids, total: 15, savedAt } },
      });
      await h.advance(1100);
      const p = h.m.setQueue({ playlist: 'p.PL01' });
      await h.advance(300);
      await p;
      assert.strictEqual(h.calls.origSetQueue.length, 3, '3b: 3 origSetQueue calls (2 fail + 1 ok)');
      assert.deepStrictEqual(h.calls.origSetQueue[2].d, { songs: ['100002'] });
      const cacheAfterFail = h.getStore('dogakey.plCache.p.PL01');
      assert.ok(!cacheAfterFail.ids.includes('100000') && !cacheAfterFail.ids.includes('100001'), '3b: both failed ids removed from cache');
      const qLog = h.logs.find((l) => l.startsWith('fast start: 1 songs queued after '));
      assert.match(qLog, / \| path=cache steps head=0 page=0 check=0 queue=300 retries=2$/);
      h.stop();
    }

    // Case 3c: 1st, 2nd, 3rd all fail -> fallback to read path (where track 3 / 100003 succeeds)
    {
      const h = createHarness({
        shuffleMode: 0,
        missingInCatalog: ['100000', '100001', '100002'],
        unresolvedInSetQueue: ['100000', '100001', '100002'],
        delays: { readPageMs: 50, catalogCheckMs: 50, setQueueMs: 50, playLaterMs: 50 },
        initialStore: {
          'dogakey.plCache.p.PL01': { ids: ['100000', '100001', '100002', '100003'], total: 15, savedAt },
        },
      });
      await h.advance(1100);
      const p = h.m.setQueue({ playlist: 'p.PL01' });
      // Wait enough for 3 cache attempts + fallback read path
      await h.advance(1000);
      await p;
      const cacheAfterFail = h.getStore('dogakey.plCache.p.PL01');
      assert.ok(!cacheAfterFail.ids.includes('100000') && !cacheAfterFail.ids.includes('100001') && !cacheAfterFail.ids.includes('100002'), '3c: all 3 failed ids removed from cache');
      const qLog = h.logs.find((l) => l.startsWith('fast start: 1 songs queued after '));
      assert.ok(qLog && / \| path=read steps head=50 /.test(qLog), '3c: must fall back to path=read, got: ' + qLog);
      // Let background fill finish and check final queue (15 - 3 missing = 12)
      await h.advance(2000);
      assert.strictEqual(h.m.queue.items.length, 12, '3c: 12 available songs in final queue');
      h.stop();
    }
  });

  // ---- Criterion 4: Final queue count & ordering (sequential wrap-around, shuffle, unavailable excluded, incomplete not cached) ----
  await test('C4a: sequential wrap-around order when first song is mid-playlist + playlist growth handled', async () => {
    const ids = Array.from({ length: 15 }, (_, i) => String(100000 + i));
    // Cache starts with 100004 (e.g. after earlier tracks removed) so first song is index 4
    const h = createHarness({
      shuffleMode: 0,
      initialStore: {
        'dogakey.plCache.p.PL01': { ids: ids.slice(4), total: 15, savedAt: Date.parse('2026-12-07T01:00:00Z') },
      },
    });
    await h.advance(1100);
    await h.m.setQueue({ playlist: 'p.PL01' });
    await h.advance(1500);

    const got = h.m.queue.items.map((it) => it.id);
    const expected = ids.slice(4).concat(ids.slice(0, 4));
    assert.deepStrictEqual(got, expected, 'sequential must continue from current song to end, then wrap to start');

    // Cache should be overwritten with full playlist order on complete fill
    const saved = h.getStore('dogakey.plCache.p.PL01');
    assert.deepStrictEqual(saved.ids, ids, 'cache overwritten with full playlist order');
    assert.strictEqual(saved.total, 15);
    h.stop();
  });

  await test('C4b: shuffle fill preserves first song, includes all available songs without duplicates, unshuffle restores playlist order', async () => {
    const h = createHarness({
      shuffleMode: 1,
      seed: 123,
      missingInCatalog: ['200010', '200120'],
      initialStore: {
        // Pretend cached total was 100 while playlist actually grew to 130
        'dogakey.plCache.p.BIG01': {
          ids: Array.from({ length: 100 }, (_, i) => String(200000 + i)),
          total: 100,
          savedAt: Date.parse('2026-12-07T01:00:00Z'),
        },
      },
    });
    await h.advance(1100);
    await h.m.setQueue({ playlist: 'p.BIG01' });
    const firstId = h.m.queue.items[0].id;
    await h.advance(3000);

    const got = h.m.queue.items.map((it) => it.id);
    assert.strictEqual(got[0], firstId, 'first playing song stays at index 0');
    assert.strictEqual(got.length, 128, '130 - 2 unavailable = 128 songs (including newly grown pages)');
    assert.strictEqual(new Set(got).size, 128, 'no duplicates');
    assert.ok(!got.includes('200010') && !got.includes('200120'), 'unavailable songs excluded');

    // Turning shuffle off restores playlist order
    h.m.shuffleMode = 0;
    const unshuffled = h.m.queue.items.map((it) => it.id);
    const expectedOrder = Array.from({ length: 130 }, (_, i) => String(200000 + i))
      .filter((id) => id !== '200010' && id !== '200120');
    assert.deepStrictEqual(unshuffled, expectedOrder, 'turning shuffle off restores original playlist order');

    // Cache updated with 128 available ids and total 130
    const saved = h.getStore('dogakey.plCache.p.BIG01');
    assert.strictEqual(saved.ids.length, 128);
    assert.strictEqual(saved.total, 130);
    h.stop();
  });

  await test('C4c: incomplete background fill (page read failure) must NOT save cache', async () => {
    const h = createHarness({
      shuffleMode: 0,
      failPageOffsets: [100], // second page fails all retries
    });
    await h.advance(1100);
    await h.m.setQueue({ playlist: 'p.BIG01' });
    // Advance enough for all 4 readPage retries (2s+4s+6s+8s = 20s)
    await h.advance(30000);
    assert.strictEqual(h.getStore('dogakey.plCache.p.BIG01'), null, 'incomplete fill must not write cache');
    assert.ok(h.logs.some((l) => /fast start: queue INCOMPLETE/.test(l)));
    h.stop();
  });

  // ---- Criterion 5: Cancellation (fastToken change), next/prev track, song-row jump during/after fill ----
  await test('C5: fastToken cancel stops fill & does not cache; next/prev & jump work normally', async () => {
    // 5a: cancel mid-fill via non-playlist setQueue (during background readPage)
    {
      const ids = Array.from({ length: 15 }, (_, i) => String(100000 + i));
      const oldSavedAt = Date.parse('2026-12-06T00:00:00Z');
      const h = createHarness({
        shuffleMode: 0,
        delays: { readPageMs: 2000, setQueueMs: 50 },
        initialStore: { 'dogakey.plCache.p.PL01': { ids, total: 15, savedAt: oldSavedAt } },
      });
      await h.advance(1100);
      const p = h.m.setQueue({ playlist: 'p.PL01' });
      await h.advance(50);
      await p;
      assert.strictEqual(h.m.queue.items.length, 1);
      // Cancel while background readPage (2000ms) is in flight
      await h.advance(500);
      const p2 = h.m.setQueue({ album: '987654' });
      await h.advance(50);
      await p2;
      await h.advance(5000);
      assert.strictEqual(h.calls.playLater.length, 0, 'cancelled fill must not call playLater');
      assert.strictEqual(h.m.queue.items.length, 1, 'cancelled fill must not append to new queue');
      assert.strictEqual(h.m.queue.items[0].id, '999999');
      assert.strictEqual(h.getStore('dogakey.plCache.p.PL01').savedAt, oldSavedAt, 'cancelled fill must not overwrite cache');
      h.stop();
    }

    // 5b: next/prev and song-row jump work after cache fast start
    {
      const ids = Array.from({ length: 15 }, (_, i) => String(100000 + i));
      const h = createHarness({
        shuffleMode: 0,
        initialStore: {
          'dogakey.plCache.p.PL01': { ids, total: 15, savedAt: Date.parse('2026-12-07T01:00:00Z') },
        },
      });
      await h.advance(1100);
      await h.m.setQueue({ playlist: 'p.PL01' });
      await h.advance(1500);
      assert.strictEqual(h.m.queue.items.length, 15);
      await h.m.skipToNextItem();
      assert.strictEqual(h.m.nowPlayingItem.id, '100001');
      await h.m.skipToPreviousItem();
      assert.strictEqual(h.m.nowPlayingItem.id, '100000');

      // Song-row jump in same playlist
      h.clearCalls();
      await h.m.setQueue({ playlist: 'p.PL01', startWith: { id: '100007', type: 'songs' } });
      assert.strictEqual(h.calls.origSetQueue.length, 0, 'jump must not call origSetQueue');
      assert.strictEqual(h.m.nowPlayingItem.id, '100007');
      h.stop();
    }
  });

  console.log(`ALL ${passed} FASTSTART-CACHE UNIT TESTS PASSED`);
}

runTests().catch((e) => {
  console.error('FAIL:', e);
  process.exit(1);
});
