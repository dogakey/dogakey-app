'use strict';
// Simulation of the guard against a mocked MusicKit page on a virtual clock.
// usage: node test/guard-sim.js <path-to-guard.js> <scenario> <virtual-minutes>
const fs = require('fs'), vm = require('vm');
const [,, guardPath, scenario, minutesArg] = process.argv;
const SRC = fs.readFileSync(guardPath, 'utf8');
const MIN = Number(minutesArg || 30);
let vnow = Date.parse('2026-11-21T10:00:00Z');
const timers = []; let tid = 0;
const store = new Map();
const localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
class FDate extends Date { constructor(...a) { if (a.length) super(...a); else super(vnow); } static now() { return vnow; } }
const counts = { change: 0, reload: 0, play: 0, setQueue: 0, remove: 0 };
const logs = [];
let mode = 'ok', signedIn = true, pageStart = vnow, pages = 0;

function newPage() {
  pages++; pageStart = vnow;
  const els = new Map();
  const mkEl = () => ({ style: {}, remove() { if (this.id) els.delete(this.id); }, set onclick(f) {} });
  const document = {
    body: { appendChild(e) { if (e.id) els.set(e.id, e); } },
    getElementById: (id) => els.get(id) || null,
    createElement: () => mkEl(),
    querySelectorAll: () => [],
    addEventListener() {},
  };
  const items = Array.from({ length: 30 }, (_, i) => ({ title: 'Song ' + i, playParams: { catalogId: String(1000 + i) } }));
  const kitState = { items, position: 3, started: vnow, playing: false };
  const m = {
    get isAuthorized() { return signedIn; },
    set isAuthorized(v) {},
    repeatMode: 2, shuffleMode: 0, previewOnly: false, storefrontCountryCode: 'kr',
    queue: { get items() { return kitState.items; }, get position() { return kitState.position; }, remove: async (i) => { counts.remove++; kitState.items.splice(i, 1); } },
    get playbackState() { if (mode === 'paused') return 3; if (!kitState.playing && mode !== 'ok') return mode === 'frozen' ? 2 : 4; return mode === 'ok' || kitState.playing ? 2 : 4; },
    get currentPlaybackTime() { return mode === 'frozen' ? 42 : ((vnow - kitState.started) / 1000) % 200; },
    get currentPlaybackTimeRemaining() { return 200 - this.currentPlaybackTime; },
    get nowPlayingItem() { return kitState.items[kitState.position] || null; },
    api: { music: async (url) => (/storefront/.test(url) ? { data: { data: [{ id: 'kr' }] } } : { data: { data: kitState.items.map((it) => ({ id: it.playParams.catalogId })) } }) },
    changeToMediaAtIndex: async (i) => { counts.change++; kitState.position = i; kitState.started = vnow; },
    play: async () => { counts.play++; if (mode === 'ok') kitState.playing = true; },
    setQueue: async (o) => { counts.setQueue++; kitState.items = (o.songs || Array.from({ length: 30 }, (_, i) => 1000 + i)).map((id, i) => ({ title: 'Song ' + i, playParams: { catalogId: String(id) } })); kitState.position = 0; kitState.started = vnow; },
    playLater: async () => {},
  };
  const ctx = {
    document, localStorage, console: { info: (...a) => logs.push([vnow, a.join(' ')]), warn() {}, log() {} },
    navigator: { onLine: true }, fetch: async () => ({}), AbortController, URL, Promise, JSON, Math, Set, Map, Array, Object, String, Number, RegExp, Error,
    location: { get href() { return 'https://music.apple.com/kr/library/playlist/p.ABC123'; }, pathname: '/kr/library/playlist/p.ABC123', origin: 'https://music.apple.com', search: '', reload() { counts.reload++; reloadRequested = true; }, set href(v) { counts.reload++; reloadRequested = true; } },
    setTimeout: (fn, ms) => { timers.push({ id: ++tid, at: vnow + (ms || 0), fn }); return tid; },
    clearTimeout: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    setInterval: (fn, ms) => { timers.push({ id: ++tid, at: vnow + ms, fn, every: ms }); return tid; },
    clearInterval: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    Date: FDate,
  };
  ctx.window = ctx; ctx.window.postMessage = () => {}; ctx.window.MusicKit = { getInstance: () => m };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  return ctx;
}
let reloadRequested = false;
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
async function advance(ms) {
  const end = vnow + ms;
  while (vnow < end) {
    const next = timers.reduce((a, t) => (!a || t.at < a.at ? t : a), null);
    if (!next || next.at > end) { vnow = end; break; }
    vnow = Math.max(vnow, next.at);
    if (next.every) next.at += next.every; else timers.splice(timers.indexOf(next), 1);
    Promise.resolve().then(() => next.fn()).catch(() => {});
    await flush();
    if (reloadRequested) { reloadRequested = false; timers.length = 0; newPage(); await flush(); }
  }
}
(async () => {
  newPage(); await flush();
  await advance(8000); // healthy start so the guard marks playback as started
  const totalMs = MIN * 60000;
  if (scenario === 'stopped') { mode = 'stopped'; await advance(totalMs); }
  else if (scenario === 'frozen') { mode = 'frozen'; await advance(totalMs); }
  else if (scenario === 'signedout') { signedIn = false; await advance(totalMs); const bannerShown = logs.some((l) => /signed out/.test(l[1])); console.log('signed-out logged:', bannerShown); signedIn = true; const before = { ...counts }; await advance(150000); console.log('after sign-in (150 s): reloads', counts.reload - before.reload, 'changes', counts.change - before.change); }
  else if (scenario === 'paused') {
    // The user pauses; later the page reloads (app restart) with a saved list pending. Nothing may be played,
    // restored, skipped or reloaded until the user plays again.
    mode = 'paused'; await advance(totalMs / 2);
    store.set('dogakey.restore', JSON.stringify({ at: vnow, url: 'https://music.apple.com/kr/library/playlist/p.ABC123', all: null, startIdx: 0, rep: 2, shuf: 0, reason: 'test' }));
    timers.length = 0; newPage(); await flush(); await advance(totalMs / 2);
    const c1 = { ...counts };
    mode = 'ok'; await advance(30000);
    console.log('paused: actions while paused', JSON.stringify(c1), '| pause logged:', logs.some((l) => /paused by the user/.test(l[1])), '| resume logged:', logs.some((l) => /playing again/.test(l[1])));
  }
  else if (scenario === 'recover') { mode = 'stopped'; await advance(5 * 60000); const c1 = { ...counts }; mode = 'ok'; kitStatePlaying(); await advance(totalMs); console.log('recover: actions during failure', JSON.stringify(c1), '| after recovery', JSON.stringify(counts), '| reset logged:', logs.some((l) => /failure count .* reset/.test(l[1]))); }
  console.log(`scenario=${scenario} minutes=${MIN} counts=${JSON.stringify(counts)} pages=${pages}`);
  const recs = (process.env.ALL ? logs : logs.filter((l) => /recovery #|signed|waiting|restart|playing normally/.test(l[1]))).slice(process.env.ALL ? -25 : 0, process.env.ALL ? undefined : 14);
  recs.forEach((l) => console.log(' ', Math.round((l[0] - Date.parse('2026-11-21T10:00:00Z')) / 1000) + 's', l[1].replace('[dogakey] ', '').slice(0, 120)));
})();
function kitStatePlaying() {}
