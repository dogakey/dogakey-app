'use strict';
// Isolated Electron ClearKey EME integration test for dogakey key diagnostic logging (Criteria 1-5).
// Uses a local HTTP server, --mute-audio, and a temporary --user-data-dir; never touches the running app or Apple Music.
// Usage: node_modules/electron/dist/electron test/key-electron.js --ozone-platform=headless --mute-audio --user-data-dir=/tmp/... --no-sandbox
const { app, BrowserWindow } = require('electron');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');
const { execFileSync } = require('child_process');

app.commandLine.appendSwitch('mute-audio');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-background-timer-throttling');

const ROOT = path.join(__dirname, '..');
const MAIN_SRC = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
const DIAG_SRC = fs.readFileSync(path.join(ROOT, 'src', 'guard', 'diag.js'), 'utf8');
const GUARD_SRC = fs.readFileSync(path.join(ROOT, 'src', 'guard', 'player-guard.js'), 'utf8');

function pickFn(src, name) {
  const i = src.indexOf(`function ${name}(`);
  if (i < 0) throw new Error('missing ' + name);
  const end = src.indexOf('\n}', i);
  if (end < 0) throw new Error('unbalanced ' + name);
  return src.slice(i, end + 2);
}

const { sanitizeDiag, attachMediaDiag, attachKeyHttpDiag } = new Function(
  `${pickFn(MAIN_SRC, 'sanitizeDiag')}\n${pickFn(MAIN_SRC, 'attachMediaDiag')}\n${pickFn(MAIN_SRC, 'attachKeyHttpDiag')}\nreturn { sanitizeDiag, attachMediaDiag, attachKeyHttpDiag };`
)();

const KEY_HEX = '00112233445566778899aabbccddeeff';
const KID_HEX = '11223344556677889900aabbccddeeff';
const KEY_B64U = Buffer.from(KEY_HEX, 'hex').toString('base64url');
const KID_B64U = Buffer.from(KID_HEX, 'hex').toString('base64url');
const KID_SHA8 = crypto.createHash('sha256').update(Buffer.from(KID_HEX, 'hex')).digest('hex').slice(0, 8);
const CLEARKEY_LICENSE_JSON = JSON.stringify({
  keys: [{ kty: 'oct', k: KEY_B64U, kid: KID_B64U }],
  type: 'temporary',
});

// Fallback ClearKey CENC-AES-CTR fMP4 fixture (2.5s mono AAC, 440Hz sine) populated below when ffmpeg is absent.
const EMBEDDED_MP4_B64 = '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';

function loadClearKeyMp4() {
  const argPath = process.argv.find((a) => a.startsWith('--media='));
  if (argPath) return fs.readFileSync(argPath.slice('--media='.length));
  return Buffer.from(EMBEDDED_MP4_B64, 'base64');
}

const LOG_NORMAL = path.join(os.tmpdir(), `dogakey-key-normal-${process.pid}.log`);
const LOG_STALL = path.join(os.tmpdir(), `dogakey-key-stall-${process.pid}.log`);
for (const p of [LOG_NORMAL, LOG_STALL]) { try { fs.unlinkSync(p); } catch (e) {} }

function makeLogger(file) {
  return (line) => {
    const d = new Date(), z = (n) => String(n).padStart(2, '0');
    const day = `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`;
    const ts = `${day} ${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}`;
    fs.appendFileSync(file, `${ts} ${line}\n`);
  };
}

const HTML = `<!doctype html><html><body>
<audio id="apple-music-player" muted playsinline></audio>
<script>
const CONFIG = [{
  initDataTypes: ['cenc'],
  audioCapabilities: [{ contentType: 'audio/mp4; codecs="mp4a.40.2"' }],
}];

async function appendMseMedia(a, waitKeyBeforeMedia) {
  const ms = new MediaSource();
  a.src = URL.createObjectURL(ms);
  await new Promise((r) => ms.addEventListener('sourceopen', r, { once: true }));
  const sb = ms.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const data = new Uint8Array(await (await fetch('/media.mp4')).arrayBuffer());
  const appendChunk = (chunk) => new Promise((res, rej) => {
    sb.addEventListener('updateend', () => res(), { once: true });
    sb.addEventListener('error', (e) => rej(e), { once: true });
    sb.appendBuffer(chunk);
  });
  if (waitKeyBeforeMedia) {
    // Find first moof box so init segment (ftyp+moov) is appended before media segments
    let moofOff = -1;
    for (let i = 0; i + 8 <= data.length; i++) {
      if (data[i + 4] === 0x6d && data[i + 5] === 0x6f && data[i + 6] === 0x6f && data[i + 7] === 0x66) { moofOff = i; break; }
    }
    await appendChunk(data.subarray(0, moofOff));
    await waitKeyBeforeMedia;
    await appendChunk(data.subarray(moofOff));
  } else {
    await appendChunk(data);
  }
  ms.endOfStream();
}

window.__runClearKeyParity = async () => {
  const a = document.getElementById('apple-music-player');
  const access = await navigator.requestMediaKeySystemAccess('org.w3.clearkey', CONFIG);
  const mk = await access.createMediaKeys();
  await a.setMediaKeys(mk);

  let session = null;
  let keyUsable = false;
  let msgType = null;
  let encryptedCount = 0;

  const usableReady = new Promise((resolve, reject) => {
    a.addEventListener('encrypted', async (e) => {
      try {
        encryptedCount++;
        if (session) return;
        session = mk.createSession('temporary');
        session.addEventListener('message', async (me) => {
          try {
            msgType = me.messageType;
            const resp = await fetch('/widevine/license?token=SECRET_LIC_TOK_1&auth=SECRET_AUTH_2', {
              method: 'POST',
              headers: { 'Authorization': 'Bearer SECRET_BEARER_HDR', 'X-Cookie-Test': 'SECRET_COOKIE_HDR' },
              body: me.message,
            });
            const lic = await resp.arrayBuffer();
            await session.update(lic);
          } catch (err) { reject(err); }
        });
        session.addEventListener('keystatuseschange', () => {
          for (const [, st] of session.keyStatuses.entries()) {
            if (st === 'usable') { keyUsable = true; resolve(); }
          }
        });
        await session.generateRequest(e.initDataType, e.initData);
      } catch (err) { reject(err); }
    });
  });

  await appendMseMedia(a, usableReady);
  await a.play();
  await new Promise((resolve) => {
    const check = () => {
      if (a.currentTime >= 0.35) { a.removeEventListener('timeupdate', check); resolve(); }
    };
    a.addEventListener('timeupdate', check);
    setTimeout(resolve, 2500);
  });
  const playedT = Number(a.currentTime.toFixed(3));
  const playedRS = a.readyState;
  a.pause();

  // Exercise error parity
  let badKsErr = null;
  try { await navigator.requestMediaKeySystemAccess('com.nonexistent.drm.test', CONFIG); } catch (e) { badKsErr = e && e.name; }

  const errSess = mk.createSession('temporary');
  let badGenErr = null;
  try { await errSess.generateRequest('unsupported-type', new Uint8Array([1, 2, 3])); } catch (e) { badGenErr = e && e.name; }

  let badUpdErr = null;
  try { await session.update(new Uint8Array([0xff, 0x00, 0x01])); } catch (e) { badUpdErr = e && e.name; }

  await session.close();

  return {
    hasDiag: !!window.__dogakeyDiag,
    encryptedCount,
    msgType,
    keyUsable,
    playedT,
    playedRS,
    badKsErr,
    badGenErr,
    badUpdErr,
  };
};

window.__runDelayedKey = async () => {
  const a = document.getElementById('apple-music-player');
  // First trigger a 500 on webPlayback path to test Criterion 3
  await fetch('/WebObjects/MZPlay.woa/wa/webPlayback?status=500&music-user-token=SECRET_500_TOK', { method: 'POST' });

  const access = await navigator.requestMediaKeySystemAccess('org.w3.clearkey', CONFIG);
  const mk = await access.createMediaKeys();
  await a.setMediaKeys(mk);

  let session = null;
  let wfkFired = false;
  a.addEventListener('waitingforkey', () => { wfkFired = true; });
  a.addEventListener('encrypted', async (e) => {
    if (session) return;
    session = mk.createSession('temporary');
    session.addEventListener('message', async (me) => {
      const resp = await fetch('/widevine/license?delay=1000&token=SECRET_DELAY_TOK', {
        method: 'POST',
        body: me.message,
      });
      const lic = await resp.arrayBuffer();
      await session.update(lic);
    });
    await session.generateRequest(e.initDataType, e.initData);
  });

  await appendMseMedia(a);
  const playP = a.play().catch(() => {});
  await new Promise((resolve) => {
    const check = () => {
      if (a.currentTime >= 0.3) { a.removeEventListener('timeupdate', check); resolve(); }
    };
    a.addEventListener('timeupdate', check);
    setTimeout(resolve, 4500);
  });
  await playP;
  const finalT = Number(a.currentTime.toFixed(3));
  a.pause();
  return { wfkFired, finalT, rs: a.readyState };
};

window.__runMissingKey = async () => {
  const a = document.getElementById('apple-music-player');
  const access = await navigator.requestMediaKeySystemAccess('org.w3.clearkey', CONFIG);
  const mk = await access.createMediaKeys();
  await a.setMediaKeys(mk);

  let session = null;
  let wfkFired = false;
  let licStatus = 0;
  a.addEventListener('waitingforkey', () => { wfkFired = true; });
  a.addEventListener('encrypted', async (e) => {
    if (session) return;
    session = mk.createSession('temporary');
    session.addEventListener('message', async (me) => {
      const resp = await fetch('/widevine/license?status=500&token=SECRET_NOKEY_TOK', {
        method: 'POST',
        body: me.message,
      });
      licStatus = resp.status;
      // Intentionally do not call session.update on 500
    });
    await session.generateRequest(e.initDataType, e.initData);
  });

  await appendMseMedia(a);
  a.play().catch(() => {});
  // Wait > 5s so waitingforkey resolution timeout fires ("안 풀림")
  await new Promise((r) => setTimeout(r, 5700));
  return { wfkFired, licStatus, finalT: Number(a.currentTime.toFixed(3)), rs: a.readyState };
};
</script></body></html>`;

async function createInstrumentedWindow(partition, logFn) {
  const w = new BrowserWindow({
    show: false, width: 640, height: 480,
    webPreferences: { partition, backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  const wc = w.webContents;
  const noQuery = (s) => String(s).replace(/[?#][^\s"')]*/g, (x) => x[0] + '..');
  const pageLog = (line) => logFn(line);
  const flushKeyHttp = attachKeyHttpDiag(wc.session.webRequest, noQuery, pageLog, (line) => logFn('[guard] ' + line));
  let flushMediaDiag = null;
  wc.on('console-message', (_e, _lvl, msg) => {
    if (typeof msg !== 'string') return;
    if (msg.startsWith('[dogakey]')) {
      const safe = msg.startsWith('[dogakey] diag-') ? sanitizeDiag(msg) : msg;
      logFn('[guard] ' + safe);
      if (msg.startsWith('[dogakey] diag-dump') && flushMediaDiag) flushMediaDiag();
      if (msg.startsWith('[dogakey] diag-key reason=') && flushKeyHttp) flushKeyHttp();
    }
  });
  await w.loadURL('about:blank');
  wc.debugger.attach('1.3');
  flushMediaDiag = attachMediaDiag(wc, DIAG_SRC, (line) => logFn('[guard] ' + line));
  await flushMediaDiag.ready;
  return { w, wc, flushKeyHttp };
}

async function run() {
  const mp4Buf = loadClearKeyMp4();
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/page') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(HTML);
      return;
    }
    if (u.pathname === '/media.mp4') {
      res.writeHead(200, { 'Content-Type': 'audio/mp4', 'Content-Length': mp4Buf.length });
      res.end(mp4Buf);
      return;
    }
    if (u.pathname === '/widevine/license' || u.pathname === '/WebObjects/MZPlay.woa/wa/webPlayback') {
      const delay = Number(u.searchParams.get('delay') || 0);
      const status = Number(u.searchParams.get('status') || 200);
      const send = () => {
        if (status >= 400) {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'simulated_' + status }));
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(CLEARKEY_LICENSE_JSON);
        }
      };
      if (delay > 0) setTimeout(send, delay);
      else send();
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // --- Criterion 1A: Baseline ClearKey playback WITHOUT diag.js ---
    const w1 = new BrowserWindow({
      show: false, width: 640, height: 480,
      webPreferences: { partition: 'inmemory-ck-base', backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    await w1.loadURL(`${baseUrl}/page`);
    const baseRes = await w1.webContents.executeJavaScript('window.__runClearKeyParity()');
    w1.destroy();
    console.log('BASELINE_CLEARKEY:', JSON.stringify(baseRes));
    assert.strictEqual(baseRes.hasDiag, false);
    assert.strictEqual(baseRes.keyUsable, true, 'baseline ClearKey reached usable');
    assert.ok(baseRes.playedT >= 0.3, 'baseline ClearKey played: ' + baseRes.playedT);

    // --- Criterion 1B & 4: Wrapped ClearKey playback WITH diag.js + player-guard.js ---
    const logNormal = makeLogger(LOG_NORMAL);
    const { w: w2, wc: wc2 } = await createInstrumentedWindow('inmemory-ck-wrapped', logNormal);
    await w2.loadURL(`${baseUrl}/page`);
    await wc2.executeJavaScript(GUARD_SRC);
    const wrapRes = await wc2.executeJavaScript('window.__runClearKeyParity()');
    const diagSnap = await wc2.executeJavaScript('({ keyLog: window.__dogakeyDiag.keyLog, counts: window.__dogakeyDiag.counts })');
    await new Promise((r) => setTimeout(r, 200));
    const beforeSummary = fs.existsSync(LOG_NORMAL) ? fs.readFileSync(LOG_NORMAL, 'utf8') : '';
    const normalDiagKeyLines = beforeSummary.split('\n').filter((l) => l.includes('[dogakey] diag-key'));
    await wc2.executeJavaScript('window.__dogakeyDiag.emitSummary()');
    await new Promise((r) => setTimeout(r, 200));
    const afterSummary = fs.existsSync(LOG_NORMAL) ? fs.readFileSync(LOG_NORMAL, 'utf8') : '';
    w2.destroy();

    console.log('WRAPPED_CLEARKEY:', JSON.stringify(wrapRes));
    console.log('WRAPPED_KEYLOG_OPS:', diagSnap.keyLog.map((r) => r.op + (r.ok === 0 ? ':' + r.err : '')).join(', '));
    assert.strictEqual(wrapRes.hasDiag, true);
    assert.strictEqual(wrapRes.keyUsable, baseRes.keyUsable, 'C1: keyUsable parity');
    assert.strictEqual(wrapRes.msgType, baseRes.msgType, 'C1: msgType parity');
    assert.ok(wrapRes.playedT >= 0.3, 'C1: wrapped ClearKey played: ' + wrapRes.playedT);
    assert.strictEqual(wrapRes.badKsErr, baseRes.badKsErr, 'C1: badKsErr parity');
    assert.strictEqual(wrapRes.badGenErr, baseRes.badGenErr, 'C1: badGenErr parity');
    assert.strictEqual(wrapRes.badUpdErr, baseRes.badUpdErr, 'C1: badUpdErr parity');

    const ops = new Set(diagSnap.keyLog.map((r) => r.op));
    for (const needed of ['encrypted', 'reqMKSA', 'setMediaKeys', 'createSession', 'generateRequest', 'message', 'update', 'keystatuseschange', 'close']) {
      assert.ok(ops.has(needed), 'C1: keyLog recorded ' + needed);
    }
    const kscRec = diagSnap.keyLog.find((r) => r.op === 'keystatuseschange' && r.keys && r.keys.includes('usable'));
    assert.ok(kscRec && kscRec.keys.includes(KID_SHA8 + ':usable'), 'C1: keystatuseschange has SHA-256 prefix + usable: ' + JSON.stringify(kscRec));
    assert.ok(diagSnap.counts.keyStatusChange >= 1, 'C1/C4: keyStatusChange counted');

    // Criterion 4: 0 diag-key lines during normal playback, summary includes ksc=
    assert.strictEqual(normalDiagKeyLines.length, 0, 'C4: 0 diag-key lines during normal ClearKey playback, got: ' + normalDiagKeyLines.join('\n'));
    const summaryLine = afterSummary.split('\n').find((l) => l.includes('[dogakey] diag-summary'));
    assert.ok(summaryLine && /ksc=[1-9]\d*/.test(summaryLine), 'C4: 15m summary has ksc>=1: ' + summaryLine);
    console.log('NORMAL_SUMMARY_LINE:', summaryLine);

    // --- Criterion 2A & 3: Delayed key -> waitingforkey -> "풀림 N ms" + diag-key + delayed/500 HTTP ---
    const logStall = makeLogger(LOG_STALL);
    const { w: w3, wc: wc3 } = await createInstrumentedWindow('inmemory-ck-delay', logStall);
    await w3.loadURL(`${baseUrl}/page`);
    await wc3.executeJavaScript(GUARD_SRC);
    const delayRes = await wc3.executeJavaScript('window.__runDelayedKey()');
    // Also trigger clock-frozen dump after delayed key completes so completed delayed HTTP (status=200, >=900ms) is flushed
    await wc3.executeJavaScript("window.__dogakeyDiag.dump('clock-frozen')");
    await new Promise((r) => setTimeout(r, 300));
    w3.destroy();
    console.log('DELAYED_KEY_RES:', JSON.stringify(delayRes));
    assert.strictEqual(delayRes.wfkFired, true, 'C2A: waitingforkey fired on delayed key');
    assert.ok(delayRes.finalT >= 0.3, 'C2A: playback resumed after delayed key');

    // --- Criterion 2B & 3: Missing key (500) -> waitingforkey -> "안 풀림" + diag-key + 500 HTTP ---
    const { w: w4, wc: wc4 } = await createInstrumentedWindow('inmemory-ck-missing', logStall);
    await w4.loadURL(`${baseUrl}/page`);
    await wc4.executeJavaScript(GUARD_SRC);
    const missRes = await wc4.executeJavaScript('window.__runMissingKey()');
    await new Promise((r) => setTimeout(r, 300));
    w4.destroy();
    console.log('MISSING_KEY_RES:', JSON.stringify(missRes));
    assert.strictEqual(missRes.wfkFired, true, 'C2B: waitingforkey fired on missing key');
    assert.strictEqual(missRes.licStatus, 500, 'C2B/C3: license server returned 500');

    const stallLog = fs.readFileSync(LOG_STALL, 'utf8');
    const stallLines = stallLog.trim().split('\n');
    const resolvedLine = stallLines.find((l) => /\[dogakey\] diag-key waitingforkey 풀림 \d+ ms/.test(l));
    const unresolvedLine = stallLines.find((l) => l.includes('[dogakey] diag-key waitingforkey 안 풀림'));
    const emeLines = stallLines.filter((l) => l.includes('[dogakey] diag-key eme '));
    const httpLines = stallLines.filter((l) => l.includes('[dogakey] diag-key http '));
    const net500Lines = stallLines.filter((l) => l.includes('[net] 500 POST'));

    assert.ok(resolvedLine, 'C2A: "풀림 N ms" written to log file');
    assert.ok(unresolvedLine, 'C2B: "안 풀림" written to log file');
    assert.ok(emeLines.length >= 2, 'C2: diag-key eme lines written');
    assert.ok(httpLines.length >= 2, 'C3: diag-key http lines written');
    assert.ok(httpLines.some((l) => l.includes('status=500') && l.includes('/WebObjects/MZPlay.woa/wa/webPlayback')), 'C3: webPlayback 500 recorded in diag-key http');
    assert.ok(httpLines.some((l) => l.includes('status=500') && l.includes('/widevine/license')), 'C3: license 500 recorded in diag-key http');
    assert.ok(httpLines.some((l) => /status=200 (\d+)ms/.test(l) && Number(l.match(/status=200 (\d+)ms/)[1]) >= 900 && l.includes('/widevine/license')), 'C3: delayed license 200 (>=900ms) recorded in diag-key http');
    assert.ok(net500Lines.length >= 1, 'C3: existing [net] 500 pageLog preserved');

    console.log('--- SAMPLE DIAG-KEY LINES ---');
    for (const l of stallLines.filter((x) => x.includes('[dogakey] diag-key') || x.includes('[net]')).slice(0, 14)) {
      console.log(' ', l);
    }

    // --- Criterion 5: 0 secrets in both log files ---
    const allLogs = afterSummary + '\n' + stallLog;
    const forbidden = [
      'SECRET_LIC_TOK_1', 'SECRET_AUTH_2', 'SECRET_MUT_3', 'SECRET_DELAY_TOK', 'SECRET_500_TOK', 'SECRET_NOKEY_TOK',
      'SECRET_BEARER_HDR', 'SECRET_COOKIE_HDR',
      KEY_HEX, KEY_B64U, KID_HEX, KID_B64U,
      '"kty":"oct"',
    ];
    for (const secret of forbidden) {
      assert.ok(!allLogs.includes(secret), 'C5: secret leaked into log: ' + secret);
    }
    console.log('C5_SECRET_CHECK: 0 secrets leaked across', allLogs.split('\n').length, 'log lines');
    console.log('ALL CLEARKEY ELECTRON TESTS PASS');
  } finally {
    srv.close();
    for (const p of [LOG_NORMAL, LOG_STALL]) { try { fs.unlinkSync(p); } catch (e) {} }
  }
}

app.on('window-all-closed', (e) => e.preventDefault());
app.whenReady().then(() => run().then(() => app.exit(0)).catch((e) => {
  console.error('CLEARKEY TEST FAILED:', e);
  app.exit(1);
}));
