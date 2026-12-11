// Runs at document start (via CDP Page.addScriptToEvaluateOnNewDocument) in the page's main world.
// Records MSE SourceBuffer operations and periodic playback samples in memory, writing to the log
// only on stall (waiting with readyState <= 2, or clock frozen) and a 1-line summary every 15 minutes.
(() => {
  if (window !== window.top || window.__dogakeyDiag) return;

  const MAX_SB = 300;
  const MAX_KEY = 300;
  const MAX_SAMPLES = 60;
  const SAMPLE_MS = 10000;
  const SUMMARY_MS = 15 * 60 * 1000;
  const WAITING_COOLDOWN_MS = 5000;
  const WFK_COOLDOWN_MS = 5000;
  const WFK_RESOLVE_MS = 5000;
  const CLAMP_MARGIN_SEC = 2;
  const CLAMP_MAX_AHEAD_SEC = 10;
  const BOUNDARY_SAMPLE_MS = 200;
  const BOUNDARY_PRE_MS = 1000;
  const BOUNDARY_POST_MS = 5000;
  const BOUNDARY_PRE_MAX = 8;
  const BOUNDARY_PRE_EV_MAX = 24;
  const BOUNDARY_MAX_LINE = 600;
  const BOUNDARY_DAILY_BYTE_LIMIT = 4500000;
  const BOUNDARY_DUR_JUMP_SEC = 10;

  const sbLog = [];
  const keyLog = [];
  const samples = [];
  const counts = { append: 0, remove: 0, abort: 0, clamp: 0, err: 0, errAppend: 0, errRemove: 0, errAbort: 0, videoSkipped: 0, keyStatusChange: 0 };
  const ERR_NAME_MAX = 16;
  const ERR_LOG_MAX = 5;
  const errNames = Object.create(null);
  const errLogged = { a: 0, r: 0, x: 0 };
  const sbMime = new WeakMap();
  const sessionIds = new WeakMap();
  const watchedSessions = new WeakSet();
  const watchedMediaEls = new WeakSet();
  const watchedBoundaryEls = new WeakSet();
  const watchedBoundaryKits = new WeakSet();
  const seenEncryptedEv = new WeakSet();
  const seenWfkEv = new WeakSet();
  const boundaryPre = [];
  const boundaryPreEv = [];
  let nextSid = 0;
  let lastWaitingDump = 0;
  let lastWfkDump = 0;
  let wfkPending = null;
  let boundaryActive = null;
  let boundaryLastDur = null;
  let boundaryDay = '';
  let boundaryBytesToday = 0;

  const tsStr = () => {
    const d = new Date(), z = (n, w = 2) => String(n).padStart(w, '0');
    return `${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}.${z(d.getMilliseconds(), 3)}`;
  };

  const getEl = () => document.getElementById('apple-music-player') || null;

  const isVideoSb = (sb) => {
    if (!sb || (typeof sb !== 'object' && typeof sb !== 'function')) return false;
    const m = sbMime.get(sb);
    return typeof m === 'string' && m.toLowerCase().startsWith('video/');
  };

  const isAudioSb = (sb) => {
    if (!sb || (typeof sb !== 'object' && typeof sb !== 'function')) return false;
    const m = sbMime.get(sb);
    return typeof m === 'string' && m.toLowerCase().startsWith('audio/');
  };

  // Keep a small margin behind currentTime so eviction removes cannot erase audio at the playhead,
  // while preserving full-buffer clears (e.g. track skip or queue replacement).
  function computeClampedEnd(sb, start, end) {
    try {
      if (!isAudioSb(sb)) return null;
      if (typeof start !== 'number' || typeof end !== 'number') return null;
      if (!(start >= 0 && end > start)) return null;
      const a = getEl();
      if (!a || a.paused || a.seeking || a.ended) return null;
      const cur = a.currentTime;
      if (typeof cur !== 'number' || !Number.isFinite(cur)) return null;
      const limit = cur - CLAMP_MARGIN_SEC;
      if (start < limit && limit < end && end <= cur + CLAMP_MAX_AHEAD_SEC) return limit;
    } catch (e) { /* fall back to original arguments */ }
    return null;
  }

  const shortMime = (sb) => {
    if (!sb || (typeof sb !== 'object' && typeof sb !== 'function')) return '';
    const m = sbMime.get(sb);
    return typeof m === 'string' && m ? m.split(';')[0].trim().slice(0, 32) : '';
  };

  for (const ctor of [typeof MediaSource !== 'undefined' ? MediaSource : null, typeof ManagedMediaSource !== 'undefined' ? ManagedMediaSource : null]) {
    if (ctor && ctor.prototype && typeof ctor.prototype.addSourceBuffer === 'function') {
      const origAddSb = ctor.prototype.addSourceBuffer;
      ctor.prototype.addSourceBuffer = function addSourceBuffer(mimeType) {
        const sb = origAddSb.apply(this, arguments);
        try {
          if (sb && typeof mimeType === 'string') sbMime.set(sb, mimeType.trim());
        } catch (e) { /* ignore */ }
        return sb;
      };
    }
  }

  function fmtBuf(b) {
    if (!b) return '[]';
    const out = [];
    try {
      for (let i = 0; i < b.length; i++) out.push(`${b.start(i).toFixed(2)}-${b.end(i).toFixed(2)}`);
    } catch (e) { return '[err]'; }
    return '[' + out.join(',') + ']';
  }

  function snapState(sb) {
    let t = null, rs = null, buf = '[]';
    try {
      const a = getEl();
      if (a) {
        if (Number.isFinite(a.currentTime)) t = Number(a.currentTime.toFixed(3));
        rs = a.readyState;
        buf = fmtBuf(a.buffered);
      } else if (sb && sb.buffered) {
        buf = fmtBuf(sb.buffered);
      }
    } catch (e) { /* never interfere with MSE call */ }
    return { t, rs, buf };
  }

  // Per-operation / per-name error tally and the first few error details. Never throws, never alters the
  // original exception (callers rethrow it themselves).
  function noteErr(op, e, sb, detail) {
    try {
      let name = 'Error';
      try { name = e && e.name ? String(e.name) : 'Error'; } catch (_) { /* hostile getter */ }
      name = name.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 40) || 'Error';
      const opName = op === 'a' ? 'append' : op === 'r' ? 'remove' : 'abort';
      if (op === 'a') counts.errAppend++;
      else if (op === 'r') counts.errRemove++;
      else counts.errAbort++;
      let key = opName + ':' + name;
      if (!Object.prototype.hasOwnProperty.call(errNames, key)) {
        let n = 0;
        for (const k in errNames) { if (k !== 'other') n++; }
        if (n >= ERR_NAME_MAX) key = 'other';
      }
      errNames[key] = (errNames[key] || 0) + 1;
      if (errLogged[op] < ERR_LOG_MAX) {
        errLogged[op]++;
        let msg = '';
        try { msg = String(e && e.message != null ? e.message : '').replace(/\s+/g, ' ').slice(0, 120); } catch (_) { /* ignore */ }
        let updating = 'n/a';
        try { updating = String(sb && sb.updating); } catch (_) { /* ignore */ }
        let det = '';
        try { det = typeof detail === 'function' ? String(detail() || '') : String(detail || ''); } catch (_) { /* hostile args */ }
        det = det.replace(/\s+/g, ' ');
        const st = snapState(sb);
        console.info(`[dogakey] diag-sb-err op=${op} name=${name} msg=${JSON.stringify(msg)} updating=${updating}${det ? ' ' + det : ''} t=${st.t} rs=${st.rs} buf=${st.buf}`);
      }
    } catch (_) { /* diagnostics must not affect playback */ }
  }

  function pushSb(rec) {
    sbLog.push(rec);
    if (sbLog.length > MAX_SB) sbLog.shift();
  }

  if (typeof SourceBuffer !== 'undefined' && SourceBuffer.prototype) {
    const proto = SourceBuffer.prototype;
    const origAppend = proto.appendBuffer;
    const origRemove = proto.remove;
    const origAbort = proto.abort;

    if (typeof origAppend === 'function') {
      proto.appendBuffer = function appendBuffer(data) {
        if (isVideoSb(this)) {
          counts.videoSkipped++;
          return origAppend.apply(this, arguments);
        }
        let rec = null;
        try {
          const st = snapState(this);
          const sz = data && typeof data.byteLength === 'number' ? data.byteLength : -1;
          rec = { ts: tsStr(), op: 'append', sz, mime: shortMime(this), t: st.t, rs: st.rs, buf: st.buf, err: null };
          counts.append++;
          pushSb(rec);
        } catch (e) { /* ignore diag errors */ }
        try {
          return origAppend.apply(this, arguments);
        } catch (e) {
          try { if (rec) rec.err = e && e.name ? String(e.name) : 'Error'; } catch (_) { /* ignore */ }
          counts.err++;
          noteErr('a', e, this, () => `size=${data && typeof data.byteLength === 'number' ? data.byteLength : -1}`);
          throw e;
        }
      };
    }

    if (typeof origRemove === 'function') {
      proto.remove = function remove(start, end) {
        if (isVideoSb(this)) {
          counts.videoSkipped++;
          return origRemove.apply(this, arguments);
        }
        const clampedEnd = computeClampedEnd(this, start, end);
        const useClamped = clampedEnd !== null;
        if (useClamped) counts.clamp++;
        let rec = null;
        try {
          const st = snapState(this);
          const s = typeof start === 'number' && Number.isFinite(start) ? Number(start.toFixed(3)) : String(start);
          const e = typeof end === 'number' && Number.isFinite(end) ? Number(end.toFixed(3)) : String(end);
          rec = { ts: tsStr(), op: 'remove', start: s, end: e, mime: shortMime(this), t: st.t, rs: st.rs, buf: st.buf, err: null };
          if (useClamped) rec.clampedEnd = Number(clampedEnd.toFixed(3));
          counts.remove++;
          pushSb(rec);
        } catch (e) { /* ignore diag errors */ }
        try {
          return useClamped ? origRemove.call(this, start, clampedEnd) : origRemove.apply(this, arguments);
        } catch (e) {
          try { if (rec) rec.err = e && e.name ? String(e.name) : 'Error'; } catch (_) { /* ignore */ }
          counts.err++;
          noteErr('r', e, this, () => `clamped=${useClamped} start=${String(start).slice(0, 20)} end=${String(end).slice(0, 20)}`);
          throw e;
        }
      };
    }

    if (typeof origAbort === 'function') {
      proto.abort = function abort() {
        if (isVideoSb(this)) {
          counts.videoSkipped++;
          return origAbort.apply(this, arguments);
        }
        let rec = null;
        try {
          const st = snapState(this);
          rec = { ts: tsStr(), op: 'abort', mime: shortMime(this), t: st.t, rs: st.rs, buf: st.buf, err: null };
          counts.abort++;
          pushSb(rec);
        } catch (e) { /* ignore diag errors */ }
        try {
          return origAbort.apply(this, arguments);
        } catch (e) {
          try { if (rec) rec.err = e && e.name ? String(e.name) : 'Error'; } catch (_) { /* ignore */ }
          counts.err++;
          noteErr('x', e, this, '');
          throw e;
        }
      };
    }
  }

  // Synchronous SHA-256 (first 8 hex chars) so initData and keyId are hashed immediately without exposing raw bytes.
  const SHA256_K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];

  function toBytes(data) {
    if (!data) return null;
    try {
      if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      if (data instanceof ArrayBuffer || (typeof data.byteLength === 'number' && Object.prototype.toString.call(data) === '[object ArrayBuffer]')) {
        return new Uint8Array(data);
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  function sha256Hex8(data) {
    const bytes = toBytes(data);
    if (!bytes) return 'none';
    const len = bytes.length;
    const bitHi = Math.floor(len / 0x20000000);
    const bitLo = (len << 3) >>> 0;
    const padLen = ((len + 9 + 63) >> 6) << 6;
    const buf = new Uint8Array(padLen);
    buf.set(bytes);
    buf[len] = 0x80;
    buf[padLen - 8] = (bitHi >>> 24) & 0xff;
    buf[padLen - 7] = (bitHi >>> 16) & 0xff;
    buf[padLen - 6] = (bitHi >>> 8) & 0xff;
    buf[padLen - 5] = bitHi & 0xff;
    buf[padLen - 4] = (bitLo >>> 24) & 0xff;
    buf[padLen - 3] = (bitLo >>> 16) & 0xff;
    buf[padLen - 2] = (bitLo >>> 8) & 0xff;
    buf[padLen - 1] = bitLo & 0xff;
    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    const w = new Uint32Array(64);
    for (let off = 0; off < padLen; off += 64) {
      for (let i = 0; i < 16; i++) {
        const j = off + i * 4;
        w[i] = ((buf[j] << 24) | (buf[j + 1] << 16) | (buf[j + 2] << 8) | buf[j + 3]) >>> 0;
      }
      for (let i = 16; i < 64; i++) {
        const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
        const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (let i = 0; i < 64; i++) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0;
        d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
    }
    return h0.toString(16).padStart(8, '0');
  }

  function errName(e) {
    return e && e.name ? String(e.name) : 'Error';
  }

  function pushKey(rec) {
    keyLog.push(rec);
    if (keyLog.length > MAX_KEY) keyLog.shift();
  }

  function snapMediaShort(el) {
    let t = null, rs = null;
    try {
      const a = (el && typeof el.readyState === 'number') ? el : getEl();
      if (a) {
        if (Number.isFinite(a.currentTime)) t = Number(a.currentTime.toFixed(3));
        rs = a.readyState;
      }
    } catch (e) { /* ignore */ }
    return { t, rs };
  }

  function watchSession(s) {
    if (!s || (typeof s !== 'object' && typeof s !== 'function')) return 0;
    let sid = sessionIds.get(s);
    if (!sid) {
      sid = ++nextSid;
      sessionIds.set(s, sid);
    }
    if (!watchedSessions.has(s) && typeof s.addEventListener === 'function') {
      watchedSessions.add(s);
      try {
        s.addEventListener('message', (e) => {
          try {
            const st = snapMediaShort();
            const bytes = toBytes(e && e.message);
            pushKey({
              ts: tsStr(),
              sid,
              op: 'message',
              mtype: e && e.messageType ? String(e.messageType).slice(0, 32) : 'unknown',
              len: bytes ? bytes.length : 0,
              t: st.t,
              rs: st.rs,
            });
          } catch (err) { /* ignore */ }
        });
        s.addEventListener('keystatuseschange', () => {
          try {
            counts.keyStatusChange++;
            const st = snapMediaShort();
            const list = [];
            let extra = 0;
            const ks = s.keyStatuses;
            if (ks) {
              const addEntry = (kid, status) => {
                if (list.length < 8) list.push(`${sha256Hex8(kid)}:${String(status)}`);
                else extra++;
              };
              if (typeof ks.entries === 'function') {
                for (const [kid, status] of ks.entries()) addEntry(kid, status);
              } else if (typeof ks.forEach === 'function') {
                ks.forEach((status, kid) => addEntry(kid, status));
              }
            }
            if (extra > 0) list.push(`+${extra}`);
            pushKey({
              ts: tsStr(),
              sid,
              op: 'keystatuseschange',
              keys: '[' + list.join(',') + ']',
              t: st.t,
              rs: st.rs,
            });
          } catch (err) { /* ignore */ }
        });
      } catch (e) { /* ignore */ }
    }
    return sid;
  }

  function handleEncrypted(e) {
    try {
      if (!e || (typeof e === 'object' && seenEncryptedEv.has(e))) return;
      const a = getEl();
      if (a && e.target && e.target !== a) return;
      if (typeof e === 'object') seenEncryptedEv.add(e);
      const st = snapMediaShort(e.target);
      const bytes = toBytes(e.initData);
      pushKey({
        ts: tsStr(),
        op: 'encrypted',
        initType: e.initDataType ? String(e.initDataType).slice(0, 24) : 'none',
        len: bytes ? bytes.length : 0,
        hash: sha256Hex8(bytes),
        t: st.t,
        rs: st.rs,
      });
    } catch (err) { /* ignore */ }
  }

  function watchMediaEl(el) {
    watchBoundaryEl(el);
    if (!el || watchedMediaEls.has(el) || typeof el.addEventListener !== 'function') return;
    watchedMediaEls.add(el);
    try {
      el.addEventListener('encrypted', handleEncrypted);
      el.addEventListener('waitingforkey', (e) => onWaitingForKey(e));
    } catch (e) { /* ignore */ }
  }

  function wrapPromiseCall(rec, invoke) {
    let ret;
    try {
      ret = invoke();
    } catch (e) {
      if (rec) { rec.ok = 0; rec.err = errName(e); }
      throw e;
    }
    if (ret && typeof ret.then === 'function') {
      ret.then(
        () => { if (rec) rec.ok = 1; },
        (e) => { if (rec) { rec.ok = 0; rec.err = errName(e); } }
      );
    } else if (rec) {
      rec.ok = 1;
    }
    return ret;
  }

  // Listen at document capture so encrypted and waitingforkey are observed even before the guard script runs.
  try {
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('encrypted', handleEncrypted, true);
      document.addEventListener('waitingforkey', (e) => {
        const a = getEl();
        if (a && e && e.target === a) onWaitingForKey(e);
      }, true);
    }
  } catch (e) { /* ignore */ }

  try {
    const navTarget = (typeof Navigator !== 'undefined' && Navigator.prototype && typeof Navigator.prototype.requestMediaKeySystemAccess === 'function')
      ? Navigator.prototype
      : (typeof navigator !== 'undefined' && typeof navigator.requestMediaKeySystemAccess === 'function' ? navigator : null);
    if (navTarget) {
      const origReqMksa = navTarget.requestMediaKeySystemAccess;
      navTarget.requestMediaKeySystemAccess = function requestMediaKeySystemAccess(keySystem) {
        let rec = null;
        try {
          const st = snapMediaShort();
          rec = {
            ts: tsStr(),
            op: 'reqMKSA',
            ks: typeof keySystem === 'string' ? keySystem.slice(0, 40) : 'none',
            t: st.t,
            rs: st.rs,
            ok: null,
            err: null,
          };
          pushKey(rec);
        } catch (e) { /* ignore */ }
        return wrapPromiseCall(rec, () => origReqMksa.apply(this, arguments));
      };
    }
  } catch (e) { /* ignore */ }

  try {
    if (typeof HTMLMediaElement !== 'undefined' && HTMLMediaElement.prototype && typeof HTMLMediaElement.prototype.setMediaKeys === 'function') {
      const origSetMk = HTMLMediaElement.prototype.setMediaKeys;
      HTMLMediaElement.prototype.setMediaKeys = function setMediaKeys(mediaKeys) {
        watchMediaEl(this);
        let rec = null;
        try {
          const st = snapMediaShort(this);
          rec = {
            ts: tsStr(),
            op: 'setMediaKeys',
            hasKeys: mediaKeys ? 1 : 0,
            t: st.t,
            rs: st.rs,
            ok: null,
            err: null,
          };
          pushKey(rec);
        } catch (e) { /* ignore */ }
        return wrapPromiseCall(rec, () => origSetMk.apply(this, arguments));
      };
    }
  } catch (e) { /* ignore */ }

  try {
    if (typeof MediaKeys !== 'undefined' && MediaKeys.prototype && typeof MediaKeys.prototype.createSession === 'function') {
      const origCreateSession = MediaKeys.prototype.createSession;
      MediaKeys.prototype.createSession = function createSession(sessionType) {
        let rec = null;
        try {
          const st = snapMediaShort();
          rec = {
            ts: tsStr(),
            sid: 0,
            op: 'createSession',
            stype: typeof sessionType === 'string' && sessionType ? sessionType.slice(0, 24) : 'temporary',
            t: st.t,
            rs: st.rs,
            ok: null,
            err: null,
          };
          pushKey(rec);
        } catch (e) { /* ignore */ }
        try {
          const s = origCreateSession.apply(this, arguments);
          const sid = watchSession(s);
          if (rec) { rec.sid = sid; rec.ok = 1; }
          return s;
        } catch (e) {
          if (rec) { rec.ok = 0; rec.err = errName(e); }
          throw e;
        }
      };
    }
  } catch (e) { /* ignore */ }

  try {
    if (typeof MediaKeySession !== 'undefined' && MediaKeySession.prototype) {
      const mksProto = MediaKeySession.prototype;
      if (typeof mksProto.generateRequest === 'function') {
        const origGenReq = mksProto.generateRequest;
        mksProto.generateRequest = function generateRequest(initDataType, initData) {
          let rec = null;
          try {
            const sid = watchSession(this);
            const st = snapMediaShort();
            const bytes = toBytes(initData);
            rec = {
              ts: tsStr(),
              sid,
              op: 'generateRequest',
              initType: typeof initDataType === 'string' ? initDataType.slice(0, 24) : 'none',
              len: bytes ? bytes.length : 0,
              hash: sha256Hex8(bytes),
              t: st.t,
              rs: st.rs,
              ok: null,
              err: null,
            };
            pushKey(rec);
          } catch (e) { /* ignore */ }
          return wrapPromiseCall(rec, () => origGenReq.apply(this, arguments));
        };
      }
      if (typeof mksProto.update === 'function') {
        const origUpdate = mksProto.update;
        mksProto.update = function update(response) {
          let rec = null;
          try {
            const sid = watchSession(this);
            const st = snapMediaShort();
            const bytes = toBytes(response);
            rec = {
              ts: tsStr(),
              sid,
              op: 'update',
              len: bytes ? bytes.length : 0,
              t: st.t,
              rs: st.rs,
              ok: null,
              err: null,
            };
            pushKey(rec);
          } catch (e) { /* ignore */ }
          return wrapPromiseCall(rec, () => origUpdate.apply(this, arguments));
        };
      }
      if (typeof mksProto.close === 'function') {
        const origClose = mksProto.close;
        mksProto.close = function close() {
          let rec = null;
          try {
            const sid = watchSession(this);
            const st = snapMediaShort();
            rec = { ts: tsStr(), sid, op: 'close', t: st.t, rs: st.rs, ok: null, err: null };
            pushKey(rec);
          } catch (e) { /* ignore */ }
          return wrapPromiseCall(rec, () => origClose.apply(this, arguments));
        };
      }
      if (typeof mksProto.remove === 'function') {
        const origRemoveKey = mksProto.remove;
        mksProto.remove = function remove() {
          let rec = null;
          try {
            const sid = watchSession(this);
            const st = snapMediaShort();
            rec = { ts: tsStr(), sid, op: 'remove', t: st.t, rs: st.rs, ok: null, err: null };
            pushKey(rec);
            triggerBoundary('eme-remove');
          } catch (e) { /* ignore */ }
          return wrapPromiseCall(rec, () => origRemoveKey.apply(this, arguments));
        };
      }
    }
  } catch (e) { /* ignore */ }

  function takeSample() {
    try {
      const a = getEl();
      if (!a) return;
      const rec = {
        ts: tsStr(),
        pnow: Math.round(performance.now()),
        t: Number.isFinite(a.currentTime) ? Number(a.currentTime.toFixed(3)) : null,
        rs: a.readyState,
        buf: fmtBuf(a.buffered),
        dec: typeof a.webkitAudioDecodedByteCount === 'number' ? a.webkitAudioDecodedByteCount : null,
      };
      samples.push(rec);
      if (samples.length > MAX_SAMPLES) samples.shift();
    } catch (e) { /* ignore */ }
  }

  function errSummaryTail() {
    try {
      const parts = [];
      for (const k in errNames) parts.push(`${k}=${errNames[k]}`);
      return ` errOp=a:${counts.errAppend},r:${counts.errRemove},x:${counts.errAbort} errName=${parts.length ? parts.join(',') : '-'}`;
    } catch (e) { return ''; }
  }

  function emitSummary() {
    try {
      const a = getEl();
      if (!a) return;
      const t = Number.isFinite(a.currentTime) ? a.currentTime.toFixed(2) : 'none';
      const rs = a.readyState;
      const buf = fmtBuf(a.buffered);
      const dec = typeof a.webkitAudioDecodedByteCount === 'number' ? a.webkitAudioDecodedByteCount : 'none';
      console.info(`[dogakey] diag-summary append=${counts.append} remove=${counts.remove} abort=${counts.abort} clamp=${counts.clamp} err=${counts.err} ksc=${counts.keyStatusChange} sb=${sbLog.length} samples=${samples.length} t=${t} rs=${rs} buf=${buf} dec=${dec} pnow=${Math.round(performance.now())}${errSummaryTail()}`);
    } catch (e) { /* ignore */ }
  }

  function fmtSbRec(r) {
    const detail = r.op === 'append'
      ? `sz=${r.sz}`
      : r.op === 'remove'
        ? `${r.start}..${r.end}${r.clampedEnd != null ? '->' + r.clampedEnd : ''}`
        : '';
    const mime = r.mime ? ` m=${r.mime}` : '';
    const err = r.err ? ` err=${r.err}` : '';
    return `${r.ts} ${r.op}${detail ? ' ' + detail : ''}${mime} t=${r.t} rs=${r.rs} buf=${r.buf}${err}`;
  }

  function fmtKeyRec(r) {
    const parts = [r.ts];
    if (r.sid) parts.push(`s${r.sid}`);
    parts.push(r.op);
    if (r.ks != null) parts.push(`ks=${r.ks}`);
    if (r.hasKeys != null) parts.push(`mk=${r.hasKeys}`);
    if (r.stype != null) parts.push(`stype=${r.stype}`);
    if (r.initType != null) parts.push(`type=${r.initType}`);
    if (r.mtype != null) parts.push(`mtype=${r.mtype}`);
    if (r.len != null) parts.push(`len=${r.len}`);
    if (r.hash != null) parts.push(`h=${r.hash}`);
    if (r.keys != null) parts.push(`keys=${r.keys}`);
    if (r.ok === 1) parts.push('ok');
    else if (r.ok === 0) parts.push(`err=${r.err || 'Error'}`);
    else if (r.ok === null && r.err === null) parts.push('pend');
    parts.push(`t=${r.t}`, `rs=${r.rs}`);
    return parts.join(' ');
  }

  function fmtSampleRec(s) {
    return `${s.ts} t=${s.t} pnow=${s.pnow} rs=${s.rs} buf=${s.buf} dec=${s.dec}`;
  }

  function dumpKey(reason) {
    try {
      const a = getEl();
      if (!a) return false;
      const t = Number.isFinite(a.currentTime) ? a.currentTime.toFixed(3) : 'none';
      const rs = a.readyState;
      console.info(`[dogakey] diag-key reason=${reason} t=${t} rs=${rs} eme=${keyLog.length} ksc=${counts.keyStatusChange}`);
      if (!keyLog.length) {
        console.info('[dogakey] diag-key eme [0/0] none');
        return true;
      }
      const KEY_CHUNK = 6;
      for (let i = 0; i < keyLog.length; i += KEY_CHUNK) {
        const part = keyLog.slice(i, i + KEY_CHUNK).map(fmtKeyRec).join(' | ');
        console.info(`[dogakey] diag-key eme [${i + 1}-${Math.min(i + KEY_CHUNK, keyLog.length)}/${keyLog.length}] ${part}`);
      }
      return true;
    } catch (e) { return false; }
  }

  function onWaitingForKey(ev) {
    try {
      if (ev && typeof ev === 'object') {
        if (seenWfkEv.has(ev)) return false;
        seenWfkEv.add(ev);
      }
      const a = getEl();
      if (!a) return false;
      if (!a.mediaKeys && keyLog.length === 0 && ev && ev.isTrusted === false) return false;
      const now = Date.now();
      if (now - lastWfkDump < WFK_COOLDOWN_MS) return false;
      lastWfkDump = now;
      dumpKey('waitingforkey');
      if (typeof setTimeout === 'function' && !wfkPending) {
        const startWall = now;
        const startT = Number.isFinite(a.currentTime) ? a.currentTime : 0;
        let done = false;
        let timer = null;
        const cleanup = () => {
          if (timer !== null && typeof clearTimeout === 'function') { clearTimeout(timer); timer = null; }
          if (typeof a.removeEventListener === 'function') {
            a.removeEventListener('playing', onPlaying);
            a.removeEventListener('timeupdate', onTimeUpdate);
          }
          wfkPending = null;
        };
        const finish = (resolved) => {
          if (done) return;
          done = true;
          cleanup();
          const t = Number.isFinite(a.currentTime) ? a.currentTime.toFixed(3) : 'none';
          const rs = a.readyState;
          if (resolved) {
            const elapsed = Math.max(0, Date.now() - startWall);
            console.info(`[dogakey] diag-key waitingforkey 풀림 ${elapsed} ms t=${t} rs=${rs}`);
          } else {
            console.info(`[dogakey] diag-key waitingforkey 안 풀림 t=${t} rs=${rs}`);
          }
        };
        const onPlaying = () => {
          if (!a.paused && !a.ended && a.readyState >= 3) finish(true);
        };
        const onTimeUpdate = () => {
          if (!a.paused && !a.ended && Number.isFinite(a.currentTime) && a.currentTime > startT + 0.02) finish(true);
        };
        if (typeof a.addEventListener === 'function') {
          a.addEventListener('playing', onPlaying);
          a.addEventListener('timeupdate', onTimeUpdate);
        }
        timer = setTimeout(() => finish(false), WFK_RESOLVE_MS);
        wfkPending = { finish };
      }
      return true;
    } catch (e) { return false; }
  }

  function dump(reason) {
    try {
      const a = getEl();
      if (!a) return false;
      const now = Date.now();
      if (reason === 'waiting') {
        if (!(a.readyState <= 2 && a.currentTime >= 1 && !a.paused && !a.seeking)) return false;
        if (now - lastWaitingDump < WAITING_COOLDOWN_MS) return false;
        lastWaitingDump = now;
      }
      takeSample();
      const t = Number.isFinite(a.currentTime) ? a.currentTime.toFixed(3) : 'none';
      const rs = a.readyState;
      const buf = fmtBuf(a.buffered);
      const dec = typeof a.webkitAudioDecodedByteCount === 'number' ? a.webkitAudioDecodedByteCount : 'none';
      console.info(`[dogakey] diag-dump reason=${reason} t=${t} rs=${rs} buf=${buf} dec=${dec} append=${counts.append} remove=${counts.remove} abort=${counts.abort} clamp=${counts.clamp} err=${counts.err} sb=${sbLog.length} samples=${samples.length}`);
      const SB_CHUNK = 10;
      for (let i = 0; i < sbLog.length; i += SB_CHUNK) {
        const part = sbLog.slice(i, i + SB_CHUNK).map(fmtSbRec).join(' | ');
        console.info(`[dogakey] diag-sb [${i + 1}-${Math.min(i + SB_CHUNK, sbLog.length)}/${sbLog.length}] ${part}`);
      }
      const SMP_CHUNK = 10;
      for (let i = 0; i < samples.length; i += SMP_CHUNK) {
        const part = samples.slice(i, i + SMP_CHUNK).map(fmtSampleRec).join(' | ');
        console.info(`[dogakey] diag-samples [${i + 1}-${Math.min(i + SMP_CHUNK, samples.length)}/${samples.length}] ${part}`);
      }
      if (reason === 'clock-frozen') dumpKey('clock-frozen');
      return true;
    } catch (e) { return false; }
  }

  function fmtBoundaryBuf(b) {
    if (!b) return { range: '-', n: 0 };
    try {
      const n = b.length | 0;
      if (n <= 0) return { range: '-', n: 0 };
      const s = b.start(0);
      const e = b.end(n - 1);
      const range = (Number.isFinite(s) && Number.isFinite(e))
        ? `${s.toFixed(0)}-${e.toFixed(0)}`
        : '-';
      return { range, n };
    } catch (e) {
      return { range: 'err', n: 0 };
    }
  }

  function snapBoundary(a, wall) {
    const t = Number.isFinite(a.currentTime) ? a.currentTime.toFixed(1) : 'n';
    const rs = typeof a.readyState === 'number' ? a.readyState : -1;
    const ns = typeof a.networkState === 'number' ? a.networkState : -1;
    const p = a.paused ? 1 : 0;
    const b = fmtBoundaryBuf(a.buffered);
    return { wall, str: `[${t},${rs},${ns},${p},${b.range},${b.n}]` };
  }

  function pushBoundaryEvent(label, wall) {
    const w = typeof wall === 'number' ? wall : Date.now();
    const rec = { wall: w, label };
    boundaryPreEv.push(rec);
    if (boundaryPreEv.length > BOUNDARY_PRE_EV_MAX) boundaryPreEv.shift();
    if (boundaryActive && w >= boundaryActive.startWall - BOUNDARY_PRE_MS && w <= boundaryActive.endWall) {
      boundaryActive.events.push(rec);
    }
  }

  function checkDurationJump(a, fromEvent) {
    try {
      const dur = a && typeof a.duration === 'number' && Number.isFinite(a.duration) ? a.duration : null;
      if (dur === null) return;
      const prev = boundaryLastDur;
      if (prev !== null && Math.abs(dur - prev) < 0.05) return;
      boundaryLastDur = dur;
      const jumped = prev !== null && Math.abs(dur - prev) >= BOUNDARY_DUR_JUMP_SEC;
      if (fromEvent || jumped) {
        const label = prev !== null ? `dur(${prev.toFixed(1)}->${dur.toFixed(1)})` : `dur(${dur.toFixed(1)})`;
        pushBoundaryEvent(label, Date.now());
      }
      if (jumped) triggerBoundary('dur-jump');
    } catch (e) { /* ignore */ }
  }

  function watchBoundaryEl(el) {
    if (!el || watchedBoundaryEls.has(el) || typeof el.addEventListener !== 'function') return;
    watchedBoundaryEls.add(el);
    try {
      if (typeof el.duration === 'number' && Number.isFinite(el.duration)) boundaryLastDur = el.duration;
      for (const evName of ['waiting', 'waitingforkey', 'stalled', 'playing']) {
        el.addEventListener(evName, () => {
          try {
            const a = getEl();
            if (a && el !== a) return;
            pushBoundaryEvent(evName, Date.now());
            if (boundaryActive && (evName === 'waiting' || evName === 'waitingforkey' || evName === 'stalled')) {
              boundaryActive.tuResumed = false;
              boundaryActive.tuBaseT = Number.isFinite(el.currentTime) ? el.currentTime : null;
            }
          } catch (e) { /* ignore */ }
        });
      }
      el.addEventListener('timeupdate', () => {
        try {
          const a = getEl();
          if (a && el !== a) return;
          if (!boundaryActive || boundaryActive.tuResumed) return;
          const now = Date.now();
          if (now < boundaryActive.startWall || now > boundaryActive.endWall) return;
          if (el.paused || el.ended || !Number.isFinite(el.currentTime)) return;
          const baseT = boundaryActive.tuBaseT;
          if (baseT === null || el.currentTime > baseT + 0.02 || el.currentTime < baseT - 1) {
            boundaryActive.tuResumed = true;
            pushBoundaryEvent(`timeupdate(${el.currentTime.toFixed(1)})`, now);
          }
        } catch (e) { /* ignore */ }
      });
      el.addEventListener('durationchange', () => {
        try {
          const a = getEl();
          if (a && el !== a) return;
          checkDurationJump(el, true);
        } catch (e) { /* ignore */ }
      });
    } catch (e) { /* ignore */ }
  }

  function watchBoundaryKit() {
    try {
      const mk = window.MusicKit && typeof window.MusicKit.getInstance === 'function' ? window.MusicKit.getInstance() : null;
      if (!mk || watchedBoundaryKits.has(mk) || typeof mk.addEventListener !== 'function') return;
      watchedBoundaryKits.add(mk);
      mk.addEventListener('nowPlayingItemDidChange', () => {
        try { triggerBoundary('track-change'); } catch (e) { /* ignore */ }
      });
    } catch (e) { /* ignore */ }
  }

  function formatBoundaryLines(cap) {
    const p1 = `[dogakey] diag-boundary start=${cap.startTs} trig=${cap.trig} samples=`;
    let line1 = p1;
    let idx = 0;
    while (idx < cap.samples.length) {
      const tok = cap.samples[idx].str;
      const sep = line1.length === p1.length ? '' : ' ';
      if (line1.length + sep.length + tok.length > BOUNDARY_MAX_LINE) break;
      line1 += sep + tok;
      idx++;
    }
    if (idx === 0) line1 = (p1 + 'none').slice(0, BOUNDARY_MAX_LINE);

    const sortedEv = cap.events.slice().sort((a, b) => a.wall - b.wall);
    const evTokens = sortedEv.map((ev) => {
      const rel = Math.round(ev.wall - cap.startWall);
      return `${rel >= 0 ? '+' : ''}${rel}:${ev.label}`;
    });
    const p2 = `[dogakey] diag-boundary-ev start=${cap.startTs} ev=[`;
    const evMax = 240;
    let evPart = '';
    for (let i = 0; i < evTokens.length; i++) {
      const sep = evPart ? ',' : '';
      if (evPart.length + sep.length + evTokens[i].length > evMax) {
        if (evPart.length + 3 <= evMax) evPart += ',..';
        break;
      }
      evPart += sep + evTokens[i];
    }
    let line2 = `${p2}${evPart || 'none'}]`;
    if (idx < cap.samples.length) {
      const s2Head = ' samples2=';
      if (line2.length + s2Head.length < BOUNDARY_MAX_LINE) {
        line2 += s2Head;
        let first = true;
        while (idx < cap.samples.length) {
          const tok = cap.samples[idx].str;
          const sep = first ? '' : ' ';
          if (line2.length + sep.length + tok.length > BOUNDARY_MAX_LINE) break;
          line2 += sep + tok;
          first = false;
          idx++;
        }
      }
    }
    return [line1.slice(0, BOUNDARY_MAX_LINE), line2.slice(0, BOUNDARY_MAX_LINE)];
  }

  function flushBoundary(cap) {
    if (!cap || cap.flushed) return;
    cap.flushed = true;
    if (cap.timer !== null && typeof clearTimeout === 'function') {
      clearTimeout(cap.timer);
      cap.timer = null;
    }
    if (boundaryActive === cap) boundaryActive = null;
    try {
      const day = new Date().toDateString();
      if (day !== boundaryDay) {
        boundaryDay = day;
        boundaryBytesToday = 0;
      }
      const lines = formatBoundaryLines(cap);
      const bytes = lines[0].length + lines[1].length + 64;
      if (boundaryBytesToday + bytes > BOUNDARY_DAILY_BYTE_LIMIT) return;
      boundaryBytesToday += bytes;
      console.info(lines[0]);
      console.info(lines[1]);
    } catch (e) { /* ignore */ }
  }

  function triggerBoundary(trig) {
    try {
      const a = getEl();
      if (!a) return;
      watchBoundaryEl(a);
      const now = Date.now();
      if (boundaryActive) return;
      const preSamples = boundaryPre.filter((s) => s.wall >= now - BOUNDARY_PRE_MS && s.wall <= now);
      const preEvents = boundaryPreEv.filter((e) => e.wall >= now - BOUNDARY_PRE_MS && e.wall <= now);
      const cap = {
        startWall: now,
        endWall: now + BOUNDARY_POST_MS,
        startTs: tsStr(),
        trig: String(trig || 'unknown').slice(0, 24),
        samples: preSamples.slice(),
        events: preEvents.slice(),
        tuResumed: false,
        tuBaseT: Number.isFinite(a.currentTime) ? a.currentTime : null,
        flushed: false,
        timer: null,
      };
      const lastS = cap.samples.length ? cap.samples[cap.samples.length - 1] : null;
      if (!lastS || now - lastS.wall >= 50) {
        cap.samples.push(snapBoundary(a, now));
      }
      boundaryActive = cap;
      if (typeof setTimeout === 'function') {
        cap.timer = setTimeout(() => flushBoundary(cap), BOUNDARY_POST_MS + 50);
      }
    } catch (e) { /* ignore */ }
  }

  function sampleBoundaryTick() {
    try {
      watchBoundaryKit();
      const a = getEl();
      if (!a) return;
      watchBoundaryEl(a);
      checkDurationJump(a, false);
      const now = Date.now();
      const snap = snapBoundary(a, now);
      boundaryPre.push(snap);
      if (boundaryPre.length > BOUNDARY_PRE_MAX) boundaryPre.shift();
      if (boundaryActive) {
        if (now <= boundaryActive.endWall) {
          const lastS = boundaryActive.samples.length ? boundaryActive.samples[boundaryActive.samples.length - 1] : null;
          if (!lastS || now - lastS.wall >= 50) {
            boundaryActive.samples.push(snap);
          }
        }
        if (now >= boundaryActive.endWall) {
          flushBoundary(boundaryActive);
        }
      }
    } catch (e) { /* ignore */ }
  }

  setInterval(takeSample, SAMPLE_MS);
  setInterval(emitSummary, SUMMARY_MS);
  setInterval(sampleBoundaryTick, BOUNDARY_SAMPLE_MS);

  window.__dogakeyDiag = { dump, dumpKey, onWaitingForKey, sbLog, keyLog, samples, counts, errNames, takeSample, emitSummary, sha256Hex8 };
})();
