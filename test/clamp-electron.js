'use strict';
// Isolated Electron MSE test for audio SourceBuffer remove clamping (criteria 1, 2, 3).
// Usage: node_modules/electron/dist/electron test/clamp-electron.js --ozone-platform=headless --mute-audio --user-data-dir=/tmp/...
const { app, BrowserWindow } = require('electron');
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

const HTML = `<!doctype html><html><body>
<audio id="apple-music-player" muted playsinline></audio>
<video id="card-video" muted playsinline width="64" height="64"></video>
<script>
window.__waitUpdate = (sb) => new Promise((res, rej) => {
  if (!sb.updating) return res(0);
  let fired = 0;
  const ok = () => { fired++; cleanup(); res(fired); };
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

window.__makeAudioChunks = async (durationMs, sliceMs) => {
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
  rec.start(sliceMs);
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

window.__makeVideoChunks = async (durationMs) => {
  const canvas = document.createElement('canvas');
  canvas.width = 64; canvas.height = 64;
  const ctx2d = canvas.getContext('2d');
  let f = 0;
  const timer = setInterval(() => {
    f++;
    ctx2d.fillStyle = f % 2 ? '#336699' : '#996633';
    ctx2d.fillRect(0, 0, 64, 64);
  }, 80);
  const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp8') ? 'video/webm;codecs=vp8' : 'video/webm';
  const stream = canvas.captureStream(12);
  const chunks = [];
  const rec = new MediaRecorder(stream, { mimeType: mime });
  rec.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };
  const done = new Promise((r) => { rec.onstop = r; });
  rec.start(400);
  await new Promise((r) => setTimeout(r, durationMs));
  rec.stop();
  await done;
  clearInterval(timer);
  stream.getTracks().forEach((t) => t.stop());
  const b64s = [];
  for (const c of chunks) {
    const u8 = new Uint8Array(await c.arrayBuffer());
    let bin = '';
    for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
    b64s.push(btoa(bin));
  }
  return { mime, b64s };
};

window.__fromB64 = (b64) => {
  const bin = atob(b64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
};

// Criterion 1 & 3: Play MSE audio while repeatedly calling remove(0, currentTime + 0.5)
// and continuing to append only future chunks (never refilling the erased region).
window.__runEvictReplay = async (b64Chunks) => {
  const chunks = b64Chunks.map(window.__fromB64);
  const a = document.getElementById('apple-music-player');
  const ms = new MediaSource();
  a.src = URL.createObjectURL(ms);
  await new Promise((r) => ms.addEventListener('sourceopen', r, { once: true }));
  const sb = ms.addSourceBuffer('audio/webm; codecs="opus"');

  let updateEndCount = 0;
  sb.addEventListener('updateend', () => { updateEndCount++; });

  // Append 15 x ~420ms chunks (~6.2s) up front so forward buffer is >3.5s ahead (zero starvation).
  // Starting playback at 2.4s keeps AudioRendererImpl's decoded lookahead realistic (<0.5s) at t=2.5s.
  let nextIdx = 0;
  const initCount = Math.min(15, chunks.length - 10);
  for (; nextIdx < initCount; nextIdx++) {
    sb.appendBuffer(chunks[nextIdx]);
    await window.__waitUpdate(sb);
  }

  a.currentTime = 2.4;
  await a.play();

  // Wait until currentTime >= 2.5 so currentTime - 2 >= 0.5 > 0
  const startWait = performance.now();
  while (a.currentTime < 2.5 && performance.now() - startWait < 6000) {
    await new Promise((r) => setTimeout(r, 30));
  }

  let waitingEvents = 0;
  a.addEventListener('waiting', () => { waitingEvents++; });

  const removeLog = [];
  let removeUpdateEnds = 0;
  let freezeCount = 0;

  for (let step = 0; step < 5; step++) {
    const tBefore = a.currentTime;
    const reqEnd = tBefore + 0.5;
    const ueBefore = updateEndCount;
    sb.remove(0, reqEnd);
    await window.__waitUpdate(sb);
    const ueDelta = updateEndCount - ueBefore;
    removeUpdateEnds += ueDelta;
    const bufAfterRemove = window.__fmtRanges(sb.buffered);

    // Append next 2 future chunks (~0.84s ahead, never refilling the erased region)
    let appended = 0;
    for (let k = 0; k < 2 && nextIdx < chunks.length; k++, nextIdx++) {
      sb.appendBuffer(chunks[nextIdx]);
      await window.__waitUpdate(sb);
      appended++;
    }
    const bufAfterAppend = window.__fmtRanges(sb.buffered);

    // Observe playback progress for 800ms in 200ms ticks
    let lastT = a.currentTime;
    let stepStuck = 0;
    let stepFroze = false;
    for (let tick = 0; tick < 4; tick++) {
      await new Promise((r) => setTimeout(r, 200));
      const cur = a.currentTime;
      if (cur <= lastT + 0.02) {
        stepStuck += 200;
        if (stepStuck >= 400) stepFroze = true;
      } else {
        stepStuck = 0;
      }
      lastT = cur;
    }
    if (stepFroze) freezeCount++;
    removeLog.push({
      step,
      tBefore: Number(tBefore.toFixed(3)),
      reqEnd: Number(reqEnd.toFixed(3)),
      tAfter: Number(a.currentTime.toFixed(3)),
      rsAfter: a.readyState,
      ueDelta,
      appended,
      bufAfterRemove,
      bufAfterAppend,
      stepFroze,
    });
  }

  a.pause();
  return {
    hasDiag: !!window.__dogakeyDiag,
    finalT: Number(a.currentTime.toFixed(3)),
    finalRS: a.readyState,
    freezeCount,
    waitingEvents,
    removeCalls: removeLog.length,
    removeUpdateEnds,
    totalUpdateEnds: updateEndCount,
    diagCounts: window.__dogakeyDiag ? { ...window.__dogakeyDiag.counts } : null,
    removeLog,
  };
};

// Criterion 2 & 3: Exclusion cases parity (paused, start>=t-2, forward remove, video/*, invalid args)
window.__runExclusionSuite = async (audioB64, videoInfo) => {
  const aChunks = audioB64.slice(0, 12).map(window.__fromB64);
  const a = document.getElementById('apple-music-player');
  const ms = new MediaSource();
  a.src = URL.createObjectURL(ms);
  await new Promise((r) => ms.addEventListener('sourceopen', r, { once: true }));
  const sb = ms.addSourceBuffer('audio/webm; codecs="opus"');
  let audioUE = 0;
  sb.addEventListener('updateend', () => { audioUE++; });
  for (const c of aChunks) {
    sb.appendBuffer(c);
    await window.__waitUpdate(sb);
  }
  const endAll = sb.buffered.end(0);

  // 1) Paused remove(0, 1.5) while currentTime = 1.0 -> paused so must NOT clamp
  a.pause();
  a.currentTime = 1.0;
  const ue0 = audioUE;
  sb.remove(0, 1.5);
  await window.__waitUpdate(sb);
  const pausedBuf = window.__fmtRanges(sb.buffered);
  const pausedUE = audioUE - ue0;

  // 2) Forward remove while playing: currentTime ~ 2.2, remove(3.5, endAll) -> start > currentTime so must NOT clamp
  a.currentTime = 2.2;
  await a.play();
  await new Promise((r) => setTimeout(r, 150));
  const ue1 = audioUE;
  sb.remove(3.5, endAll);
  await window.__waitUpdate(sb);
  const forwardBuf = window.__fmtRanges(sb.buffered);
  const forwardUE = audioUE - ue1;

  // 3) start >= currentTime - 2 while playing (e.g. queue/skip cleanup; cur ~ 2.35 -> limit ~ 0.35 < 2.0)
  const start3 = 2.0;
  const ue2 = audioUE;
  sb.remove(start3, 3.5);
  await window.__waitUpdate(sb);
  const startGeLimitBuf = window.__fmtRanges(sb.buffered);
  const startGeLimitUE = audioUE - ue2;
  a.pause();

  // 4) Invalid arguments exceptions
  let errRev = null;
  try { sb.remove(5, 2); } catch (e) { errRev = e && e.name; }
  let errNeg = null;
  try { sb.remove(-1, 2); } catch (e) { errNeg = e && e.name; }

  // 5) video/* SourceBuffer while playing -> must NOT clamp
  const v = document.getElementById('card-video');
  const vms = new MediaSource();
  v.src = URL.createObjectURL(vms);
  await new Promise((r) => vms.addEventListener('sourceopen', r, { once: true }));
  const vsb = vms.addSourceBuffer(videoInfo.mime);
  let videoUE = 0;
  vsb.addEventListener('updateend', () => { videoUE++; });
  for (const b64 of videoInfo.b64s) {
    vsb.appendBuffer(window.__fromB64(b64));
    await window.__waitUpdate(vsb);
  }
  const vEnd = vsb.buffered.end(0);
  const vue0 = videoUE;
  vsb.remove(0, Math.min(1.0, vEnd / 2));
  await window.__waitUpdate(vsb);
  const videoBuf = window.__fmtRanges(vsb.buffered);
  const videoUECount = videoUE - vue0;

  return {
    pausedBuf, pausedUE,
    forwardBuf, forwardUE,
    startGeLimitBuf, startGeLimitUE,
    errRev, errNeg,
    videoBuf, videoUECount,
  };
};
</script>
</body></html>`;

async function run() {
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(HTML);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  const LOG_FILE = path.join(os.tmpdir(), `dogakey-clamp-test-${process.pid}.log`);
  try { fs.unlinkSync(LOG_FILE); } catch (e) {}

  try {
    // --- Window 1: Generate local WebM/Opus & WebM/VP8 chunks + Unmodified baseline ---
    const w1 = new BrowserWindow({
      show: false, width: 640, height: 480,
      webPreferences: { partition: 'inmemory-clamp-base', backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    await w1.loadURL(`${baseUrl}/base`);
    const audioChunks = await w1.webContents.executeJavaScript('window.__makeAudioChunks(12000, 400)');
    const videoInfo = await w1.webContents.executeJavaScript('window.__makeVideoChunks(2400)');
    assert.ok(audioChunks.length >= 25, 'generated audio chunks: ' + audioChunks.length);

    const baseReplay = await w1.webContents.executeJavaScript(`window.__runEvictReplay(${JSON.stringify(audioChunks)})`);
    console.log('BASELINE_REPLAY:', JSON.stringify(baseReplay));
    assert.strictEqual(baseReplay.hasDiag, false);
    assert.ok(baseReplay.freezeCount >= 1, 'C1 baseline MUST reproduce clock freeze (got freezeCount=' + baseReplay.freezeCount + ')');

    await w1.loadURL(`${baseUrl}/base-excl`);
    const baseExcl = await w1.webContents.executeJavaScript(`window.__runExclusionSuite(${JSON.stringify(audioChunks)}, ${JSON.stringify(videoInfo)})`);
    console.log('BASELINE_EXCL:', JSON.stringify(baseExcl));
    w1.destroy();

    // --- Window 2: Fixed diag.js injected via main.js attachMediaDiag (Page.addScriptToEvaluateOnNewDocument) ---
    const w2 = new BrowserWindow({
      show: false, width: 640, height: 480,
      webPreferences: { partition: 'inmemory-clamp-fixed', backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    const wc = w2.webContents;
    await w2.loadURL('about:blank');
    wc.debugger.attach('1.3');
    const flushMediaDiag = attachMediaDiag(wc, DIAG_SRC, (line) => fs.appendFileSync(LOG_FILE, line + '\n'));
    await flushMediaDiag.ready;

    wc.on('console-message', (_e, _lvl, msg) => {
      if (typeof msg === 'string' && msg.startsWith('[dogakey]')) {
        const safe = msg.startsWith('[dogakey] diag-') ? sanitizeDiag(msg) : msg;
        fs.appendFileSync(LOG_FILE, safe + '\n');
        if (msg.startsWith('[dogakey] diag-dump') && flushMediaDiag) flushMediaDiag();
      }
    });

    await w2.loadURL(`${baseUrl}/fixed`);
    const fixedReplay = await wc.executeJavaScript(`window.__runEvictReplay(${JSON.stringify(audioChunks)})`);
    console.log('FIXED_REPLAY:', JSON.stringify(fixedReplay));

    // Trigger summary + dump so we can verify clamp=N and orig..end->clampedEnd through main.js sanitizeDiag
    await wc.executeJavaScript('window.__dogakeyDiag.emitSummary(); window.__dogakeyDiag.dump("clock-frozen");');
    await new Promise((r) => setTimeout(r, 250));

    assert.strictEqual(fixedReplay.hasDiag, true, 'diag.js injected');
    assert.strictEqual(fixedReplay.freezeCount, 0, 'C1 fixed MUST have 0 freezes (got ' + fixedReplay.freezeCount + ')');
    assert.strictEqual(fixedReplay.waitingEvents, 0, 'C1 fixed MUST have 0 waiting stalls (got ' + fixedReplay.waitingEvents + ')');
    assert.strictEqual(fixedReplay.finalRS, 4, 'C1 fixed MUST stay HAVE_ENOUGH_DATA (got ' + fixedReplay.finalRS + ')');
    assert.ok(fixedReplay.finalT > 6.2, 'C1 fixed playback continued smoothly (finalT=' + fixedReplay.finalT + ')');
    assert.ok(fixedReplay.finalT > baseReplay.finalT + 2.0, 'C1 fixed advanced well past frozen baseline');
    assert.strictEqual(fixedReplay.removeUpdateEnds, fixedReplay.removeCalls, 'C3 every clamped remove fired updateend');
    assert.ok(fixedReplay.diagCounts && fixedReplay.diagCounts.clamp === fixedReplay.removeCalls, 'all 5 aggressive removes were clamped');

    const logText = fs.readFileSync(LOG_FILE, 'utf8');
    const summaryLine = logText.split('\n').find((l) => l.includes('diag-summary'));
    const sbLines = logText.split('\n').filter((l) => l.includes('diag-sb'));
    console.log('SUMMARY_LINE:', summaryLine);
    console.log('SB_CLAMP_SAMPLE:', sbLines.find((l) => l.includes('->')));
    assert.ok(summaryLine && summaryLine.includes(`clamp=${fixedReplay.diagCounts.clamp}`), 'diag-summary logs clamp=N after sanitizeDiag');
    assert.ok(sbLines.some((l) => /remove 0\.\.\d+(\.\d+)?->\d+(\.\d+)?/.test(l)), 'diag-sb logs origEnd->clampedEnd after sanitizeDiag');

    // Exclusion parity
    await w2.loadURL(`${baseUrl}/fixed-excl`);
    const fixedExcl = await wc.executeJavaScript(`window.__runExclusionSuite(${JSON.stringify(audioChunks)}, ${JSON.stringify(videoInfo)})`);
    console.log('FIXED_EXCL:', JSON.stringify(fixedExcl));
    assert.deepStrictEqual(fixedExcl.pausedBuf, baseExcl.pausedBuf, 'C2 paused remove matches baseline');
    assert.strictEqual(fixedExcl.pausedUE, baseExcl.pausedUE, 'C3 paused updateend matches baseline');
    assert.deepStrictEqual(fixedExcl.forwardBuf, baseExcl.forwardBuf, 'C2 forward remove matches baseline');
    assert.strictEqual(fixedExcl.forwardUE, baseExcl.forwardUE, 'C3 forward updateend matches baseline');
    assert.deepStrictEqual(fixedExcl.startGeLimitBuf, baseExcl.startGeLimitBuf, 'C2 start>=t-2 remove matches baseline');
    assert.strictEqual(fixedExcl.startGeLimitUE, baseExcl.startGeLimitUE, 'C3 start>=t-2 updateend matches baseline');
    assert.strictEqual(fixedExcl.errRev, baseExcl.errRev, 'C2 reverse-range exception matches baseline');
    assert.strictEqual(fixedExcl.errNeg, baseExcl.errNeg, 'C2 negative-start exception matches baseline');
    assert.deepStrictEqual(fixedExcl.videoBuf, baseExcl.videoBuf, 'C2 video/* remove matches baseline');
    assert.strictEqual(fixedExcl.videoUECount, baseExcl.videoUECount, 'C3 video/* updateend matches baseline');

    w2.destroy();
    try { fs.unlinkSync(LOG_FILE); } catch (e) {}
    console.log('ALL CLAMP ELECTRON TESTS PASS');
  } finally {
    srv.close();
  }
}

app.on('window-all-closed', (e) => e.preventDefault());
app.whenReady().then(() => run().then(() => app.exit(0)).catch((e) => {
  console.error('CLAMP TEST FAILED:', e);
  app.exit(1);
}));
