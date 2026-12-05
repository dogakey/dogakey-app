'use strict';
// Isolated Electron screenshot test for the server-wait banners ("checking" and "reconnected").
// 별도 Electron 인스턴스에서 서버 대기 띠 2장(확인 중, 다시 연결됨)을 캡처하고 한 줄 표시를 검증한다.
const { app, BrowserWindow } = require('electron');
const http = require('http');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

app.commandLine.appendSwitch('mute-audio');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-background-timer-throttling');

const ROOT = path.join(__dirname, '..');
const GUARD_SRC = fs.readFileSync(path.join(ROOT, 'src', 'guard', 'player-guard.js'), 'utf8');
const SHOTS_DIR = path.join(ROOT, 'shots');
fs.mkdirSync(SHOTS_DIR, { recursive: true });

const HTML = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<title>dogakey srvwait preview</title>
<style>
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #1f1f21; color: #f5f5f7; font-family: "Noto Sans KR", "Malgun Gothic", system-ui, sans-serif; }
  .shell { padding: 84px 36px 36px; }
  .card { max-width: 720px; margin: 0 auto; padding: 24px; border-radius: 14px; background: #2c2c2e; box-shadow: 0 8px 28px rgba(0,0,0,.35); }
  .title { font-size: 20px; font-weight: 700; margin: 0 0 8px; }
  .sub { font-size: 14px; color: rgba(255,255,255,.68); margin: 0; }
</style>
</head>
<body>
  <div class="shell">
    <div class="card">
      <div class="title">Apple Music — 테스트 화면</div>
      <p class="sub">서버 대기 알림 띠가 상단에 한 줄로 표시되는지 확인하는 격리 화면입니다.</p>
    </div>
  </div>
  <audio id="apple-music-player" muted playsinline></audio>
  <script>
    const state = { st: 2, t: 12.0, startedAt: Date.now(), fixed: null, pos: 0 };
    const items = [{ id: '1001', title: '행복', playParams: { catalogId: '1001' } }];
    const queue = { items, get position() { return state.pos; }, remove: async () => {} };
    const m = {
      isAuthorized: true,
      repeatMode: 2,
      shuffleMode: 0,
      previewOnly: false,
      storefrontCountryCode: 'kr',
      storefrontId: 'kr',
      musicUserToken: 'MOCK_TOKEN',
      developerToken: '',
      queue,
      get playbackState() { return state.st; },
      get currentPlaybackTime() { return state.fixed !== null ? state.fixed : (Date.now() - state.startedAt) / 1000; },
      get currentPlaybackTimeRemaining() { return 180; },
      get nowPlayingItem() { return items[0]; },
      api: { music: async () => ({ data: { data: [{ id: '1001' }] } }) },
      changeToMediaAtIndex: async () => {},
      play: async () => { state.st = 2; state.startedAt = Date.now() - 12000; state.fixed = null; },
      setQueue: async () => queue,
      playLater: async () => {},
      addEventListener() {},
    };
    window.MusicKit = { getInstance: () => m };
    window.__mockState = state;
  </script>
</body>
</html>`;

let server = null;

function startServer() {
  return new Promise((resolve) => {
    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(HTML);
    });
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function run() {
  const port = await startServer();
  const win = new BrowserWindow({
    width: 1280,
    height: 720,
    show: false,
    webPreferences: { offscreen: true, contextIsolation: false, nodeIntegration: false, sandbox: true },
  });
  await win.loadURL(`http://127.0.0.1:${port}/`);
  await win.webContents.executeJavaScript(GUARD_SRC);
  // Wait one guard tick so started=true is recorded.
  await wait(1300);

  // Override probe to let us drive the two banner states deterministically.
  await win.webContents.executeJavaScript(`
    window.__probeNextOk = false;
    window.__dogakeySrvWaitProbe = () => new Promise((resolve) => {
      setTimeout(() => {
        if (window.__probeNextOk) resolve({ ok: true, status: 200, result: 'http-200', ms: 120 });
        else resolve({ ok: false, status: 0, result: 'timeout', ms: 4000 });
      }, 50);
    });
    window.__mockState.st = 1;
    window.__mockState.fixed = 12.0;
    window.__dogakeyOnServerNet({
      type: 'error',
      id: 'shot-1',
      host: 'play.itunes.apple.com',
      ep: 'widevineCert',
      error: 'net::ERR_CONNECTION_TIMED_OUT',
      durMs: 15000,
    });
  `);
  // Click the retry button once so it shows "(1번째 확인, 경과 ...초)".
  await wait(1200);
  await win.webContents.executeJavaScript(`(() => {
    const btn = document.getElementById('dogakey-srvwait-retry');
    if (btn) btn.click();
  })()`);
  await wait(400);

  const checkMetrics = await win.webContents.executeJavaScript(`(() => {
    const b = document.getElementById('dogakey-srvwait');
    const t = document.getElementById('dogakey-srvwait-text');
    const br = b ? b.getBoundingClientRect() : null;
    const tr = t ? t.getBoundingClientRect() : null;
    return {
      text: t ? t.textContent : '',
      bannerW: br ? Math.round(br.width) : 0,
      bannerH: br ? Math.round(br.height) : 0,
      textLines: t ? t.getClientRects().length : 0,
      textH: tr ? Math.round(tr.height) : 0,
      viewportW: window.innerWidth,
      fitsWidth: br ? br.width <= window.innerWidth - 16 : false,
    };
  })()`);
  console.log('CHECKING_METRICS', JSON.stringify(checkMetrics));
  assert.ok(checkMetrics.text.includes('애플 서버가 응답하지 않습니다'), 'checking text present');
  assert.strictEqual(checkMetrics.textLines, 1, `checking text must be single line, got ${checkMetrics.textLines}`);
  assert.ok(checkMetrics.fitsWidth, 'checking banner must fit within viewport width');

  const img1 = await win.webContents.capturePage();
  const shot1 = path.join(SHOTS_DIR, 'srvwait_checking.png');
  fs.writeFileSync(shot1, img1.toPNG());
  console.log('SAVED', shot1);

  // Now let the next probe succeed and capture the "다시 연결되었습니다" banner.
  await win.webContents.executeJavaScript(`(() => {
    window.__probeNextOk = true;
    const btn = document.getElementById('dogakey-srvwait-retry');
    if (btn) btn.click();
  })()`);
  await wait(1200);

  const recMetrics = await win.webContents.executeJavaScript(`(() => {
    const b = document.getElementById('dogakey-srvwait');
    const t = document.getElementById('dogakey-srvwait-text');
    const br = b ? b.getBoundingClientRect() : null;
    return {
      text: t ? t.textContent : '',
      bannerW: br ? Math.round(br.width) : 0,
      bannerH: br ? Math.round(br.height) : 0,
      textLines: t ? t.getClientRects().length : 0,
      fitsWidth: br ? br.width <= window.innerWidth - 16 : false,
    };
  })()`);
  console.log('RECONNECTED_METRICS', JSON.stringify(recMetrics));
  assert.strictEqual(recMetrics.text, '다시 연결되었습니다', 'reconnected text present');
  assert.strictEqual(recMetrics.textLines, 1, `reconnected text must be single line, got ${recMetrics.textLines}`);
  assert.ok(recMetrics.fitsWidth, 'reconnected banner must fit within viewport width');

  const img2 = await win.webContents.capturePage();
  const shot2 = path.join(SHOTS_DIR, 'srvwait_reconnected.png');
  fs.writeFileSync(shot2, img2.toPNG());
  console.log('SAVED', shot2);

  await win.webContents.executeJavaScript('window.__dogakeyStop && window.__dogakeyStop();');
  win.destroy();
  if (server) server.close();
  console.log('PASS ELECTRON BANNER SCREENSHOTS');
  app.quit();
}

app.whenReady().then(() => run().catch((e) => {
  console.error('FAIL:', e);
  if (server) server.close();
  app.exit(1);
}));
