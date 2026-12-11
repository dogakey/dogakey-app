'use strict';
// Isolated two-process Electron test for fast-start cache persistence across real app restarts
// (Criteria 6 mock-page & Criterion 7 localStorage persistence).
// Uses a dedicated temp userData directory and local HTTP server; never touches prod app or CDP 9333.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const GUARD_SRC = fs.readFileSync(path.join(ROOT, 'src', 'guard', 'player-guard.js'), 'utf8');
const PHASE = process.env.DOGAKEY_TEST_PHASE || 'parent';

const HTML = `<!doctype html>
<html lang="ko">
<head><meta charset="utf-8"><title>dogakey faststart electron test</title></head>
<body>
  <audio id="apple-music-player" muted playsinline></audio>
  <script>
    (function () {
      const delay = (ms) => new Promise((r) => setTimeout(r, ms));
      const tracks = Array.from({ length: 20 }, (_, i) => ({
        id: 'i.E' + i,
        attributes: {
          name: 'Track ' + i,
          playParams: { id: 'i.E' + i, catalogId: String(300000 + i) },
        },
      }));
      const listeners = new Map();
      const emit = (ev) => { for (const fn of listeners.get(ev) || []) fn(); };
      const state = { items: [], position: 0, playbackState: 0, shuffleMode: 1, repeatMode: 2 };
      const shuffler = { _unshuffledIDs: [], unshuffleQueue() {} };
      const m = {
        isAuthorized: true,
        storefrontCountryCode: 'kr',
        storefrontId: 'kr',
        get shuffleMode() { return state.shuffleMode; },
        set shuffleMode(v) { state.shuffleMode = v ? 1 : 0; emit('shuffleModeDidChange'); },
        get repeatMode() { return state.repeatMode; },
        set repeatMode(v) { state.repeatMode = v; },
        get playbackState() { return state.playbackState; },
        set playbackState(v) { state.playbackState = v; },
        currentPlaybackTime: 0,
        currentPlaybackTimeRemaining: 200,
        get nowPlayingItem() { return state.items[state.position] || null; },
        queue: {
          get items() { return state.items; },
          get position() { return state.position; },
          remove: async (i) => { state.items.splice(i, 1); },
        },
        getPlaybackController: () => ({ _shuffler: shuffler }),
        addEventListener(ev, fn) {
          if (!listeners.has(ev)) listeners.set(ev, []);
          listeners.get(ev).push(fn);
        },
        api: {
          music: async (url, params = {}) => {
            if (/\\/v1\\/me\\/storefront/.test(url)) return { data: { data: [{ id: 'kr' }] } };
            if (/\\/v1\\/me\\/library\\/playlists\\/[^/]+\\/tracks/.test(url)) {
              await delay(180);
              const off = Number(params.offset || 0);
              const lim = Number(params.limit || 100);
              return { data: { data: tracks.slice(off, off + lim), meta: { total: tracks.length } } };
            }
            if (/\\/v1\\/catalog\\/[^/]+\\/songs/.test(url)) {
              await delay(140);
              const ids = String(params.ids || '').split(',').filter(Boolean);
              return { data: { data: ids.map((id) => ({ id })) } };
            }
            return { data: { data: [] } };
          },
        },
        setQueue: async (d) => {
          await delay(220);
          const songs = (d && Array.isArray(d.songs)) ? d.songs : [];
          state.items = songs.map((id) => ({
            id: String(id),
            title: 'Song ' + id,
            playParams: { catalogId: String(id), id: String(id) },
          }));
          state.position = 0;
          state.playbackState = 1;
          shuffler._unshuffledIDs = state.items.map((it) => it.id);
          setTimeout(() => {
            state.playbackState = 2;
            emit('playbackStateDidChange');
          }, 120);
          return m.queue;
        },
        playLater: async (d) => {
          await delay(50);
          const songs = (d && Array.isArray(d.songs)) ? d.songs : [];
          for (const id of songs) {
            state.items.push({
              id: String(id),
              title: 'Song ' + id,
              playParams: { catalogId: String(id), id: String(id) },
            });
          }
        },
        play: async () => { state.playbackState = 2; emit('playbackStateDidChange'); },
      };
      window.MusicKit = { getInstance: () => m };
    })();
  </script>
</body>
</html>`;

if (PHASE === 'parent') {
  const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'dogakey-faststart-elec-'));
  const electronBin = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron');
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(HTML);
  });

  function runChild(phase, baseEnv) {
    return new Promise((resolve, reject) => {
      const child = spawn(electronBin, [__filename], {
        env: Object.assign({}, baseEnv, { DOGAKEY_TEST_PHASE: phase }),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`Electron ${phase} phase timed out`));
      }, 30000);
      child.stdout.on('data', (d) => process.stdout.write(d));
      child.stderr.on('data', (d) => process.stderr.write(d));
      child.on('error', (err) => { clearTimeout(timer); reject(err); });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
  }

  server.listen(0, '127.0.0.1', async () => {
    const port = server.address().port;
    const baseEnv = Object.assign({}, process.env, {
      DISPLAY: process.env.DISPLAY || ':0',
      DOGAKEY_TEST_USERDATA: tmpUserData,
      DOGAKEY_TEST_PORT: String(port),
    });

    let failed = false;
    try {
      console.log('--- Electron Process #1 (cold start, no cache) ---');
      const code1 = await runChild('cold', baseEnv);
      assert.strictEqual(code1, 0, `Electron cold phase exited with ${code1}`);

      console.log('--- Electron Process #2 (after restart, warm cache x5) ---');
      const code2 = await runChild('warm', baseEnv);
      assert.strictEqual(code2, 0, `Electron warm phase exited with ${code2}`);
      console.log('PASS ELECTRON: cache persisted across Electron restart and 5/5 warm starts used path=cache');
    } catch (e) {
      failed = true;
      console.error('FAIL ELECTRON:', e);
    } finally {
      server.close();
      fs.rmSync(tmpUserData, { recursive: true, force: true });
      process.exit(failed ? 1 : 0);
    }
  });
} else {
  const { app, BrowserWindow } = require('electron');
  const tmpUserData = process.env.DOGAKEY_TEST_USERDATA;
  const port = process.env.DOGAKEY_TEST_PORT;
  app.setPath('userData', tmpUserData);
  app.commandLine.appendSwitch('mute-audio');
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  async function runPhase() {
    const logs = [];
    const win = new BrowserWindow({
      width: 1024,
      height: 640,
      show: false,
      webPreferences: { offscreen: true, contextIsolation: false, nodeIntegration: false, sandbox: true },
    });
    win.webContents.on('console-message', (_e, _lvl, msg) => {
      if (typeof msg === 'string' && msg.includes('fast start:')) {
        logs.push(msg);
        console.log('LOG:', msg);
      }
    });

    await win.loadURL(`http://127.0.0.1:${port}/kr/library/playlist/p.ELEC01`);

    if (PHASE === 'cold') {
      const before = await win.webContents.executeJavaScript(`localStorage.getItem('dogakey.plCache.p.ELEC01')`);
      assert.strictEqual(before, null, 'cold phase must start with no cache');
      await win.webContents.executeJavaScript(GUARD_SRC);
      await wait(1200); // wait for patchSetQueue interval
      const t0 = Date.now();
      await win.webContents.executeJavaScript(`window.MusicKit.getInstance().setQueue({ playlist: 'p.ELEC01' }).then(() => true)`);
      const coldMs = Date.now() - t0;
      await wait(1200); // let background fill & playing complete
      const afterRaw = await win.webContents.executeJavaScript(`localStorage.getItem('dogakey.plCache.p.ELEC01')`);
      assert.ok(afterRaw, 'cold phase must save playlist cache after complete fill');
      const after = JSON.parse(afterRaw);
      assert.strictEqual(after.ids.length, 20, 'saved cache must have 20 ids');
      assert.strictEqual(after.total, 20, 'saved cache total must be 20');
      assert.ok(logs.some((l) => /path=read steps /.test(l)), 'cold start must use path=read');
      assert.ok(logs.some((l) => /fast start: first playing \d+ms after queued/.test(l)), 'cold start must log first playing');
      console.log(`COLD_START_QUEUE_MS=${coldMs} CACHED_IDS=${after.ids.length}`);
    } else if (PHASE === 'warm') {
      const persistedRaw = await win.webContents.executeJavaScript(`localStorage.getItem('dogakey.plCache.p.ELEC01')`);
      assert.ok(persistedRaw, 'cache MUST persist in localStorage after Electron restart');
      const persisted = JSON.parse(persistedRaw);
      assert.strictEqual(persisted.ids.length, 20, 'persisted cache must have 20 ids');
      console.log(`PERSISTED_AFTER_RESTART=yes ids=${persisted.ids.length} total=${persisted.total}`);

      await win.webContents.executeJavaScript(GUARD_SRC);
      await wait(1200); // wait for patchSetQueue interval

      const times = [];
      for (let i = 1; i <= 5; i++) {
        const t0 = Date.now();
        await win.webContents.executeJavaScript(`window.MusicKit.getInstance().setQueue({ playlist: 'p.ELEC01' }).then(() => true)`);
        const dt = Date.now() - t0;
        times.push(dt);
        await wait(600); // allow first playing + background fill to settle
      }
      const cacheLogs = logs.filter((l) => /path=cache steps head=0 page=0 check=0 /.test(l));
      const playLogs = logs.filter((l) => /fast start: first playing \d+ms after queued/.test(l));
      assert.strictEqual(cacheLogs.length, 5, `expected 5 path=cache logs, got ${cacheLogs.length}`);
      assert.strictEqual(playLogs.length, 5, `expected 5 first playing logs, got ${playLogs.length}`);
      const sorted = times.slice().sort((a, b) => a - b);
      const median = sorted[Math.floor(sorted.length / 2)];
      console.log(`WARM_START_QUEUE_MS=[${times.join(',')}] MEDIAN_MS=${median}`);
    }

    win.destroy();
  }

  app.whenReady()
    .then(runPhase)
    .then(() => { app.quit(); })
    .catch((e) => {
      console.error(`FAIL PHASE ${PHASE}:`, e);
      app.exit(1);
    });
}
