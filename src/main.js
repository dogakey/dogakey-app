'use strict';
const os = require('os');
// dogakey-app: Apple Music web player in castLabs Electron (Widevine) + guard injected into the page.
const { app, BrowserWindow, components, session, shell } = require('electron');
const fs = require('fs');
const path = require('path');
// Wire main-process webRequest monitoring and cookie-free server probes for the guard.
// 가드의 서버 무응답 감지와 쿠키 없는 재확인 요청을 main 프로세스에 연결한다.
const { attachSrvWaitMain } = require('./guard/srvwait-main');

// Never let Chromium slow the page down because the window is hidden or covered.
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// Opt-in for Linux machines where Chromium's separate GPU process cannot start (error 1002, for example on nouveau)
// and child processes fail with the zygote / sandbox. This turns Chromium's sandbox off, so it is not the default.
// scripts/run.sh passes the same switches on the command line, which some of them need.
if (process.platform === 'linux' && process.env.DOGAKEY_LINUX_COMPAT === '1') {
  app.commandLine.appendSwitch('in-process-gpu');
  app.commandLine.appendSwitch('no-zygote');
  app.commandLine.appendSwitch('no-sandbox');
}

const START_URL = 'https://music.apple.com/';
const PARTITION = 'persist:dogakey';
// The storefront picker's "Continue" button is white on white in the dark theme (text colour inherits white).
// Persistent dated log (~/.local/state/dogakey/dogakey-YYYY-MM-DD.log), appended across restarts.
const LOGDIR = process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'dogakey', 'logs')
  : process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Logs', 'dogakey')
  : path.join(os.homedir(), '.local', 'state', 'dogakey');
try { fs.mkdirSync(LOGDIR, { recursive: true }); } catch (e) {}
// Keep 60 days of logs.
try {
  for (const f of fs.readdirSync(LOGDIR)) {
    const p = path.join(LOGDIR, f);
    if (/^(dogakey-\d{4}-\d{2}-\d{2}|media-\d{8}-[\d-]+)\.log$/.test(f) && Date.now() - fs.statSync(p).mtimeMs > 60 * 86400e3) fs.unlinkSync(p);
  }
} catch (e) {}
function fileLog(line) {
  const d = new Date(), z = (n) => String(n).padStart(2, '0');
  const day = `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`;
  const ts = `${day} ${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}`;
  try { fs.appendFileSync(path.join(LOGDIR, `dogakey-${day}.log`), `${ts} ${line}\n`); } catch (e) {}
}
for (const lv of ['info', 'warn', 'error']) {
  const orig = console[lv].bind(console);
  console[lv] = (...a) => { orig(...a); fileLog(`[main:${lv}] ` + a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
}
const T0 = Date.now();
function ms() { return ((Date.now() - T0) / 1000).toFixed(1) + 's'; }
fileLog('[main] app start pid=' + process.pid);
const FIX_CSS = '.select-button, .action-modal__button, .button.alert, [role=alertdialog] button, dialog button { color: #1d1d1f !important; } .button.alert-secondary { color: #f5f5f7 !important; }';
const GUARD = fs.readFileSync(path.join(__dirname, 'guard', 'player-guard.js'), 'utf8');
const DIAG = fs.readFileSync(path.join(__dirname, 'guard', 'diag.js'), 'utf8');
// Document-start scripts, top frame only, each on its own so one failing does not stop the next. They wrap the
// prototypes after diag.js, so diag still sees every call (a delayed close is logged when it really runs).
// appendlog and authtrace: observation only, always on (authtrace only on music.apple.com). keydelay: on unless
// localStorage['dogakey.keydelay'] holds {"enabled":false} at document start (switched by writing it over CDP and
// reloading); stored delayMs/mode/maxPending override its defaults.
const APPENDLOG = fs.readFileSync(path.join(__dirname, 'guard', 'appendlog.js'), 'utf8');
const KEYDELAY = fs.readFileSync(path.join(__dirname, 'guard', 'keydelay.js'), 'utf8');
const AUTHTRACE = fs.readFileSync(path.join(__dirname, 'guard', 'authtrace.js'), 'utf8');
const DOC_START = [
  `try {\n${DIAG}\n} catch (e) { console.warn('[dogakey] diag start failed', e && e.message); }`,
  `if (window === window.top) { try {\n${APPENDLOG}\nwindow.__dogakeyAppendLog.install();\n} catch (e) { console.warn('[dogakey] appendlog start failed', e && e.message); } }`,
  `if (window === window.top) { try {
  let cfg = null;
  try { cfg = JSON.parse(localStorage.getItem('dogakey.keydelay') || 'null'); } catch (e) { cfg = null; }
${KEYDELAY}
  const pick = window.__dogakeyKeyDelay.resolveConfig(cfg);
  if (pick) {
    const r = window.__dogakeyKeyDelay.install(pick);
    if (r && r.installed) console.info('[dogakey] keydelay on delayMs=' + pick.delayMs + ' mode=' + pick.mode + ' maxPending=' + pick.maxPending);
    else console.info('[dogakey] keydelay not installed: ' + (r && r.reason));
  } else console.info('[dogakey] keydelay off (dogakey.keydelay enabled:false)');
} catch (e) { console.warn('[dogakey] keydelay start failed', e && e.message); } }`,
  `if (window === window.top && location.hostname === 'music.apple.com') { try {\n${AUTHTRACE}\nwindow.__dogakeyAuthTrace.install();\n} catch (e) { console.warn('[dogakey] authtrace start failed', e && e.message); } }`,
].join('\n;\n');
const NAV = fs.readFileSync(path.join(__dirname, 'nav.js'), 'utf8');

function sanitizeDiag(s) {
  return String(s)
    .replace(/[?#][^\s"')]*/g, (x) => x[0] + '..')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/((?:music-user-token|media-user-token|authorization|cookie|set-cookie|token|license|passwd|password|secret)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;\x7d\]]+)/gi, '$1[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[JWT]')
    .replace(/[A-Za-z0-9+/]{64,}={0,2}/g, '[B64]');
}

// The last 60 s of Chromium's media-player events (all events, messages of every level, errors), kept in memory and
// written to media-<time>.log when the guard reports a stall, so the decoder/CDM side of a stall can be read later.
// Bounded: 60 s and 5000 entries in memory, 200 KB per file (oldest lines dropped first), 10 files per day (the
// oldest file of that day is removed). Once the debugger is detached (DevTools or another client took it over) the
// ring gets nothing new, so dumps are skipped instead of writing empty or stale files.
function createMediaRing(dir, writeLine, opts) {
  const o = Object.assign({ keepMs: 60000, maxEntries: 5000, maxBytes: 200 * 1024, perDay: 10 }, opts);
  const buf = [];
  const z = (n, w = 2) => String(n).padStart(w, '0');
  const trim = (now) => { while (buf.length && (buf.length > o.maxEntries || now - buf[0].at > o.keepMs)) buf.shift(); };
  function add(line) { const now = Date.now(); buf.push({ at: now, line }); trim(now); }
  function dump(reason) {
    if (ring.detached) { writeLine('[dogakey] media-ring dump skipped (debugger detached)'); return null; }
    const now = Date.now();
    trim(now);
    const d = new Date(now);
    const day = `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}`;
    const name = `media-${day}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}-${z(d.getMilliseconds(), 3)}.log`;
    const lines = buf.map((e) => e.line + '\n');
    let body = lines.reduce((n, l) => n + Buffer.byteLength(l), 0), dropped = 0;
    const head = (k) => `# dogakey media ring reason=${reason} entries=${lines.length - k} dropped=${k} window=${o.keepMs / 1000}s\n`;
    while (dropped < lines.length && Buffer.byteLength(head(dropped)) + body > o.maxBytes) body -= Buffer.byteLength(lines[dropped++]);
    const text = head(dropped) + lines.slice(dropped).join('');
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, name), text);
    } catch (e) { writeLine(`[dogakey] media-ring dump failed: ${e.message}`); return null; }
    let removed = 0;
    try {
      const same = fs.readdirSync(dir).filter((f) => f.startsWith(`media-${day}-`) && f.endsWith('.log')).sort();
      for (const f of same.slice(0, Math.max(0, same.length - o.perDay))) { fs.unlinkSync(path.join(dir, f)); removed++; }
    } catch (e) { /* rotation is best-effort */ }
    writeLine(`[dogakey] media-ring dump ${name} reason=${reason} entries=${lines.length - dropped} dropped=${dropped} bytes=${Buffer.byteLength(text)} removed=${removed}`);
    return path.join(dir, name);
  }
  const ring = { add, dump, buf, detached: false };
  return ring;
}

function attachMediaDiag(wc, diagSrc, writeLine, ring) {
  const MAX_MEDIA = 100;
  const mediaBuf = [];
  const tsNow = () => {
    const d = new Date(), z = (n, w = 2) => String(n).padStart(w, '0');
    return `${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}.${z(d.getMilliseconds(), 3)}`;
  };
  const push = (entry) => {
    mediaBuf.push(entry);
    if (mediaBuf.length > MAX_MEDIA) mediaBuf.shift();
  };
  // Every event, message and error goes into the ring; the 100-entry buffer above keeps its old selection.
  const toRing = (method, params) => {
    if (!ring) return;
    const pid = params.playerId ? String(params.playerId).slice(-8) : '?';
    const one = (kind, v) => ring.add(`${tsNow()} ${kind}[${pid}] ${sanitizeDiag(typeof v === 'string' ? v : JSON.stringify(v)).slice(0, 500)}`);
    if (method === 'Media.playerEventsAdded' && Array.isArray(params.events)) for (const ev of params.events) one('ev', ev && ev.value != null ? ev.value : ev);
    else if (method === 'Media.playerMessagesLogged' && Array.isArray(params.messages)) for (const m of params.messages) one('msg:' + (m && m.level), (m && m.message) || '');
    else if (method === 'Media.playerErrorsRaised' && Array.isArray(params.errors)) for (const err of params.errors) one('err', err);
    else if (method === 'Media.playerPropertiesChanged' && Array.isArray(params.properties)) for (const pr of params.properties) one('prop', pr && pr.name != null ? `${pr.name}=${pr.value}` : pr);
  };
  wc.debugger.on('detach', (_e, reason) => {
    if (ring) ring.detached = true;
    writeLine(`[dogakey] debugger detached: ${reason}`);
  });
  const ready = Promise.all([
    wc.debugger.sendCommand('Page.enable').catch((e) => console.warn('[dogakey] Page.enable failed', e.message)),
    wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: diagSrc }).catch((e) => console.warn('[dogakey] diag doc-start hook failed', e.message)),
    wc.debugger.sendCommand('Media.enable').catch((e) => console.warn('[dogakey] Media.enable failed', e.message)),
  ]);
  wc.debugger.on('message', (_e, method, params) => {
    if (!params) return;
    try { toRing(method, params); } catch (e) { /* the ring is best-effort */ }
    const pid = params.playerId ? String(params.playerId).slice(-8) : '?';
    if (method === 'Media.playerEventsAdded' && Array.isArray(params.events)) {
      for (const ev of params.events) {
        push(`${tsNow()} ev[${pid}] ${sanitizeDiag(ev && ev.value != null ? ev.value : '').slice(0, 220)}`);
      }
    } else if (method === 'Media.playerErrorsRaised' && Array.isArray(params.errors)) {
      for (const err of params.errors) {
        const summary = JSON.stringify({ type: err && err.errorType, code: err && err.code, data: err && err.data });
        push(`${tsNow()} err[${pid}] ${sanitizeDiag(summary).slice(0, 220)}`);
      }
    } else if (method === 'Media.playerMessagesLogged' && Array.isArray(params.messages)) {
      for (const m of params.messages) {
        if (m && (m.level === 'error' || m.level === 'warning')) {
          push(`${tsNow()} msg:${m.level}[${pid}] ${sanitizeDiag(m.message || '').slice(0, 220)}`);
        }
      }
    }
  });
  function flushMediaDiag() {
    if (!mediaBuf.length) { writeLine('[dogakey] diag-media [0/0] none'); return; }
    const CHUNK = 8;
    for (let i = 0; i < mediaBuf.length; i += CHUNK) {
      const part = mediaBuf.slice(i, i + CHUNK).join(' | ');
      writeLine(`[dogakey] diag-media [${i + 1}-${Math.min(i + CHUNK, mediaBuf.length)}/${mediaBuf.length}] ${part}`);
    }
  }
  flushMediaDiag.ready = ready;
  return flushMediaDiag;
}

// Guard lines that write the media ring to a file. The dump waits delayMs so the file also holds what followed the
// trigger (step 0 takes up to ~4.5 s, step 1 follows). "fastfix armed" comes with every mid-song waitingforkey and
// most of those play on within a second ("fastfix cleared"); that dump is dropped so normal song changes do not use
// up the day's files. A fastfix stand-down or limit ends the run without a recovery and drops it too. "clock frozen"
// keeps the dump in every case; a fastfix step keeps it against "cleared".
function mediaDumpOnGuardLine(ring, delayMs) {
  let pending = null;
  const cancel = () => { if (pending) { clearTimeout(pending.timer); pending = null; } };
  const on = (msg) => {
    if (pending && !pending.keep && msg.startsWith('[dogakey] fastfix cleared')) { cancel(); return; }
    if (pending && !pending.reason.includes('clock-frozen') && (msg.startsWith('[dogakey] fastfix stand-down') || msg.startsWith('[dogakey] fastfix limit'))) { cancel(); return; }
    if (pending && msg.startsWith('[dogakey] fastfix step')) pending.keep = true;
    const reason = msg.startsWith('[dogakey] fastfix armed') ? 'fastfix-armed' : msg.startsWith('[dogakey] clock frozen') ? 'clock-frozen' : '';
    if (!reason) return;
    if (pending) { if (reason === 'clock-frozen' && !pending.reason.includes(reason)) { pending.keep = true; pending.reason += '+' + reason; } return; }
    pending = { reason, keep: reason === 'clock-frozen', timer: null };
    pending.timer = setTimeout(() => { const r = pending.reason; pending = null; ring.dump(r); }, delayMs);
    // A pending dump alone must not keep the process alive at quit.
    if (pending.timer && typeof pending.timer.unref === 'function') pending.timer.unref();
  };
  on.cancel = cancel;
  return on;
}

function createDialogEvidenceHandler(dir, capturePage, writeLine, opts) {
  const o = Object.assign({ perDay: 5, maxTotal: 30, nowFn: () => Date.now() }, opts);
  const z = (n) => String(n).padStart(2, '0');
  let pendingStem = '';
  let pendingDay = '';
  let pendingAt = 0;
  let lastShown = '';
  let seq = 0;

  const formatTs = (ms) => {
    const d = new Date(ms);
    const day = `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}`;
    const time = `${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
    const iso = `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}`;
    return { day, stamp: `${day}-${time}`, iso };
  };

  const allocStem = (ms) => {
    const { day, stamp, iso } = formatTs(ms);
    let stem = `dialog-${stamp}`;
    try {
      if (fs.existsSync(path.join(dir, `${stem}.html`)) || fs.existsSync(path.join(dir, `${stem}.png`))) {
        seq = (seq + 1) % 10000;
        stem = `dialog-${stamp}-${String(seq).padStart(2, '0')}`;
      }
    } catch (e) { /* ignore */ }
    return { day, stem, iso };
  };

  const prune = (targetDay) => {
    try {
      const entries = [];
      for (const name of fs.readdirSync(dir)) {
        const m = /^dialog-(\d{8})-.+\.(html|png)$/.exec(name);
        if (!m) continue;
        const full = path.join(dir, name);
        try {
          const st = fs.statSync(full);
          entries.push({ name, full, day: m[1], stem: name.replace(/\.(html|png)$/, ''), mtimeMs: st.mtimeMs });
        } catch (e) { /* ignore */ }
      }
      if (targetDay) {
        const byStem = new Map();
        for (const it of entries) {
          if (it.day !== targetDay) continue;
          const prev = byStem.get(it.stem);
          if (!prev || it.mtimeMs < prev.mtimeMs) byStem.set(it.stem, { stem: it.stem, mtimeMs: it.mtimeMs, items: prev ? prev.items.concat(it) : [it] });
          else prev.items.push(it);
        }
        const stems = Array.from(byStem.values()).sort((a, b) => a.mtimeMs - b.mtimeMs || a.stem.localeCompare(b.stem));
        if (stems.length > o.perDay) {
          const dropCount = stems.length - o.perDay;
          for (let i = 0; i < dropCount; i++) {
            for (const it of stems[i].items) {
              try { fs.unlinkSync(it.full); it.deleted = true; } catch (e) { /* ignore */ }
            }
          }
        }
      }
      const alive = entries.filter((it) => !it.deleted).sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
      if (alive.length > o.maxTotal) {
        const dropFiles = alive.length - o.maxTotal;
        for (let i = 0; i < dropFiles; i++) {
          try { fs.unlinkSync(alive[i].full); } catch (e) { /* ignore */ }
        }
      }
    } catch (e) { /* rotation is best-effort */ }
  };

  const writeSecured = (filePath, data) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, data, { mode: 0o600 });
    try { fs.chmodSync(filePath, 0o600); } catch (e) { /* ignore */ }
  };

  function onConsole(msg) {
    try {
      if (typeof msg !== 'string') return false;
      if (msg.startsWith('[dogakey] page-dialog shown')) {
        const now = o.nowFn();
        const { day, stem } = allocStem(now);
        pendingStem = stem;
        pendingDay = day;
        pendingAt = now;
        lastShown = sanitizeDiag(msg);
        if (typeof capturePage === 'function') {
          Promise.resolve()
            .then(() => capturePage())
            .then((img) => {
              if (!img) return;
              const buf = Buffer.isBuffer(img) ? img : (typeof img.toPNG === 'function' ? img.toPNG() : null);
              if (!buf || !buf.length) return;
              const filePath = path.join(dir, `${stem}.png`);
              writeSecured(filePath, buf);
              prune(day);
            })
            .catch((e) => {
              try { writeLine(`[guard] page-dialog-png save-failed err=${e && e.message ? e.message : String(e)}`); } catch (_) {}
            });
        }
        return false;
      }
      if (msg.startsWith('[dogakey] page-dialog-html ')) {
        const now = o.nowFn();
        let stem = pendingStem;
        let day = pendingDay;
        let iso = formatTs(now).iso;
        if (!stem || now - pendingAt > 3000) {
          const allocated = allocStem(now);
          stem = allocated.stem;
          day = allocated.day;
          iso = allocated.iso;
          pendingStem = stem;
          pendingDay = day;
          pendingAt = now;
        }
        try {
          const raw = msg.slice('[dogakey] page-dialog-html '.length);
          const parsed = JSON.parse(raw);
          const html = typeof parsed === 'string' ? parsed : (parsed && typeof parsed.html === 'string' ? parsed.html : '');
          const summarySrc = lastShown || (parsed && parsed.title ? `title=${JSON.stringify(parsed.title)} buttons=${JSON.stringify(parsed.buttons || '-')}` : '-');
          const safeSummary = sanitizeDiag(summarySrc).replace(/-->/g, '-- >');
          const doc = `<!-- dogakey page-dialog snapshot at ${iso} | ${safeSummary} -->\n${html}\n`;
          const filePath = path.join(dir, `${stem}.html`);
          writeSecured(filePath, doc);
          prune(day);
          writeLine(`[guard] page-dialog-html saved=${path.basename(filePath)} bytes=${Buffer.byteLength(doc)}`);
        } catch (e) {
          writeLine(`[guard] page-dialog-html save-failed err=${e && e.message ? e.message : String(e)}`);
        }
        return true;
      }
    } catch (e) {
      try { writeLine(`[guard] page-dialog-evidence err=${e && e.message ? e.message : String(e)}`); } catch (_) {}
    }
    return false;
  }

  return { onConsole };
}

function attachKeyHttpDiag(webRequest, noQuery, pageLog, writeLine, onEvent) {
  const MAX_KEY_HTTP = 300;
  const KEY_REQ_PATH_RE = /(?:license|webplayback|widevine|playback)/i;
  const httpBuf = [];
  const pending = new Map();
  const tsNow = () => {
    const d = new Date(), z = (n, w = 2) => String(n).padStart(w, '0');
    return `${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}.${z(d.getMilliseconds(), 3)}`;
  };
  const parseKeyReq = (rawUrl) => {
    try {
      const u = new URL(rawUrl);
      if (!KEY_REQ_PATH_RE.test(u.pathname)) return null;
      return u.host + u.pathname;
    } catch (e) {
      return null;
    }
  };
  const push = (rec) => {
    httpBuf.push(rec);
    if (httpBuf.length > MAX_KEY_HTTP) httpBuf.shift();
  };
  const prunePending = (now) => {
    if (pending.size <= 500) return;
    for (const [id, item] of pending) {
      if (now - item.startWall > 120000) pending.delete(id);
    }
  };
  webRequest.onBeforeRequest((d, cb) => {
    try {
      const hp = parseKeyReq(d && d.url);
      if (hp && d.id != null) {
        const now = Date.now();
        prunePending(now);
        pending.set(d.id, { startTs: tsNow(), startWall: now, method: d.method || '?', hp });
        if (typeof onEvent === 'function') onEvent({ phase: 'start', id: d.id, url: d.url, at: now });
      }
    } catch (e) { /* never block request */ }
    if (typeof cb === 'function') cb({});
  });
  webRequest.onCompleted((d) => {
    if (d.statusCode >= 400) pageLog(`[net] ${d.statusCode} ${d.method} ${noQuery(d.url).slice(0, 200)}`);
    const p = d.id != null ? pending.get(d.id) : null;
    if (p) pending.delete(d.id);
    const hp = p ? p.hp : parseKeyReq(d && d.url);
    if (hp) {
      const now = Date.now();
      const durMs = p ? Math.max(0, now - p.startWall) : -1;
      push({ ts: p ? p.startTs : tsNow(), durMs, status: d.statusCode, err: null, method: d.method || (p ? p.method : '?'), hp });
      if (typeof onEvent === 'function') onEvent({ phase: 'done', id: d.id, url: d.url, status: d.statusCode, durMs: Math.max(0, durMs), at: now });
    }
  });
  // ERR_ABORTED = the page cancelled the request itself; ERR_CACHE_MISS = a cache-only font probe. Neither is a failure.
  webRequest.onErrorOccurred((d) => {
    if (d.error !== 'net::ERR_ABORTED' && d.error !== 'net::ERR_CACHE_MISS') pageLog(`[net] ${d.error} ${d.method} ${noQuery(d.url).slice(0, 200)}`);
    const p = d.id != null ? pending.get(d.id) : null;
    if (p) pending.delete(d.id);
    const hp = p ? p.hp : parseKeyReq(d && d.url);
    if (hp) {
      const now = Date.now();
      const durMs = p ? Math.max(0, now - p.startWall) : -1;
      push({ ts: p ? p.startTs : tsNow(), durMs, status: null, err: d.error || 'ERR_UNKNOWN', method: d.method || (p ? p.method : '?'), hp });
      if (typeof onEvent === 'function') onEvent({ phase: 'error', id: d.id, url: d.url, error: d.error || 'ERR_UNKNOWN', durMs: Math.max(0, durMs), at: now });
    }
  });
  const fmt = (r) => {
    const res = r.err ? `err=${r.err}` : r.status != null ? `status=${r.status}` : 'pending';
    const dur = r.durMs >= 0 ? `${r.durMs}ms` : '?ms';
    return `${r.ts} ${r.method} ${res} ${dur} ${sanitizeDiag(r.hp).slice(0, 160)}`;
  };
  function flushKeyHttp() {
    const now = Date.now();
    const list = httpBuf.slice();
    for (const p of pending.values()) {
      list.push({ ts: p.startTs, durMs: Math.max(0, now - p.startWall), status: null, err: null, method: p.method, hp: p.hp });
    }
    if (!list.length) { writeLine('[dogakey] diag-key http [0/0] none'); return; }
    const CHUNK = 6;
    for (let i = 0; i < list.length; i += CHUNK) {
      const part = list.slice(i, i + CHUNK).map(fmt).join(' | ');
      writeLine(`[dogakey] diag-key http [${i + 1}-${Math.min(i + CHUNK, list.length)}/${list.length}] ${part}`);
    }
  }
  flushKeyHttp.buf = httpBuf;
  flushKeyHttp.pending = pending;
  return flushKeyHttp;
}

// Apple's "Sign in with iPhone" is a passkey (WebAuthn hybrid: QR + Bluetooth). Chrome draws that QR dialog in the
// browser itself; Electron has no such UI, so navigator.credentials.get() never settles (even its timeout is ignored)
// and the sign-in sheet spins forever. In Apple's sign-in frame we refuse passkey requests at once with the same
// error a user gets by cancelling, so the page moves on to the password step. Conditional (autofill) requests are
// left alone: they are meant to stay pending.
const PASSKEY_OFF = `(() => {
  if (window.__dogakeyPasskeyOff) return; window.__dogakeyPasskeyOff = true;
  const c = navigator.credentials; if (!c) return;
  const refuse = (kind) => { console.info('[dogakey] passkey ' + kind + ' refused (no passkey UI in this app) -> use password');
    return Promise.reject(new DOMException('Passkeys are not available in this app.', 'NotAllowedError')); };
  const get = c.get && c.get.bind(c), create = c.create && c.create.bind(c);
  if (get) c.get = (o) => (o && o.publicKey && o.mediation !== 'conditional' ? refuse('get') : get(o));
  if (create) c.create = (o) => (o && o.publicKey ? refuse('create') : create(o));
})();`;
const SIGNIN_HOST = /^https:\/\/idmsa\.apple\.com\//;
function armPasskeyFallback(wc) {
  const patch = () => {
    let frames = [];
    try { frames = wc.mainFrame.framesInSubtree; } catch (e) { return; }
    for (const f of frames) {
      if (SIGNIN_HOST.test(f.url)) f.executeJavaScript(PASSKEY_OFF).catch(() => {});
    }
  };
  wc.on('did-frame-finish-load', patch);
  wc.on('dom-ready', patch);
}
// Apple's own pages (sign-in, account) open inside the app. Everything else goes to the default browser, and only
// as a web address: file:, smb: and other schemes would otherwise be handed to another program.
const APPLE = /^https:\/\/([a-z0-9-]+\.)*(apple\.com|icloud\.com|mzstatic\.com)(\/|$)/i;
function openOutside(url) {
  try { const u = new URL(url); if (u.protocol === 'https:' || u.protocol === 'http:') shell.openExternal(u.href).catch(() => {}); } catch (e) { /* not an address */ }
}
function lockDown(wc) {
  wc.setWindowOpenHandler(({ url }) => { if (APPLE.test(url)) return { action: 'allow' }; openOutside(url); return { action: 'deny' }; });
  wc.on('will-navigate', (e, url) => { if (!APPLE.test(url)) { e.preventDefault(); openOutside(url); } });
}
// Every webContents, including sign-in popups and any window they open.
app.on('web-contents-created', (_e, wc) => { armPasskeyFallback(wc); if (wc.getType() === 'window') lockDown(wc); });

if (!app.requestSingleInstanceLock()) { app.quit(); }

// Client-hint platform for the Chrome-like identity (Apple's sign-in rejects the bare Electron one).
const CH = process.platform === 'win32' ? { platform: 'Windows', version: '10.0.0' } : process.platform === 'darwin' ? { platform: 'macOS', version: '14.0.0' } : { platform: 'Linux', version: '6.12.0' };
let win = null;
// The system's preferred languages, each followed by its base language (ko-KR -> ko-KR,ko).
function acceptLanguage() {
  let langs = [];
  try { langs = app.getPreferredSystemLanguages(); } catch (e) { /* older Electron */ }
  const out = [];
  for (const l of langs.length ? langs : ['en-US']) for (const x of [l, l.split('-')[0]]) if (x && !out.includes(x)) out.push(x);
  return out.join(',');
}
function chromeUA() { return session.defaultSession.getUserAgent().replace(/\sElectron\/\S+/, '').replace(/\sdogakey-app\/\S+/, ''); }

function createWindow() {
  const ses = session.fromPartition(PARTITION);
  ses.setUserAgent(chromeUA());
  // Only what playback needs (DRM, fullscreen, copying a link); camera, microphone, location, notifications and the
  // rest are refused.
  const ALLOWED = new Set(['mediaKeySystem', 'fullscreen', 'clipboard-sanitized-write']);
  const refused = new Set();
  ses.setPermissionRequestHandler((_wc, perm, cb) => {
    const ok = ALLOWED.has(perm);
    if (!ok && !refused.has(perm)) { refused.add(perm); console.info('[dogakey] permission refused:', perm); }
    cb(ok);
  });
  ses.setPermissionCheckHandler((_wc, perm) => ALLOWED.has(perm));
  win = new BrowserWindow({
    width: 1280, height: 860, title: 'dogakey', icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    webPreferences: { partition: PARTITION, backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.setMenuBarVisibility(false);
  win.webContents.on('did-finish-load', () => {
    if (!/^https:\/\/music\.apple\.com\//.test(win.webContents.getURL())) return; // the guard is for the player only
    win.webContents.insertCSS(FIX_CSS).catch(() => {}); win.webContents.executeJavaScript((process.env.DOGAKEY_NO_AUTOCLOSE === '1' ? 'window.__dogakeyNoAutoclose = true;\n' : '') + GUARD).catch((e) => console.warn('[dogakey] guard inject failed', e.message));
    win.webContents.executeJavaScript(NAV).catch((e) => console.warn('[dogakey] back button inject failed', e.message)); });
  const wc = win.webContents;
  // Back and forward by keyboard (Alt+Left/Right, Cmd+[ and Cmd+] on macOS) and by the mouse side buttons.
  const goNav = (dir) => {
    if (!/^https:\/\/music\.apple\.com\//.test(wc.getURL())) return;
    wc.executeJavaScript(`window.__dogakeyNav && window.__dogakeyNav.${dir}()`).catch(() => {});
  };
  wc.on('before-input-event', (e, i) => {
    if (i.type !== 'keyDown' || i.control || i.shift) return;
    const mac = process.platform === 'darwin';
    if (mac ? !i.meta || i.alt : !i.alt || i.meta) return;
    const dir = i.key === (mac ? '[' : 'ArrowLeft') ? 'back' : i.key === (mac ? ']' : 'ArrowRight') ? 'forward' : '';
    if (!dir) return;
    e.preventDefault();
    goNav(dir);
  });
  win.on('app-command', (_e, cmd) => {
    if (cmd === 'browser-backward') goNav('back');
    else if (cmd === 'browser-forward') goNav('forward');
  });
  // Electron's client hints list only "Chromium"; real Chrome also sends the "Google Chrome" brand.
  // Apple's sign-in prefers a Chrome-like identity. Note: idmsa verify.js -> /filenotfound also happens in real
  // Chrome, so it is NOT why "Sign in with iPhone" hung (that is the passkey dialog; see PASSKEY_OFF).
  let flushMediaDiag = null;
  // Filled only once the debugger is attached; without it the ring would stay empty.
  const mediaRing = createMediaRing(LOGDIR, (line) => fileLog('[guard] ' + line));
  let onGuardLine = null;
  // Page warnings and errors (Apple's player, MusicKit, Chromium) and failed requests also go to the file,
  // at most 10 a minute, repeats dropped, query strings cut off (stream and license URLs carry tokens there).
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
  const srvWaitMain = attachSrvWaitMain(wc);
  const flushKeyHttp = attachKeyHttpDiag(wc.session.webRequest, noQuery, pageLog, (line) => fileLog('[guard] ' + line), srvWaitMain.onWebEvent);
  const dialogEvidence = createDialogEvidenceHandler(LOGDIR, () => wc.capturePage(), (line) => fileLog(line));
  wc.on('console-message', (_e, lvl, msg) => {
    if (typeof msg !== 'string') return;
    if (msg.startsWith('[dogakey]')) {
      if (msg.startsWith('[dogakey] page-dialog-html ')) {
        try { dialogEvidence.onConsole(msg); } catch (e) { /* dialog evidence is best-effort */ }
        return;
      }
      const safe = msg.startsWith('[dogakey] diag-') || msg.startsWith('[dogakey] auth-trace ') || msg.startsWith('[dogakey] srv-wait ') ? sanitizeDiag(msg) : msg;
      fileLog('[guard] ' + safe);
      if (msg.startsWith('[dogakey] page-dialog shown')) {
        try { dialogEvidence.onConsole(msg); } catch (e) { /* dialog evidence is best-effort */ }
      }
      if (msg.startsWith('[dogakey] diag-dump') && flushMediaDiag) flushMediaDiag();
      if (onGuardLine) { try { onGuardLine(msg); } catch (e) { /* the media dump is best-effort */ } }
      if (msg.startsWith('[dogakey] diag-key reason=') && flushKeyHttp) flushKeyHttp();
      try { srvWaitMain.onConsole(msg); } catch (e) { /* server probe is best-effort */ }
    } else if (lvl >= 2) pageLog(`[page:${lvl === 2 ? 'warn' : 'error'}] ` + noQuery(msg).slice(0, 300));
  });
  wc.on('did-start-loading', () => console.info('[dogakey] start loading'));
  // A start page that failed to load (offline at start, DNS) stays on Chromium's error page: load it again.
  let failRetry = 0;
  wc.on('did-finish-load', () => { failRetry = 0; console.info('[dogakey] loaded', noQuery(wc.getURL()), 'at', ms()); });
  wc.on('did-fail-load', (_e, code, desc, url, isMain) => {
    console.warn('[dogakey] load failed', code, desc, noQuery(url));
    if (!isMain || code === -3) return; // -3: replaced by a newer navigation
    const wait = Math.min(60, 10 * ++failRetry) * 1000;
    setTimeout(() => { if (win) win.loadURL(START_URL).catch(() => {}); }, wait);
  });
  wc.on('render-process-gone', (_e, d) => console.warn('[dogakey] renderer gone', JSON.stringify(d)));
  wc.on('unresponsive', () => console.warn('[dogakey] unresponsive'));
  win.loadURL('about:blank').catch(() => {}).then(async () => {
    if (!win) return;
    try {
      const major = process.versions.chrome.split('.')[0];
      wc.debugger.attach('1.3');
      wc.debugger.sendCommand('Emulation.setUserAgentOverride', {
        userAgent: chromeUA(),
        acceptLanguage: acceptLanguage(),
        userAgentMetadata: {
          brands: [{ brand: 'Not:A-Brand', version: '8' }, { brand: 'Chromium', version: major }, { brand: 'Google Chrome', version: major }],
          fullVersionList: [{ brand: 'Not:A-Brand', version: '8.0.0.0' }, { brand: 'Chromium', version: process.versions.chrome }, { brand: 'Google Chrome', version: process.versions.chrome }],
          platform: CH.platform, platformVersion: CH.version, architecture: process.arch.startsWith('arm') ? 'arm' : 'x86', model: '', mobile: false, bitness: '64', wow64: false,
        },
      }).catch((e) => console.warn('[dogakey] UA override failed', e.message));
      flushMediaDiag = attachMediaDiag(wc, DOC_START, (line) => fileLog('[guard] ' + line), mediaRing);
      onGuardLine = mediaDumpOnGuardLine(mediaRing, 15000);
      await Promise.race([flushMediaDiag.ready, new Promise((r) => setTimeout(r, 3000))]);
    } catch (e) { console.warn('[dogakey] debugger attach failed', e.message); }
    if (win) win.loadURL(START_URL).catch(() => {}); // a failure is retried by did-fail-load
  });
  // Apple Music's page registers a beforeunload prompt while playing; Electron then silently cancels the window close (X does nothing). Always let the window close.
  win.webContents.on('will-prevent-unload', (e) => e.preventDefault());
  win.on('closed', () => { if (onGuardLine) onGuardLine.cancel(); srvWaitMain.dispose(); win = null; });
}

app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.whenReady().then(async () => {
  // Widevine CDM is fetched by castLabs components; retry a few times, then open anyway (playback needs it).
  for (let i = 1; i <= 5; i++) {
    try { await components.whenReady(); console.info('[dogakey] components ready at', ms(), JSON.stringify(components.status())); break; }
    catch (e) { console.warn(`[dogakey] components attempt ${i} failed: ${e && e.message}`, JSON.stringify(components.status())); await new Promise((r) => setTimeout(r, 5000)); }
  }
  createWindow();
});
app.on('window-all-closed', () => app.quit());
