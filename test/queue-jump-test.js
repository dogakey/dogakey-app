'use strict';
// Mock MusicKit tests for playlist song-row jump in src/guard/player-guard.js.
// Usage: node test/queue-jump-test.js [src/guard/player-guard.js]
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const guardPath = process.argv[2] || path.join(__dirname, '..', 'src', 'guard', 'player-guard.js');
const SRC = fs.readFileSync(guardPath, 'utf8');

function createHarness(opts = {}) {
  let vnow = Date.parse('2026-11-28T09:00:00Z');
  const timers = [];
  let tid = 0;
  const store = new Map();
  if (opts.initialStore) {
    for (const [k, v] of Object.entries(opts.initialStore)) store.set(k, JSON.stringify(v));
  }
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  class FDate extends Date {
    constructor(...a) { if (a.length) super(...a); else super(vnow); }
    static now() { return vnow; }
  }

  const playlists = opts.playlists || {
    'p.STAR01': Array.from({ length: 15 }, (_, i) => ({
      id: `i.L${i}`,
      attributes: { playParams: { id: `i.L${i}`, catalogId: String(1000 + i) } },
    })),
    'p.BIG01': Array.from({ length: 25 }, (_, i) => ({
      id: `i.B${i}`,
      attributes: { playParams: { id: `i.B${i}`, catalogId: String(2000 + i) } },
    })),
  };

  const logs = [];
  const calls = { origSetQueue: [], changeToMediaAtIndex: [], play: [], playLater: [] };
  const kitState = {
    items: [],
    position: 0,
    playbackState: 0,
    started: vnow,
  };

  let changeBehavior = null;
  let playLaterDelayMs = opts.playLaterDelayMs || 0;
  const listeners = new Map();
  const docListeners = new Map();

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

  class MockMusicKit {
    get shuffleMode() { return shuffleModeVal; }
    set shuffleMode(v) {
      const next = v ? 1 : 0;
      if (next === shuffleModeVal) return;
      shuffleModeVal = next;
      if (next === 0 && shuffler._unshuffledIDs.length) shuffler.unshuffleQueue();
      emit('shuffleModeDidChange');
    }
    set shuffle(v) {
      this.shuffleMode = v ? 1 : 0;
    }
    getPlaybackController() { return playbackController; }
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    }
  }
  function emit(ev) {
    for (const fn of listeners.get(ev) || []) fn();
  }

  const m = new MockMusicKit();
  Object.defineProperties(m, Object.getOwnPropertyDescriptors({
    isAuthorized: true,
    repeatMode: 2,
    previewOnly: false,
    storefrontCountryCode: 'kr',
    storefrontId: 'kr',
    musicUserToken: 'mock-token-value',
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
          const all = playlists[plm[1]] || [];
          const off = Number(params.offset || 0);
          const lim = Number(params.limit || 100);
          const slice = all.slice(off, off + lim);
          return { data: { data: slice, meta: { total: all.length }, next: off + lim < all.length ? null : null } };
        }
        if (/\/v1\/catalog\/[^/]+\/songs/.test(url)) {
          const ids = String(params.ids || '').split(',').filter(Boolean);
          return { data: { data: ids.map((id) => ({ id })) } };
        }
        return { data: { data: [] } };
      },
    },
    changeToMediaAtIndex: async (i) => {
      calls.changeToMediaAtIndex.push(i);
      if (changeBehavior) return changeBehavior(i);
      kitState.position = i;
      kitState.started = vnow;
      kitState.playbackState = 3; // brief pause during transition
      emit('queuePositionDidChange');
      emit('nowPlayingItemDidChange');
    },
    play: async () => {
      calls.play.push(kitState.position);
      kitState.playbackState = 2;
      kitState.started = vnow;
      emit('playbackStateDidChange');
    },
    setQueue: async (d) => {
      calls.origSetQueue.push(d);
      if (d && Array.isArray(d.songs)) {
        kitState.items = d.songs.map((id) => ({
          id: String(id),
          title: 'Song ' + id,
          artistName: 'Artist ' + id,
          playParams: { id: String(id), catalogId: String(id) },
        }));
        shuffler._unshuffledIDs = d.songs.map(String);
      } else {
        kitState.items = [{ id: '9000', title: 'Fallback', artistName: 'Fallback Artist', playParams: { id: '9000', catalogId: '9000' } }];
        shuffler._unshuffledIDs = ['9000'];
      }
      kitState.position = 0;
      kitState.started = vnow;
      return m.queue;
    },
    playLater: async (d) => {
      calls.playLater.push(d);
      if (playLaterDelayMs > 0) {
        await new Promise((r) => ctx.setTimeout(r, playLaterDelayMs));
      }
      if (d && Array.isArray(d.songs)) {
        for (const id of d.songs) {
          kitState.items.push({
            id: String(id),
            title: 'Song ' + id,
            artistName: 'Artist ' + id,
            playParams: { id: String(id), catalogId: String(id) },
          });
          shuffler._unshuffledIDs.push(String(id));
        }
      }
    },
  }));

  // Minimal DOM mock supporting side-panel, subheader, scroller, and createElement/textContent
  function makeEl(tag, attrs = {}) {
    const elListeners = new Map();
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      id: attrs.id || '',
      dataset: Object.assign({}, attrs.dataset || {}),
      style: {},
      children: [],
      parentNode: null,
      scrollTop: 0,
      textContent: '',
      _attrs: Object.assign({}, attrs.attrs || {}),
      getAttribute(k) { return this._attrs[k] != null ? this._attrs[k] : null; },
      appendChild(c) {
        c.parentNode = this;
        this.children.push(c);
        return c;
      },
      remove() {
        if (this.parentNode) {
          const i = this.parentNode.children.indexOf(this);
          if (i >= 0) this.parentNode.children.splice(i, 1);
          this.parentNode = null;
        }
      },
      addEventListener(ev, fn) {
        if (!elListeners.has(ev)) elListeners.set(ev, []);
        elListeners.get(ev).push(fn);
      },
      removeEventListener(ev, fn) {
        const a = elListeners.get(ev);
        if (!a) return;
        const i = a.indexOf(fn);
        if (i >= 0) a.splice(i, 1);
      },
      dispatch(ev) {
        for (const fn of (elListeners.get(ev.type) || []).slice()) fn(ev);
      },
      querySelector(sel) {
        const walk = (node) => {
          for (const c of node.children) {
            if (sel === '[data-testid="side-panel-subheader"]' && c.getAttribute('data-testid') === 'side-panel-subheader') return c;
            if (sel === '.side-panel-content' && c.getAttribute('class') === 'side-panel-content') return c;
            const roleMatch = /^\[data-role="([^"]+)"\]$/.exec(sel);
            if (roleMatch && c.dataset.role === roleMatch[1]) return c;
            const hit = walk(c);
            if (hit) return hit;
          }
          return null;
        };
        return walk(this);
      },
      closest(sel) {
        if (sel === '[data-testid="side-panel"]' && panelOpen) return sidePanel;
        return null;
      },
    };
    return el;
  }
  let panelOpen = !!opts.panelOpen;
  const sidePanel = makeEl('div', { attrs: { 'data-testid': 'side-panel' } });
  const subheader = makeEl('div', { attrs: { 'data-testid': 'side-panel-subheader' } });
  const scroller = makeEl('div', { attrs: { class: 'side-panel-content' } });
  const upNextQueue = makeEl('div', { attrs: { 'data-testid': 'up-next-queue' } });
  sidePanel.appendChild(subheader);
  sidePanel.appendChild(scroller);
  scroller.appendChild(upNextQueue);

  const urlStr = opts.url || 'https://music.apple.com/kr/library/playlist/p.STAR01';
  const u = new URL(urlStr);
  const ctx = {
    document: {
      body: makeEl('body'),
      getElementById: (id) => {
        const walk = (n) => {
          if (n.id === id) return n;
          for (const c of n.children) { const r = walk(c); if (r) return r; }
          return null;
        };
        return walk(sidePanel);
      },
      createElement: (tag) => makeEl(tag),
      querySelector: (sel) => {
        if (!panelOpen) return null;
        if (sel === '[data-testid="up-next-queue"]') return upNextQueue;
        if (sel === '[data-testid="side-panel"]') return sidePanel;
        return null;
      },
      querySelectorAll: () => [],
      addEventListener(ev, fn) {
        if (!docListeners.has(ev)) docListeners.set(ev, []);
        docListeners.get(ev).push(fn);
      },
    },
    localStorage,
    console: { info: (...a) => logs.push(a.join(' ')), warn() {}, log() {} },
    navigator: { onLine: true },
    fetch: async () => ({}),
    AbortController, URL, Promise, JSON, Math, Set, Map, Array, Object, String, Number, RegExp, Error, Symbol,
    crypto: { subtle: { digest: async () => new Uint8Array(16).buffer } },
    TextEncoder, Uint8Array,
    location: { href: urlStr, pathname: u.pathname, origin: u.origin, search: u.search, reload() {} },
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

  const flush = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };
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
    }
  }

  function dispatchDocClick(closestMatch, type = 'click') {
    const ev = {
      type,
      target: {
        closest: (sel) => (closestMatch && sel.includes(closestMatch) ? {} : null),
      },
    };
    for (const fn of docListeners.get(type) || []) fn(ev);
  }

  return {
    m, kitState, calls, logs, store, flush, advance, shuffler,
    panel: { sidePanel, subheader, scroller, setOpen(v) { panelOpen = !!v; } },
    emit, dispatchDocClick,
    setChangeBehavior(fn) { changeBehavior = fn; },
    setPlayLaterDelay(ms) { playLaterDelayMs = ms; },
    clearCalls() { calls.origSetQueue.length = 0; calls.changeToMediaAtIndex.length = 0; calls.play.length = 0; calls.playLater.length = 0; },
  };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log('PASS', name);
}

(async () => {
  // Criterion 1: same playlist song-row clicks (all ID forms) -> jump in place
  await test('C1: same playlist song-row clicks jump in place without calling orig setQueue', async () => {
    const h = createHarness({ shuffleMode: 1 });
    await h.advance(1500); // install patchSetQueue

    // Start playlist via fast start (Play/Shuffle button)
    const q0 = await h.m.setQueue({ playlists: ['p.STAR01'], startWith: { id: 'p.STAR01', type: 'playlists' } });
    assert.strictEqual(q0, h.m.queue);
    await h.advance(1000); // let background fill finish
    assert.strictEqual(h.m.queue.items.length, 15, 'fast start should fill all 15 songs');
    await h.m.play();
    const origOrder = h.m.queue.items.map((x) => x.playParams.catalogId);
    const origShuf = h.m.shuffleMode;
    assert.strictEqual(origShuf, 1);

    const cases = [
      { label: 'startWith object songs catalogId', req: { playlist: 'p.STAR01', startWith: { id: '1007', type: 'songs' } }, expectCat: '1007' },
      { label: 'startWith object library-songs id', req: { playlists: ['p.STAR01'], startWith: { id: 'i.L3', type: 'library-songs' } }, expectCat: '1003' },
      { label: 'startWith string catalogId', req: { playlist: 'p.STAR01', startWith: '1011' }, expectCat: '1011' },
      { label: 'startWith string library id', req: { playlist: 'p.STAR01', startWith: 'i.L5' }, expectCat: '1005' },
      { label: 'song string catalogId', req: { playlist: 'p.STAR01', song: '1002' }, expectCat: '1002' },
      { label: 'song object library id', req: { playlist: 'p.STAR01', song: { id: 'i.L9', type: 'library-songs' } }, expectCat: '1009' },
      { label: 'startPosition + startWith song id', req: { playlist: 'p.STAR01', startPosition: 0, startWith: { id: '1004', type: 'songs' } }, expectCat: '1004' },
    ];

    for (const tc of cases) {
      h.clearCalls();
      const expectedIdx = origOrder.indexOf(tc.expectCat);
      assert.ok(expectedIdx >= 0, `expected ${tc.expectCat} in queue`);
      const res = await h.m.setQueue(tc.req);
      assert.strictEqual(res, h.m.queue, `${tc.label}: must resolve to queue`);
      assert.strictEqual(h.calls.origSetQueue.length, 0, `${tc.label}: orig setQueue must be called 0 times`);
      assert.deepStrictEqual(h.m.queue.items.map((x) => x.playParams.catalogId), origOrder, `${tc.label}: queue order unchanged`);
      assert.strictEqual(h.m.shuffleMode, origShuf, `${tc.label}: shuffle unchanged`);
      assert.deepStrictEqual(h.calls.changeToMediaAtIndex, [expectedIdx], `${tc.label}: jumped to exact index`);
      assert.strictEqual(h.m.playbackState, 2, `${tc.label}: playing`);
      assert.strictEqual(h.m.nowPlayingItem.playParams.catalogId, tc.expectCat, `${tc.label}: nowPlaying matches clicked song`);
      // Simulate page calling play() right after setQueue resolves
      await h.m.play();
      assert.strictEqual(h.m.playbackState, 2, `${tc.label}: duplicate play() safe`);
      assert.strictEqual(h.m.nowPlayingItem.playParams.catalogId, tc.expectCat);
    }

    // Verify jump logs exist and contain no raw playlist/song IDs
    const jumpLogs = h.logs.filter((l) => /setQueue route=jump /.test(l));
    assert.strictEqual(jumpLogs.length, cases.length);
    for (const l of jumpLogs) {
      assert.ok(!/STAR01|1007|1011|i\.L3/.test(l), `log must not contain raw IDs: ${l}`);
    }
  });

  // Criterion 1b: restored queue after reload remembers source playlist
  await test('C1b: restored queue remembers source playlist and jumps in place', async () => {
    const savedAll = Array.from({ length: 15 }, (_, i) => String(1000 + (14 - i)));
    const h = createHarness({
      initialStore: {
        'dogakey.restore': {
          at: Date.parse('2026-11-28T09:00:00Z') - 1000,
          url: 'https://music.apple.com/kr/library/playlist/p.STAR01',
          all: savedAll,
          startIdx: 2,
          cur: '1012',
          rep: 2,
          shuf: 1,
          reason: 'test reload',
        },
      },
    });
    await h.advance(3000); // let restoreIfPending + patchSetQueue run
    assert.strictEqual(h.m.queue.items.length, 15, 'restored queue has 15 songs');
    const restoredOrder = h.m.queue.items.map((x) => x.playParams.catalogId);
    h.clearCalls();

    const res = await h.m.setQueue({ playlists: ['p.STAR01'], startWith: { id: 'i.L6', type: 'library-songs' } });
    assert.strictEqual(res, h.m.queue);
    assert.strictEqual(h.calls.origSetQueue.length, 0, 'orig setQueue must not be called after restore');
    assert.deepStrictEqual(h.m.queue.items.map((x) => x.playParams.catalogId), restoredOrder);
    assert.strictEqual(h.m.nowPlayingItem.playParams.catalogId, '1006');
    assert.strictEqual(h.m.playbackState, 2);
  });

  // Criterion 1c: jump does not cancel ongoing fastQueue background fill, and selfUntil prevents userPaused
  await test('C1c: jump preserves ongoing fast start fill and avoids false userPaused', async () => {
    const h = createHarness({ playLaterDelayMs: 5000, shuffleMode: 0 });
    await h.advance(1500);

    await h.m.setQueue({ playlist: 'p.BIG01' });
    await h.advance(500); // first 1 queued (FAST_FIRST=1), background fill waiting on playLaterDelayMs
    assert.strictEqual(h.m.queue.items.length, 1, 'only first 1 queued so far');
    await h.m.play();
    await h.advance(2000); // guard ticks while playing

    // Jump to a song already in the initial queue (e.g. 2000)
    h.clearCalls();
    await h.m.setQueue({ playlist: 'p.BIG01', startWith: { id: '2000', type: 'songs' } });
    assert.strictEqual(h.calls.origSetQueue.length, 0);
    assert.strictEqual(h.m.nowPlayingItem.playParams.catalogId, '2000');

    // Now let the background fill finish (advance 6s)
    await h.advance(6000);
    assert.strictEqual(h.m.queue.items.length, 25, 'background fill must NOT be cancelled by jump');
    assert.ok(!h.store.get('dogakey.userPaused'), 'must not mark userPaused');

    // Now test clicking a song NOT yet in queue during another fast start
    const h2 = createHarness({ playLaterDelayMs: 5000, shuffleMode: 0 });
    await h2.advance(1500);
    await h2.m.setQueue({ playlist: 'p.BIG01' });
    await h2.advance(500);
    assert.strictEqual(h2.m.queue.items.length, 1);
    h2.clearCalls();
    await h2.m.setQueue({ playlist: 'p.BIG01', startWith: { id: '2020', type: 'songs' } });
    assert.strictEqual(h2.calls.origSetQueue.length, 1, 'song not yet filled must fall back to orig setQueue');
    assert.ok(h2.logs.some((l) => /setQueue route=pass\(not-in-queue\)/.test(l)));
  });

  // Criterion 2: other playlist, album, song not in queue, numeric-only start, Play/Shuffle button -> unchanged behavior
  await test('C2: other playlist, album, missing song, numeric-only start, Play/Shuffle button behave as before', async () => {
    const h = createHarness();
    await h.advance(1500);
    await h.m.setQueue({ playlist: 'p.STAR01' });
    await h.advance(1000);
    assert.strictEqual(h.m.queue.items.length, 15);

    // 1. Play/Shuffle button on same playlist -> fast route, NOT jump
    h.clearCalls();
    await h.m.setQueue({ playlists: ['p.STAR01'], startWith: { id: 'p.STAR01', type: 'playlists' } });
    await h.advance(1000);
    assert.strictEqual(h.calls.changeToMediaAtIndex.length, 0, 'Play/Shuffle button must not jump');
    assert.strictEqual(h.calls.origSetQueue.length, 1, 'fastQueue calls origSetQueue once for first block');
    assert.ok(h.logs.some((l) => /setQueue route=fast /.test(l)));

    // 2. Song not in queue -> pass(not-in-queue)
    h.clearCalls();
    const reqMissing = { playlist: 'p.STAR01', startWith: { id: '999999', type: 'songs' } };
    await h.m.setQueue(reqMissing);
    assert.strictEqual(h.calls.origSetQueue.length, 1);
    assert.strictEqual(h.calls.origSetQueue[0], reqMissing);
    assert.ok(h.logs.some((l) => /setQueue route=pass\(not-in-queue\)/.test(l)));

    // Re-establish p.STAR01 active queue
    await h.m.setQueue({ playlist: 'p.STAR01' });
    await h.advance(1000);

    // 3. Numeric startWith only (including 0) -> pass(numeric-start-no-id)
    for (const reqNum of [{ playlist: 'p.STAR01', startWith: 0 }, { playlist: 'p.STAR01', startPosition: 4 }]) {
      await h.m.setQueue({ playlist: 'p.STAR01' });
      await h.advance(1000);
      h.clearCalls();
      await h.m.setQueue(reqNum);
      assert.strictEqual(h.calls.origSetQueue.length, 1);
      assert.strictEqual(h.calls.origSetQueue[0], reqNum);
      assert.strictEqual(h.calls.changeToMediaAtIndex.length, 0);
      assert.ok(h.logs.some((l) => /setQueue route=pass\(numeric-start-no-id\)/.test(l)));
    }

    // Re-establish p.STAR01
    await h.m.setQueue({ playlist: 'p.STAR01' });
    await h.advance(1000);

    // 4. Different playlist -> pass(other-pl)
    h.clearCalls();
    const reqOtherPl = { playlist: 'p.OTHER99', startWith: { id: '1001', type: 'songs' } };
    await h.m.setQueue(reqOtherPl);
    assert.strictEqual(h.calls.origSetQueue.length, 1);
    assert.strictEqual(h.calls.origSetQueue[0], reqOtherPl);
    assert.ok(h.logs.some((l) => /setQueue route=pass\(other-pl\)/.test(l)));

    // 5. Album, station, single song, URL with secret query -> pass and no secret in logs
    for (const req of [
      { album: '55555' },
      { station: 'ra.12345' },
      { song: '1001' },
      { url: 'https://music.apple.com/kr/playlist/p.STAR01?token=TOPSECRET&x=1' },
    ]) {
      h.clearCalls();
      await h.m.setQueue(req);
      assert.strictEqual(h.calls.origSetQueue.length, 1);
      assert.strictEqual(h.calls.origSetQueue[0], req);
      assert.strictEqual(h.calls.changeToMediaAtIndex.length, 0);
    }
    assert.ok(!h.logs.some((l) => /TOPSECRET|\?token/.test(l)), 'logs must never contain URL queries or tokens');
  });

  // Criterion 3: jump failure (reject, sync throw, timeout) falls back to original setQueue
  await test('C3: jump rejection, sync throw, and timeout fall back to orig setQueue', async () => {
    const h = createHarness();
    await h.advance(1500);
    await h.m.setQueue({ playlist: 'p.STAR01' });
    await h.advance(1000);

    // 3a. Async rejection
    h.clearCalls();
    h.setChangeBehavior(() => Promise.reject(new Error('mk failed')));
    const req1 = { playlist: 'p.STAR01', startWith: { id: '1003', type: 'songs' } };
    const r1 = await h.m.setQueue(req1);
    assert.strictEqual(r1, h.m.queue);
    assert.strictEqual(h.calls.origSetQueue.length, 1);
    assert.strictEqual(h.calls.origSetQueue[0], req1);
    assert.ok(h.logs.some((l) => /queue jump failed \(mk failed\)/.test(l)));

    // Re-populate queue
    h.setChangeBehavior(null);
    await h.m.setQueue({ playlist: 'p.STAR01' });
    await h.advance(1000);

    // 3b. Sync throw
    h.clearCalls();
    h.setChangeBehavior(() => { throw new Error('sync boom'); });
    const req2 = { playlist: 'p.STAR01', startWith: { id: '1004', type: 'songs' } };
    const r2 = await h.m.setQueue(req2);
    assert.strictEqual(r2, h.m.queue);
    assert.strictEqual(h.calls.origSetQueue.length, 1);
    assert.strictEqual(h.calls.origSetQueue[0], req2);

    // Re-populate queue
    h.setChangeBehavior(null);
    await h.m.setQueue({ playlist: 'p.STAR01' });
    await h.advance(1000);

    // 3c. Timeout (never resolves)
    h.clearCalls();
    h.setChangeBehavior(() => new Promise(() => {}));
    const req3 = { playlist: 'p.STAR01', startWith: { id: '1005', type: 'songs' } };
    let settled = false;
    const p3 = h.m.setQueue(req3).then((r) => { settled = true; return r; });
    await h.advance(9000);
    assert.strictEqual(settled, false, 'should not time out before 10 s');
    await h.advance(2000);
    const r3 = await p3;
    assert.strictEqual(settled, true, 'should time out and fall back after 10 s');
    assert.strictEqual(r3, h.m.queue);
    assert.strictEqual(h.calls.origSetQueue.length, 1);
    assert.strictEqual(h.calls.origSetQueue[0], req3);
    assert.ok(h.logs.some((l) => /queue jump failed \(timed out after 10 s\)/.test(l)));
  });

  // Criterion 4: shuffle preserved on song row click, direct shuffleMode toggle works and restores playlist order
  await test('C4: song row click blocks m.shuffle=false; shuffle button toggles mode and restores playlist order', async () => {
    const h = createHarness({ shuffleMode: 1, panelOpen: true });
    await h.advance(1500);
    await h.m.setQueue({ playlists: ['p.STAR01'], startWith: { id: 'p.STAR01', type: 'playlists' } });
    await h.advance(1000);
    assert.strictEqual(h.m.queue.items.length, 15);
    await h.m.play();
    const shuffledOrder = h.m.queue.items.map((x) => x.id);
    const playlistOrder = Array.from({ length: 15 }, (_, i) => String(1000 + i));
    assert.deepStrictEqual(Array.from(h.shuffler._unshuffledIDs), playlistOrder, '_unshuffledIDs synced to original playlist order');

    // Simulate song row click: Apple Music sets m.shuffle = false before setQueue
    h.panel.scroller.scrollTop = 420;
    h.dispatchDocClick('track-play-button', 'click');
    h.m.shuffle = false;
    assert.strictEqual(h.m.shuffleMode, 1, 'shuffle must remain ON on song row click');
    assert.deepStrictEqual(h.m.queue.items.map((x) => x.id), shuffledOrder, 'queue order unchanged');
    await h.m.setQueue({ playlists: ['p.STAR01'], startWith: { id: 'i.L4', type: 'songs' } });
    assert.strictEqual(h.m.nowPlayingItem.id, '1004');
    assert.strictEqual(h.panel.scroller.scrollTop, 0, 'queue panel scrolled to top on row click');
    const npRow = h.panel.subheader.children.find((c) => c.id === 'dogakey-now-playing');
    assert.ok(npRow, 'now-playing row rendered in subheader');
    assert.strictEqual(npRow.querySelector('[data-role="title"]').textContent, 'Song 1004');

    // Direct shuffle button click (sets shuffleMode = 0) works and restores playlist order
    h.dispatchDocClick(null, 'click');
    h.m.shuffleMode = 0;
    assert.strictEqual(h.m.shuffleMode, 0, 'direct shuffle button turns shuffle off');
    assert.deepStrictEqual(h.m.queue.items.map((x) => x.id), playlistOrder, 'unshuffle restores original playlist order');

    // Clicking a song row with shuffle OFF jumps in playlist order so next song is next in playlist
    h.dispatchDocClick('track-play-button', 'click');
    h.m.shuffle = false;
    await h.m.setQueue({ playlists: ['p.STAR01'], startWith: { id: 'i.L6', type: 'songs' } });
    assert.strictEqual(h.m.nowPlayingItem.id, '1006');
    assert.strictEqual(h.m.queue.items[h.m.queue.position + 1].id, '1007', 'next song matches playlist order');
    assert.strictEqual(npRow.querySelector('[data-role="title"]').textContent, 'Song 1006');

    // Auto/next track updates now-playing row WITHOUT touching user scroll
    h.panel.scroller.scrollTop = 300;
    h.kitState.position = h.m.queue.position + 1;
    h.emit('nowPlayingItemDidChange');
    assert.strictEqual(npRow.querySelector('[data-role="title"]').textContent, 'Song 1007');
    assert.strictEqual(h.panel.scroller.scrollTop, 300, 'user scroll untouched on next track');

    // Closing panel removes now-playing row and does not throw
    h.panel.setOpen(false);
    await h.advance(1000);
    assert.strictEqual(h.panel.subheader.children.length, 0, 'now-playing row removed when panel closed');
  });

  console.log(`ALL ${passed} TESTS PASSED`);
})().catch((e) => {
  console.error('FAIL', e);
  process.exit(1);
});
