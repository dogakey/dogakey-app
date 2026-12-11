'use strict';
// Isolated Electron test: loads a local page in a separate Electron instance (temp userData, no CDP 9333),
// injects authtrace + player-guard, and verifies real DOM MutationObserver logging for error dialogs.
const { app, BrowserWindow } = require('electron');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'dogakey-dialoglog-test-'));
app.setPath('userData', tmpUserData);
app.commandLine.appendSwitch('mute-audio');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

const ROOT = path.join(__dirname, '..');
const AUTHTRACE_SRC = fs.readFileSync(path.join(ROOT, 'src', 'guard', 'authtrace.js'), 'utf8');
const GUARD_SRC = fs.readFileSync(path.join(ROOT, 'src', 'guard', 'player-guard.js'), 'utf8');

const HTML = `<!doctype html>
<html lang="ko">
<head><meta charset="utf-8"><title>dogakey dialoglog test</title></head>
<body>
  <audio id="apple-music-player" muted playsinline></audio>
  <script>
    const m = {
      isAuthorized: true,
      playbackState: 2,
      currentPlaybackTime: 18.4,
      currentPlaybackTimeRemaining: 120,
      repeatMode: 0,
      shuffleMode: 0,
      nowPlayingItem: { id: '1001', title: 'Test', playParams: { catalogId: '1001' } },
      queue: { position: 3, items: [{ id: '1001', title: 'Test', playParams: { catalogId: '1001' } }] },
      play: async () => {},
      addEventListener() {},
    };
    window.MusicKit = { getInstance: () => m };
  </script>
</body>
</html>`;

let server = null;
function startServer() {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      if (req.url === '/err503') {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('Service Unavailable');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(HTML);
    });
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function run() {
  const port = await startServer();
  const logs = [];
  const win = new BrowserWindow({
    width: 1024,
    height: 640,
    show: false,
    webPreferences: { offscreen: true, contextIsolation: false, nodeIntegration: false, sandbox: true },
  });
  win.webContents.on('console-message', (_e, _lvl, msg) => {
    if (typeof msg === 'string' && msg.includes('page-dialog')) {
      logs.push(msg);
      console.log('CONSOLE:', msg);
    }
  });

  await win.loadURL(`http://127.0.0.1:${port}/`);
  await win.webContents.executeJavaScript(AUTHTRACE_SRC + '; window.__dogakeyAuthTrace.install();');
  await win.webContents.executeJavaScript(GUARD_SRC);

  // 1. Plain text & unrelated modal -> 0 logs
  await win.webContents.executeJavaScript(`(() => {
    const plain = document.createElement('div');
    plain.textContent = '오류가 발생했습니다';
    document.body.appendChild(plain);

    const unrelated = document.createElement('div');
    unrelated.setAttribute('role', 'dialog');
    unrelated.innerHTML = '<h2>로그아웃하시겠습니까</h2><button>취소</button><button>로그아웃</button>';
    document.body.appendChild(unrelated);
  })()`);
  await wait(150);
  assert.strictEqual(logs.length, 0, 'Plain text and unrelated modal must not log');

  // 2. Simulate recent 503 via __dogakeyOnHttpNet, then inject error alertdialog
  await win.webContents.executeJavaScript(`(() => {
    window.__dogakeyOnHttpNet({
      status: 503,
      method: 'POST',
      where: 'play.music.apple.com/WebObjects/MZPlay.woa/wa/webPlayback',
      at: Date.now() - 2000,
    });
    const dlg = document.createElement('div');
    dlg.id = 'test-err-dlg';
    dlg.setAttribute('role', 'alertdialog');
    dlg.innerHTML = '<h2>오류가 발생했습니다</h2><p>문제가 발생했습니다. 페이지를 새로 고치고 다시 시도하십시오.</p><button>승인</button>';
    document.body.appendChild(dlg);
  })()`);
  await wait(150);
  assert.strictEqual(logs.length, 1, 'Expected 1 shown log in Electron, got: ' + JSON.stringify(logs));
  assert.match(logs[0], /^\[dogakey\] page-dialog shown /);
  assert.match(logs[0], /title="오류가 발생했습니다"/);
  assert.match(logs[0], /buttons="승인"/);
  assert.match(logs[0], /state=2 idx=3/);
  assert.match(logs[0], /503 POST play\.music\.apple\.com/);

  // 3. Mutate attribute on existing modal -> no duplicate
  await win.webContents.executeJavaScript(`(() => {
    const dlg = document.getElementById('test-err-dlg');
    dlg.setAttribute('aria-modal', 'true');
  })()`);
  await wait(150);
  assert.strictEqual(logs.length, 1, 'Mutating active dialog must not duplicate shown');

  // 4. Remove modal -> gone 1 line
  await wait(300);
  await win.webContents.executeJavaScript(`(() => {
    const dlg = document.getElementById('test-err-dlg');
    if (dlg) dlg.remove();
  })()`);
  await wait(150);
  assert.strictEqual(logs.length, 2, 'Expected 2 logs (shown + gone), got: ' + JSON.stringify(logs));
  assert.match(logs[1], /^\[dogakey\] page-dialog gone after=/);

  console.log('PASS ELECTRON: page-dialog shown/no-dup/gone verified in real Chromium DOM');
  win.destroy();
}

app.whenReady()
  .then(run)
  .then(() => {
    if (server) server.close();
    fs.rmSync(tmpUserData, { recursive: true, force: true });
    app.quit();
  })
  .catch((e) => {
    console.error('FAIL ELECTRON:', e);
    if (server) server.close();
    fs.rmSync(tmpUserData, { recursive: true, force: true });
    process.exit(1);
  });
