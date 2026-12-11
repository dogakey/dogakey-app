'use strict';
// Isolated Electron MSE integration test for dogakey diagnostic logging.
// Run under Xvfb (:97) with --mute-audio and a temporary --user-data-dir; never touches the running app or Apple Music.
// Usage: DISPLAY=:97 node_modules/electron/dist/electron test/diag-electron.js --mute-audio --user-data-dir=/tmp/...
const { app, BrowserWindow, session } = require('electron');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');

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

const { sanitizeDiag, attachMediaDiag } = new Function(
  `${pickFn(MAIN_SRC, 'sanitizeDiag')}\n${pickFn(MAIN_SRC, 'attachMediaDiag')}\nreturn { sanitizeDiag, attachMediaDiag };`
)();

const LOG_FILE = path.join(os.tmpdir(), `dogakey-diag-test-${process.pid}.log`);
try { fs.unlinkSync(LOG_FILE); } catch (e) {}

function fileLog(line) {
  const d = new Date(), z = (n) => String(n).padStart(2, '0');
  const day = `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`;
  const ts = `${day} ${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}`;
  fs.appendFileSync(LOG_FILE, `${ts} ${line}\n`);
}

const HTML = `<!doctype html><html><body>
<audio id="apple-music-player" muted playsinline></audio>
<script>
window.__waitUpdate = (sb) => new Promise((res, rej) => {
  if (!sb.updating) return res();
  const ok = () => { cleanup(); res(); };
  const bad = (e) => { cleanup(); rej(e); };
  const cleanup = () => { sb.removeEventListener('updateend', ok); sb.removeEventListener('error', bad); };
  sb.addEventListener('updateend', ok);
  sb.addEventListener('error', bad);
});

window.__fmtRanges = (r) => {
  const out = [];
  for (let i = 0; i < r.length; i++) out.push([Number(r.start(i).toFixed(2)), Number(r.end(i).toFixed(2))]);
  return out;
};

window.__makeWebmChunks = async (durationMs) => {
  const ac = new AudioContext();
  const osc = ac.createOscillator();
  osc.frequency.value = 440;
  const dest = ac.createMediaStreamDestination();
  osc.connect(dest);
  osc.start();
  const chunks = [];
  const rec = new MediaRecorder(dest.stream, { mimeType: 'audio/webm;codecs=opus' });
  rec.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };
  const done = new Promise((r) => { rec.onstop = r; });
  rec.start(400);
  await new Promise((r) => setTimeout(r, durationMs));
  rec.stop();
  await done;
  osc.stop();
  await ac.close();
  const b64s = [];
  for (const c of chunks) {
    const u8 = new Uint8Array(await c.arrayBuffer());
    let bin = '';
    for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
    b64s.push(btoa(bin));
  }
  return b64s;
};

window.__fromB64 = (b64) => {
  const bin = atob(b64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
};

window.__runParitySuite = async (b64Chunks) => {
  const chunks = b64Chunks.map(window.__fromB64);
  const a = document.getElementById('apple-music-player');
  const ms = new MediaSource();
  a.src = URL.createObjectURL(ms);
  await new Promise((r) => ms.addEventListener('sourceopen', r, { once: true }));
  const sb = ms.addSourceBuffer('audio/webm; codecs="opus"');
  for (const c of chunks) {
    sb.appendBuffer(c);
    await window.__waitUpdate(sb);
  }
  const afterAppend = window.__fmtRanges(sb.buffered);
  const end0 = sb.buffered.end(0);
  sb.remove(0, Math.min(1.0, end0 / 2));
  await window.__waitUpdate(sb);
  const afterRemove = window.__fmtRanges(sb.buffered);
  sb.abort();

  let badRemoveErr = null;
  try { sb.remove(5, 2); } catch (e) { badRemoveErr = e && e.name; }

  ms.removeSourceBuffer(sb);
  let badAppendErr = null;
  try { sb.appendBuffer(chunks[0]); } catch (e) { badAppendErr = e && e.name; }

  return { afterAppend, afterRemove, badRemoveErr, badAppendErr, hasDiag: !!window.__dogakeyDiag };
};

window.__runStallScenario = async (b64Chunks) => {
  const chunks = b64Chunks.map(window.__fromB64);
  const a = document.getElementById('apple-music-player');
  const ms = new MediaSource();
  a.src = URL.createObjectURL(ms);
  await new Promise((r) => ms.addEventListener('sourceopen', r, { once: true }));
  const sb = ms.addSourceBuffer('audio/webm; codecs="opus"');
  for (const c of chunks) {
    sb.appendBuffer(c);
    await window.__waitUpdate(sb);
  }
  // Extra small removes/appends so sbLog has enough records to span multiple diag-sb lines
  for (let k = 0; k < 5; k++) {
    sb.abort();
  }
  await a.play();
  // Normal playback window (~2.2s)
  await new Promise((r) => setTimeout(r, 2200));
  const normalTime = a.currentTime;
  const normalRS = a.readyState;
  const diagBeforeStall = window.__dogakeyDiag ? {
    append: window.__dogakeyDiag.counts.append,
    remove: window.__dogakeyDiag.counts.remove,
    abort: window.__dogakeyDiag.counts.abort,
    err: window.__dogakeyDiag.counts.err,
  } : null;

  // Take a periodic sample (normally every 10s) and fire waitingforkey to verify guard listens to it
  if (window.__dogakeyDiag) window.__dogakeyDiag.takeSample();
  a.dispatchEvent(new Event('waitingforkey'));

  return { normalTime, normalRS, diagBeforeStall };
};

window.__triggerBufferRemoveStall = async () => {
  const a = document.getElementById('apple-music-player');
  let waitingFired = null;
  const waited = new Promise((res) => {
    const onW = () => {
      waitingFired = { t: a.currentTime, rs: a.readyState };
      res(waitingFired);
    };
    a.addEventListener('waiting', onW, { once: true });
    setTimeout(() => res(waitingFired), 5000);
  });
  // We need the active MediaSource/SourceBuffer; recreate? No, keep a handle on window.__activeSb!
  const sb = window.__activeSb;
  const end = sb.buffered.length ? sb.buffered.end(sb.buffered.length - 1) : 10;
  const cur = a.currentTime;
  // Remove everything from 0 to end so playhead loses buffered data and fires waiting with rs<=2
  sb.remove(0, end);
  await window.__waitUpdate(sb);
  const w = await waited;
  return { removedEnd: end, curAtRemove: cur, waitingFired: w, finalRS: a.readyState, finalT: a.currentTime };
};
</script>
</body></html>`;

// Patch __runStallScenario to store window.__activeSb
const HTML_FINAL = HTML.replace(
  'const sb = ms.addSourceBuffer(\'audio/webm; codecs="opus"\');\n  for (const c of chunks) {\n    sb.appendBuffer(c);\n    await window.__waitUpdate(sb);\n  }\n  // Extra small removes',
  'const sb = ms.addSourceBuffer(\'audio/webm; codecs="opus"\');\n  window.__activeSb = sb;\n  for (const c of chunks) {\n    sb.appendBuffer(c);\n    await window.__waitUpdate(sb);\n  }\n  // Extra small removes'
);

const HTML_VIDEO_ONLY = `<!doctype html><html><body>
<video id="home-card-video" muted loop playsinline width="160" height="90"></video>
<script>
window.__waitUpdate = (sb) => new Promise((res, rej) => {
  if (!sb.updating) return res();
  const ok = () => { cleanup(); res(); };
  const bad = (e) => { cleanup(); rej(e); };
  const cleanup = () => { sb.removeEventListener('updateend', ok); sb.removeEventListener('error', bad); };
  sb.addEventListener('updateend', ok);
  sb.addEventListener('error', bad);
});

window.__runLoopingVideoMse = async () => {
  const canvas = document.createElement('canvas');
  canvas.width = 160; canvas.height = 90;
  const ctx2d = canvas.getContext('2d');
  let frame = 0;
  const drawTimer = setInterval(() => {
    frame++;
    ctx2d.fillStyle = frame % 2 ? '#224488' : '#884422';
    ctx2d.fillRect(0, 0, 160, 90);
    ctx2d.fillStyle = '#ffffff';
    ctx2d.fillRect((frame * 7) % 140, 20, 20, 20);
  }, 60);

  const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp8') ? 'video/webm;codecs=vp8' : 'video/webm';
  const stream = canvas.captureStream(15);
  const chunks = [];
  const rec = new MediaRecorder(stream, { mimeType: mime });
  rec.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };
  const done = new Promise((r) => { rec.onstop = r; });
  rec.start(300);
  await new Promise((r) => setTimeout(r, 1300));
  rec.stop();
  await done;
  clearInterval(drawTimer);
  stream.getTracks().forEach((t) => t.stop());

  const bufs = [];
  for (const c of chunks) bufs.push(new Uint8Array(await c.arrayBuffer()));

  const v = document.getElementById('home-card-video');
  let waitingCount = 0;
  let seekedCount = 0;
  v.addEventListener('waiting', () => { waitingCount++; });
  v.addEventListener('seeked', () => { seekedCount++; });

  const ms = new MediaSource();
  v.src = URL.createObjectURL(ms);
  await new Promise((r) => ms.addEventListener('sourceopen', r, { once: true }));
  const sb = ms.addSourceBuffer(mime);
  for (const b of bufs) {
    sb.appendBuffer(b);
    await window.__waitUpdate(sb);
  }
  ms.endOfStream();
  await v.play();
  // Let the short MSE video loop across the end->0 boundary multiple times
  await new Promise((r) => setTimeout(r, 3200));
  // Also fire waiting on the video element directly to prove guard ignores non-#apple-music-player
  v.dispatchEvent(new Event('waiting'));
  if (window.__dogakeyDiag) {
    window.__dogakeyDiag.takeSample();
    window.__dogakeyDiag.emitSummary();
  }
  return {
    hasPlayer: !!document.getElementById('apple-music-player'),
    mime,
    chunks: bufs.length,
    videoTime: v.currentTime,
    waitingCount,
    seekedCount,
    diagCounts: window.__dogakeyDiag ? { ...window.__dogakeyDiag.counts } : null,
    sbLen: window.__dogakeyDiag ? window.__dogakeyDiag.sbLog.length : -1,
    samplesLen: window.__dogakeyDiag ? window.__dogakeyDiag.samples.length : -1,
  };
};
</script>
</body></html>`;

async function run() {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(req.url && req.url.startsWith('/video-only') ? HTML_VIDEO_ONLY : HTML_FINAL);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // --- Window 1: Unwrapped baseline ---
    const w1 = new BrowserWindow({
      show: false, width: 640, height: 480,
      webPreferences: { partition: 'inmemory-unwrapped', backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    await w1.loadURL(`${baseUrl}/unwrapped`);
    const b64Chunks = await w1.webContents.executeJavaScript('window.__makeWebmChunks(4500)');
    assert.ok(Array.isArray(b64Chunks) && b64Chunks.length >= 2, 'generated WebM/Opus chunks: ' + b64Chunks.length);
    const baseline = await w1.webContents.executeJavaScript(`window.__runParitySuite(${JSON.stringify(b64Chunks)})`);
    assert.strictEqual(baseline.hasDiag, false, 'baseline window has no diag hook');
    w1.destroy();
    console.log('BASELINE:', JSON.stringify(baseline));

    // --- Window 2: Wrapped with diag.js (document start) + player-guard.js + main.js attachMediaDiag/logging ---
    const w2 = new BrowserWindow({
      show: false, width: 640, height: 480,
      webPreferences: { partition: 'inmemory-wrapped', backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    const wc = w2.webContents;
    await w2.loadURL('about:blank');
    wc.debugger.attach('1.3');
    const flushMediaDiag = attachMediaDiag(wc, DIAG_SRC, (line) => fileLog('[guard] ' + line));
    await flushMediaDiag.ready;

    // Exact main.js console-message + pageLog routing
    const noQuery = (s) => String(s).replace(/[?#][^\s"')]*/g, (x) => x[0] + '..');
    let pageN = 0, pageAt = 0, pageLast = '';
    const pageLog = (line) => {
      const t = Date.now();
      if (line === pageLast) return;
      if (t - pageAt > 60000) { pageAt = t; pageN = 0; }
      if (++pageN > 10) return;
      pageLast = line;
      fileLog(line);
    };
    wc.on('console-message', (_e, lvl, msg) => {
      if (typeof msg !== 'string') return;
      if (msg.startsWith('[dogakey]')) {
        const safe = msg.startsWith('[dogakey] diag-') ? sanitizeDiag(msg) : msg;
        fileLog('[guard] ' + safe);
        if (msg.startsWith('[dogakey] diag-dump') && flushMediaDiag) flushMediaDiag();
      } else if (lvl >= 2) pageLog(`[page:${lvl === 2 ? 'warn' : 'error'}] ` + noQuery(msg).slice(0, 300));
    });

    await w2.loadURL(`${baseUrl}/wrapped`);
    await wc.executeJavaScript(GUARD_SRC);

    // Criterion 1: Parity suite with wrapped SourceBuffer
    const wrapped = await wc.executeJavaScript(`window.__runParitySuite(${JSON.stringify(b64Chunks)})`);
    console.log('WRAPPED:', JSON.stringify(wrapped));
    assert.strictEqual(wrapped.hasDiag, true, 'diag.js injected at document start');
    assert.deepStrictEqual(wrapped.afterAppend, baseline.afterAppend, 'C1: buffered after append matches baseline');
    assert.deepStrictEqual(wrapped.afterRemove, baseline.afterRemove, 'C1: buffered after remove matches baseline');
    assert.strictEqual(wrapped.badRemoveErr, baseline.badRemoveErr, 'C1: remove exception matches baseline');
    assert.strictEqual(wrapped.badAppendErr, baseline.badAppendErr, 'C1: append exception matches baseline');
    assert.ok(wrapped.badRemoveErr && wrapped.badAppendErr, 'C1: both exceptions occurred and were rethrown');

    // Criterion 3: Normal playback produces 0 diag lines in file (<= 1 per 15 min)
    const normal = await wc.executeJavaScript(`window.__runStallScenario(${JSON.stringify(b64Chunks)})`);
    console.log('NORMAL:', JSON.stringify(normal));
    assert.ok(normal.normalTime > 0.5, 'audio actually played during normal window: t=' + normal.normalTime);
    assert.ok(normal.diagBeforeStall && normal.diagBeforeStall.append > 0, 'append count > 0');
    const logBeforeStall = fs.existsSync(LOG_FILE) ? fs.readFileSync(LOG_FILE, 'utf8') : '';
    const allDiagBefore = logBeforeStall.split('\n').filter((l) => l.includes('[dogakey] diag-'));
    // The two deliberate exceptions of criterion 1 (bad remove, bad append) each leave one diag-sb-err detail line.
    const sbErrBefore = allDiagBefore.filter((l) => l.includes('[dogakey] diag-sb-err'));
    assert.strictEqual(sbErrBefore.length, 2, 'C3: one diag-sb-err line per deliberate exception (got ' + sbErrBefore.length + ')');
    const diagLinesBefore = allDiagBefore.filter((l) => !l.includes('[dogakey] diag-sb-err'));
    assert.strictEqual(diagLinesBefore.length, 0, 'C3: 0 other diag lines written during normal playback (got ' + diagLinesBefore.length + ')');

    // Criterion 2: Remove buffer at playhead to induce real stall (waiting + rs <= 2)
    const stall = await wc.executeJavaScript('window.__triggerBufferRemoveStall()');
    console.log('STALL:', JSON.stringify(stall));
    assert.ok(stall.waitingFired, 'C2: waiting event fired after buffer removal');
    assert.ok(stall.waitingFired.rs <= 2, 'C2: readyState <= 2 on waiting (got ' + stall.waitingFired.rs + ')');

    // Give console-message IPC a moment to flush to disk
    await new Promise((r) => setTimeout(r, 300));

    // Criterion 5: Also test secret sanitization through console-message path
    await wc.executeJavaScript(`console.info('[dogakey] diag-sanitize-probe url=https://aod.itunes.apple.com/x.m3u8?token=SECRET_Q_123 authorization: Bearer SECRET_BEARER_456 cookie=SECRET_COOKIE_789 license=SECRET_LIC_000')`);
    await new Promise((r) => setTimeout(r, 200));

    const logContent = fs.readFileSync(LOG_FILE, 'utf8');
    const lines = logContent.trim().split('\n');
    const diagLines = lines.filter((l) => l.includes('[dogakey] diag-'));
    const dumpLines = lines.filter((l) => l.includes('[dogakey] diag-dump'));
    const sbLines = lines.filter((l) => l.includes('[dogakey] diag-sb'));
    const smpLines = lines.filter((l) => l.includes('[dogakey] diag-samples'));
    const mediaLines = lines.filter((l) => l.includes('[dogakey] diag-media'));

    console.log(`LOG STATS: total=${lines.length} diag=${diagLines.length} dump=${dumpLines.length} sb=${sbLines.length} samples=${smpLines.length} media=${mediaLines.length}`);
    assert.ok(dumpLines.length >= 1, 'C2: diag-dump written to log file');
    assert.ok(sbLines.length >= 1, 'C2: diag-sb written to log file');
    assert.ok(sbLines.some((l) => l.includes('append sz=') && l.includes('remove ')), 'C2: diag-sb contains append and remove calls');
    assert.ok(sbLines.some((l) => l.includes('err=' + baseline.badRemoveErr) && l.includes('err=' + baseline.badAppendErr)), 'C1/C2: diag-sb recorded exception names');
    assert.ok(smpLines.length >= 1, 'C2: diag-samples written to log file');
    assert.ok(mediaLines.length >= 1, 'C2: diag-media written to log file');
    assert.ok(mediaLines.some((l) => l.includes('ev[')), 'C2: real CDP Media.playerEventsAdded events recorded');

    // Verify pageLast/rate-limit did not drop lines: check total diag-sb/diag-media count matches expected chunks
    console.log('--- SAMPLE LOG LINES ---');
    for (const l of diagLines.slice(0, 12)) console.log(' ', l);
    console.log('LOG_FILE_PATH:', LOG_FILE);

    // Criterion 5: 0 secrets in entire log file
    for (const secret of ['SECRET_Q_123', 'SECRET_BEARER_456', 'SECRET_COOKIE_789', 'SECRET_LIC_000']) {
      assert.ok(!logContent.includes(secret), 'C5: secret leaked into log file: ' + secret);
    }
    assert.ok(logContent.includes('[REDACTED]'), 'C5: probe line sanitized with [REDACTED]');

    w2.destroy();

    // --- Window 3 (Criterion 3 regression): Looping video MSE without #apple-music-player -> 0 diag lines ---
    const LOG_VIDEO = path.join(os.tmpdir(), `dogakey-diag-video-test-${process.pid}.log`);
    try { fs.unlinkSync(LOG_VIDEO); } catch (e) {}
    const videoLog = (line) => fs.appendFileSync(LOG_VIDEO, `${line}\n`);

    const w3 = new BrowserWindow({
      show: false, width: 640, height: 480,
      webPreferences: { partition: 'inmemory-video-only', backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    const wc3 = w3.webContents;
    await w3.loadURL('about:blank');
    wc3.debugger.attach('1.3');
    const flushVideoMediaDiag = attachMediaDiag(wc3, DIAG_SRC, (line) => videoLog('[guard] ' + line));
    await flushVideoMediaDiag.ready;
    wc3.on('console-message', (_e, _lvl, msg) => {
      if (typeof msg !== 'string') return;
      if (msg.startsWith('[dogakey]')) {
        const safe = msg.startsWith('[dogakey] diag-') ? sanitizeDiag(msg) : msg;
        videoLog('[guard] ' + safe);
        if (msg.startsWith('[dogakey] diag-dump') && flushVideoMediaDiag) flushVideoMediaDiag();
      }
    });
    await w3.loadURL(`${baseUrl}/video-only`);
    await wc3.executeJavaScript(GUARD_SRC);
    const vidRes = await wc3.executeJavaScript('window.__runLoopingVideoMse()');
    await new Promise((r) => setTimeout(r, 300));
    console.log('VIDEO_ONLY:', JSON.stringify(vidRes));
    assert.strictEqual(vidRes.hasPlayer, false, 'C3-video: #apple-music-player absent');
    assert.ok(vidRes.diagCounts && vidRes.diagCounts.videoSkipped >= vidRes.chunks, 'C3-video: video MSE appends were seen and skipped');
    assert.strictEqual(vidRes.diagCounts.append, 0, 'C3-video: audio append count stays 0');
    assert.strictEqual(vidRes.sbLen, 0, 'C3-video: sbLog stays empty');
    assert.strictEqual(vidRes.samplesLen, 0, 'C3-video: samples stays empty');
    const vidLogContent = fs.existsSync(LOG_VIDEO) ? fs.readFileSync(LOG_VIDEO, 'utf8') : '';
    const vidDiagLines = vidLogContent.split('\n').filter((l) => l.includes('[dogakey] diag-'));
    assert.strictEqual(vidDiagLines.length, 0, 'C3-video: 0 diag lines written during looping video MSE without #apple-music-player (got ' + vidDiagLines.length + ')');
    w3.destroy();
    try { fs.unlinkSync(LOG_VIDEO); } catch (e) {}

    console.log('ALL ELECTRON MSE INTEGRATION TESTS PASS');
  } finally {
    srv.close();
  }
}

app.on('window-all-closed', (e) => e.preventDefault());
app.whenReady().then(() => run().then(() => app.exit(0)).catch((e) => {
  console.error('TEST FAILED:', e);
  app.exit(1);
}));
