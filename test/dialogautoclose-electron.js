'use strict';
// Isolated Electron test: loads a local page in a separate Electron instance (temp userData, no CDP 9333),
// injects authtrace + player-guard, and verifies the error dialog auto-close in real Chromium (mock dialog, no Apple servers).
const { app, BrowserWindow } = require('electron');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'dogakey-autoclose-test-'));
app.setPath('userData', tmpUserData);
app.commandLine.appendSwitch('mute-audio');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

const ROOT = path.join(__dirname, '..');
const AUTHTRACE_SRC = fs.readFileSync(path.join(ROOT, 'src', 'guard', 'authtrace.js'), 'utf8');
const GUARD_SRC = fs.readFileSync(path.join(ROOT, 'src', 'guard', 'player-guard.js'), 'utf8');

const HTML = `<!doctype html>
<html lang="ko">
<head><meta charset="utf-8"><title>dogakey autoclose test</title></head>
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
    width: 1024, height: 640, show: false,
    webPreferences: { offscreen: true, contextIsolation: false, nodeIntegration: false, sandbox: true },
  });
  win.webContents.on('console-message', (_e, _lvl, msg) => {
    if (typeof msg === 'string' && msg.includes('page-dialog') && !msg.includes('page-dialog-html')) logs.push(msg);
  });
  await win.loadURL(`http://127.0.0.1:${port}/`);
  await win.webContents.executeJavaScript(AUTHTRACE_SRC + '; window.__dogakeyAuthTrace.install();');
  await win.webContents.executeJavaScript(GUARD_SRC);

  // 1. realistic dialog: clicking the button removes the dialog
  await win.webContents.executeJavaScript(`(() => {
    window.__clicks = 0;
    const dlg = document.createElement('div');
    dlg.id = 'e1'; dlg.setAttribute('role', 'alertdialog');
    dlg.innerHTML = '<h2>오류가 발생했습니다</h2><p>문제가 발생했습니다.</p><button id="ok">승인</button>';
    dlg.querySelector('#ok').addEventListener('click', () => { window.__clicks++; dlg.remove(); });
    document.body.appendChild(dlg);
  })()`);
  await wait(3600);
  const clicks = await win.webContents.executeJavaScript('window.__clicks');
  const gone = await win.webContents.executeJavaScript('!document.getElementById("e1")');
  assert.strictEqual(clicks, 1, 'exactly one click, logs: ' + JSON.stringify(logs));
  assert.ok(gone, 'dialog removed by its own button handler');
  assert.ok(logs.some((l) => /page-dialog autoclose ok=true/.test(l)), JSON.stringify(logs));
  assert.ok(logs.some((l) => /page-dialog gone/.test(l)), JSON.stringify(logs));

  // 2. dialog with two buttons stays untouched
  await wait(5200);
  await win.webContents.executeJavaScript(`(() => {
    window.__clicks2 = 0;
    const dlg = document.createElement('div');
    dlg.id = 'e2'; dlg.setAttribute('role', 'alertdialog');
    dlg.innerHTML = '<h2>오류가 발생했습니다</h2><button id="a">승인</button><button id="b">취소</button>';
    dlg.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => { window.__clicks2++; }));
    document.body.appendChild(dlg);
  })()`);
  await wait(3600);
  assert.strictEqual(await win.webContents.executeJavaScript('window.__clicks2'), 0, 'two-button dialog untouched');
  assert.ok(logs.some((l) => /autoclose-skip reason=buttons-2/.test(l)), JSON.stringify(logs));
  console.log('PASS ELECTRON: autoclose clicked the single 승인 button; two-button dialog left alone');
  win.destroy();
}

app.whenReady()
  .then(run)
  .then(() => { server.close(); app.exit(0); })
  .catch((e) => { console.error('FAIL', e); try { server.close(); } catch (_) {} app.exit(1); });
