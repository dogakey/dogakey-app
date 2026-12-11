'use strict';
// Isolated Electron test: separate instance (temp userData, local HTTP port, no CDP 9333),
// injects player-guard + main.js evidence handler, triggers a fake error dialog,
// and verifies real HTML + PNG evidence files on disk.
const { app, BrowserWindow } = require('electron');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'dogakey-ev-electron-'));
const tmpEvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dogakey-ev-out-'));
app.setPath('userData', tmpUserData);
app.commandLine.appendSwitch('mute-audio');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

const ROOT = path.join(__dirname, '..');
const AUTHTRACE_SRC = fs.readFileSync(path.join(ROOT, 'src', 'guard', 'authtrace.js'), 'utf8');
const GUARD_SRC = fs.readFileSync(path.join(ROOT, 'src', 'guard', 'player-guard.js'), 'utf8');
const MAIN_SRC = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');

function loadMainEvidenceFactory() {
  const sanitizeMatch = MAIN_SRC.match(/function sanitizeDiag\(s\) \{[\s\S]*?\n\}/);
  const factoryMatch = MAIN_SRC.match(/function createDialogEvidenceHandler\(dir, capturePage, writeLine, opts\) \{[\s\S]*?\n\}/);
  assert.ok(sanitizeMatch && factoryMatch);
  const ctx = { fs, path, Buffer, Date, JSON, Promise, Map, Set, Array, String, Number, Object, RegExp, Math };
  vm.createContext(ctx);
  vm.runInContext(`${sanitizeMatch[0]}\n${factoryMatch[0]}`, ctx);
  return ctx.createDialogEvidenceHandler;
}

const HTML = `<!doctype html>
<html lang="ko">
<head><meta charset="utf-8"><title>dogakey evidence electron test</title>
<style>body{background:#111;color:#fff;font-family:sans-serif;padding:24px}</style>
</head>
<body>
  <audio id="apple-music-player" muted playsinline></audio>
  <script>
    const m = {
      isAuthorized: true, playbackState: 2, currentPlaybackTime: 12.5,
      currentPlaybackTimeRemaining: 100, repeatMode: 0, shuffleMode: 0,
      nowPlayingItem: { id: '1001', title: 'Test', playParams: { catalogId: '1001' } },
      queue: { position: 3, items: [{ id: '1001', title: 'Test', playParams: { catalogId: '1001' } }] },
      play: async () => {}, addEventListener() {},
    };
    window.MusicKit = { getInstance: () => m };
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
  const createHandler = loadMainEvidenceFactory();
  const mainLogs = [];
  const win = new BrowserWindow({
    width: 1024,
    height: 640,
    x: -3000,
    y: -3000,
    show: true,
    skipTaskbar: true,
    webPreferences: { contextIsolation: false, nodeIntegration: false, sandbox: true },
  });
  const evHandler = createHandler(tmpEvDir, () => win.webContents.capturePage(), (line) => {
    mainLogs.push(line);
    console.log('MAINLOG:', line);
  });

  win.webContents.on('console-message', (_e, _lvl, msg) => {
    if (typeof msg !== 'string' || !msg.startsWith('[dogakey]')) return;
    evHandler.onConsole(msg);
  });

  await win.loadURL(`http://127.0.0.1:${port}/`);
  await win.webContents.executeJavaScript(AUTHTRACE_SRC + '; window.__dogakeyAuthTrace.install();');
  await win.webContents.executeJavaScript(GUARD_SRC);
  await wait(400);

  await win.webContents.executeJavaScript(`(() => {
    const dlg = document.createElement('div');
    dlg.id = 'apple-err-modal';
    dlg.className = 'action-modal error-dialog';
    dlg.setAttribute('role', 'alertdialog');
    dlg.setAttribute('aria-modal', 'true');
    dlg.setAttribute('style', 'background:#222;padding:20px;border:1px solid #666;');
    dlg.setAttribute('data-test', 'secret-attr');
    dlg.innerHTML = '<h2>오류가 발생했습니다</h2><p>문제가 발생했습니다. 페이지를 새로 고치고 다시 시도하십시오.</p><a href="https://music.apple.com/?token=ABC" class="help-link">도움말</a><button type="button" class="ok-btn">승인</button>';
    document.body.appendChild(dlg);
  })()`);

  await wait(500);

  const files = fs.readdirSync(tmpEvDir).sort();
  const htmlFile = files.find((f) => f.endsWith('.html'));
  const pngFile = files.find((f) => f.endsWith('.png'));
  assert.ok(htmlFile, 'HTML evidence file must exist: ' + JSON.stringify(files));
  assert.ok(pngFile, 'PNG evidence file must exist: ' + JSON.stringify(files));

  const htmlPath = path.join(tmpEvDir, htmlFile);
  const pngPath = path.join(tmpEvDir, pngFile);
  const htmlStat = fs.statSync(htmlPath);
  const pngStat = fs.statSync(pngPath);
  assert.strictEqual(htmlStat.mode & 0o777, 0o600, 'HTML permission 0600');
  assert.strictEqual(pngStat.mode & 0o777, 0o600, 'PNG permission 0600');

  const htmlContent = fs.readFileSync(htmlPath, 'utf8');
  assert.ok(htmlContent.includes('role="alertdialog"'), 'role preserved');
  assert.ok(htmlContent.includes('class="action-modal error-dialog"'), 'class preserved');
  assert.ok(!htmlContent.includes('href='), 'href stripped');
  assert.ok(!htmlContent.includes('style='), 'style stripped');
  assert.ok(!htmlContent.includes('data-test'), 'data-* stripped');

  const pngBuf = fs.readFileSync(pngPath);
  assert.ok(pngBuf.length > 100 && pngBuf.slice(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])), 'Valid PNG signature');

  console.log('EVIDENCE_HTML_FILE:', htmlFile);
  console.log('EVIDENCE_HTML_SNIPPET:', htmlContent.slice(0, 400).replace(/\n/g, '\\n'));
  console.log('EVIDENCE_PNG_FILE:', pngFile, 'bytes=' + pngStat.size);
  console.log('PASS ELECTRON EVIDENCE: HTML + PNG generated with 0600 permissions');

  win.destroy();
}

app.whenReady()
  .then(run)
  .then(() => {
    if (server) server.close();
    fs.rmSync(tmpUserData, { recursive: true, force: true });
    fs.rmSync(tmpEvDir, { recursive: true, force: true });
    app.quit();
  })
  .catch((e) => {
    console.error('FAIL ELECTRON EVIDENCE:', e);
    if (server) server.close();
    fs.rmSync(tmpUserData, { recursive: true, force: true });
    fs.rmSync(tmpEvDir, { recursive: true, force: true });
    process.exit(1);
  });
