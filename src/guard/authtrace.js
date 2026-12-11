// Observation only: writes "[dogakey] auth-trace ..." console lines (main.js copies them into the dated log file) so
// the sign-in and token side of a playback failure can be read in order with one grep:
//   doc-start            the page document started (this script runs before any page script)
//   musickit-global      window.MusicKit first exists
//   musickit-instance    MusicKit.getInstance() first returns an instance (dev-tok: developer token present, exp)
//   authorized-first     isAuthorized first true, with ms since doc-start; later changes as "authorized a -> b"
//   user-tok             user token appeared, changed or went away (first 6 hex digits of its SHA-256 only)
//   mk-event             MusicKit authorization / playback state events (state names and numbers only)
//   http                 Apple responses with status >= 400: status, method, host+path (no query), body (200 chars)
// The one exception to "observation only": a 401 from an Apple host is passed on as {status, where} to
// window.__dogakeyOnAppleAuthFail when the player guard has set it; the guard owns any action.
// Token values, cookies and request headers are never put into a line. Event objects are never printed (the
// userTokenDidChange event carries the token). Response bodies have the page's current tokens, bearer values, JWTs
// and long token-like strings cut out before they are shortened. Nothing here changes what the page does: every
// hook calls the original first and swallows its own errors.
// Runs at document start in the page's main world; also loadable in Node for tests.
(function (g) {
  'use strict';

  const NAME = '__dogakeyAuthTrace';
  const APPLE_HOST = /(^|\.)(apple\.com|mzstatic\.com)$/i;
  const DEFAULTS = { fastPollMs: 250, slowPollMs: 1000, fastForMs: 120000, bodyChars: 200, httpPerMin: 30 };
  const KIT_EVENTS = ['authorizationStatusWillChange', 'authorizationStatusDidChange', 'userTokenDidChange', 'playbackStateDidChange', 'mediaPlaybackError', 'storefrontCountryCodeDidChange'];

  function install(opts) {
    if (g.__dogakeyAuthTraceOn) return { installed: false, reason: 'already_installed' };
    g.__dogakeyAuthTraceOn = true;
    const o = Object.assign({}, DEFAULTS, opts || {});
    const t0 = Date.now();
    const z = (n, w = 2) => String(n).padStart(w, '0');
    const clock = () => { const d = new Date(); return `${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}.${z(d.getMilliseconds(), 3)}`; };
    const since = () => `+${Date.now() - t0}ms at=${clock()}`;
    const out = (msg) => { try { console.info('[dogakey] auth-trace ' + msg); } catch (e) { /* console unavailable */ } };
    const word = (v, n = 40) => String(v == null ? '-' : v).replace(/[^\w.:-]/g, '').slice(0, n) || '-';

    // Current token strings, held only to cut them out of response bodies.
    let secrets = [];
    const clean = (s) => {
      let x = String(s == null ? '' : s).slice(0, 4000);
      for (const v of secrets) if (v && v.length >= 8) x = x.split(v).join('[REDACTED]');
      return x
        .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
        .replace(/\beyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]{6,}/g, '[JWT]')
        .replace(/[A-Za-z0-9+/_=-]{40,}/g, '[LONG]')
        .replace(/\s+/g, ' ')
        .trim();
    };
    async function hash6(v) {
      if (!v) return 'none';
      try {
        const d = await g.crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(v)));
        return Array.from(new Uint8Array(d)).slice(0, 3).map((b) => b.toString(16).padStart(2, '0')).join('');
      } catch (e) { return 'n/a'; }
    }
    // exp of the developer token (a JWT) as an ISO time; the token itself is not kept or printed.
    function jwtExp(tok) {
      try {
        const p = String(tok).split('.')[1];
        if (!p) return '-';
        const b = p.replace(/-/g, '+').replace(/_/g, '/');
        const exp = JSON.parse(g.atob(b + '='.repeat((4 - (b.length % 4)) % 4))).exp;
        return typeof exp === 'number' ? new Date(exp * 1000).toISOString() : '-';
      } catch (e) { return '-'; }
    }

    const page = () => { try { return (String(g.location.host) + String(g.location.pathname)).replace(/[^\w./:-]/g, '').slice(0, 200); } catch (e) { return '-'; } };
    out(`doc-start ${since()} url=${page()}`);

    // ---- failed Apple responses ------------------------------------------------------------------
    let httpN = 0, httpAt = 0, httpDropped = 0;
    function noteHttp(status, method, rawUrl, readBody) {
      if (!(status >= 400)) return;
      let u;
      try { u = new URL(String(rawUrl), g.location && g.location.href); } catch (e) { return; }
      if (!APPLE_HOST.test(u.hostname)) return;
      try {
        const netEv = { status, method: word(method, 10), where: `${u.host}${u.pathname}`.slice(0, 120), at: Date.now() };
        if (!Array.isArray(g.__dogakeyRecentHttpErrors)) g.__dogakeyRecentHttpErrors = [];
        g.__dogakeyRecentHttpErrors.push(netEv);
        if (g.__dogakeyRecentHttpErrors.length > 30) g.__dogakeyRecentHttpErrors.shift();
        if (typeof g.__dogakeyOnHttpNet === 'function') g.__dogakeyOnHttpNet(netEv);
      } catch (e) { /* signal only */ }
      // A 401 is handed to the player guard (if loaded) as status + host/path; the guard decides what to do.
      if (status === 401) {
        try { if (typeof g.__dogakeyOnAppleAuthFail === 'function') g.__dogakeyOnAppleAuthFail({ status, where: `${u.host}${u.pathname}`.slice(0, 200) }); } catch (e) { /* signal only */ }
      }
      const now = Date.now();
      if (now - httpAt > 60000) {
        if (httpDropped) out(`http ${httpDropped} more failed responses not logged in the last minute`);
        httpAt = now; httpN = 0; httpDropped = 0;
      }
      if (++httpN > o.httpPerMin) { httpDropped++; return; }
      const where = `${u.host}${u.pathname}`.slice(0, 200);
      const at = since();
      let p;
      try { p = Promise.resolve(readBody()); } catch (e) { p = Promise.resolve('[unreadable]'); }
      p.then((b) => b, () => '[unreadable]').then((b) => {
        out(`http ${status} ${word(method, 10)} ${where} ${at} body=${clean(b).slice(0, o.bodyChars) || '-'}`);
      });
    }
    try {
      if (typeof g.fetch === 'function') {
        const origFetch = g.fetch;
        g.fetch = function (input, init) {
          const p = origFetch.apply(this, arguments);
          try {
            const method = String((init && init.method) || (input && typeof input === 'object' && input.method) || 'GET').toUpperCase();
            const rawUrl = typeof input === 'string' ? input : (input && input.url) || String(input);
            // Registered before the caller's own then(), so the body is cloned before the page reads it.
            Promise.resolve(p).then((r) => {
              try { if (r && r.status >= 400) noteHttp(r.status, method, r.url || rawUrl, () => r.clone().text()); } catch (e) { /* observation only */ }
            }, () => {});
          } catch (e) { /* observation only */ }
          return p;
        };
      }
    } catch (e) { /* fetch not replaceable */ }
    try {
      const X = g.XMLHttpRequest;
      if (X && X.prototype && typeof X.prototype.open === 'function') {
        const origOpen = X.prototype.open;
        X.prototype.open = function (method, url) {
          try {
            this.__dogakeyReq = { method: String(method || 'GET').toUpperCase(), url: String(url) };
            if (!this.__dogakeyHooked) {
              this.__dogakeyHooked = true;
              const xhr = this;
              xhr.addEventListener('loadend', () => {
                try {
                  const r = xhr.__dogakeyReq;
                  if (!r || !(xhr.status >= 400)) return;
                  noteHttp(xhr.status, r.method, xhr.responseURL || r.url, () => (xhr.responseType === '' || xhr.responseType === 'text' ? xhr.responseText : `[${xhr.responseType}]`));
                } catch (e) { /* observation only */ }
              });
            }
          } catch (e) { /* observation only */ }
          return origOpen.apply(this, arguments);
        };
      }
    } catch (e) { /* XMLHttpRequest not replaceable */ }

    // ---- MusicKit and sign-in state --------------------------------------------------------------
    let kitSeen = false, inst = null, authFirst = false, lastAuth = null, lastTok, lastTokH = 'none', tokSeq = 0;
    const stateName = (MK, v) => {
      if (typeof v !== 'number') return '-';
      try { const P = MK && MK.PlaybackStates; if (P) for (const k of Object.keys(P)) if (P[k] === v && /^[A-Za-z]+$/.test(k)) return `${k}(${v})`; } catch (e) { /* no names */ }
      return String(v);
    };
    function describe(name, e, m, MK) {
      if (/^authorizationStatus/.test(name)) return `status=${typeof (e && e.authorizationStatus) === 'number' ? e.authorizationStatus : '-'} authorized=${m.isAuthorized === true}`;
      if (name === 'userTokenDidChange') return `utok=${m.musicUserToken ? 'present' : 'absent'}`;
      if (name === 'playbackStateDidChange') return `state=${stateName(MK, e && e.oldState)}->${stateName(MK, e && e.state)}`;
      if (name === 'mediaPlaybackError') return `code=${word(e && (e.errorCode || e.name))}`;
      if (name === 'storefrontCountryCodeDidChange') return `sf=${word(m.storefrontCountryCode, 5)}`;
      return '';
    }
    function hook(m, MK) {
      if (typeof m.addEventListener !== 'function') return;
      for (const name of KIT_EVENTS) {
        try {
          m.addEventListener(name, (e) => {
            try { out(`mk-event ${name} ${describe(name, e, m, MK)} ${since()}`); } catch (err) { /* observation only */ }
            if (name === 'userTokenDidChange' || name === 'authorizationStatusDidChange') { try { poll(); } catch (err) { /* observation only */ } }
          });
        } catch (e) { /* event not offered by this MusicKit */ }
      }
    }
    function poll() {
      let MK = null;
      try { MK = g.MusicKit || null; } catch (e) { MK = null; }
      if (MK && !kitSeen) { kitSeen = true; out(`musickit-global ${since()} version=${word(MK.version, 20)}`); }
      let m = null;
      if (MK && typeof MK.getInstance === 'function') { try { m = MK.getInstance() || null; } catch (e) { m = null; } }
      if (!m) return;
      let dev = null;
      try { dev = m.developerToken || null; } catch (e) { dev = null; }
      if (m !== inst) {
        inst = m;
        out(`musickit-instance ${since()} dev-tok=${dev ? 'present' : 'absent'} dev-exp=${dev ? jwtExp(dev) : '-'}`);
        hook(m, MK);
      }
      let a = null;
      try { a = m.isAuthorized === true; } catch (e) { a = null; }
      if (a !== lastAuth) {
        if (a === true && !authFirst) { authFirst = true; out(`authorized-first ${since()} elapsed=${Date.now() - t0}ms`); }
        else out(`authorized ${lastAuth === null ? 'start' : lastAuth} -> ${a} ${since()}`);
        lastAuth = a;
      }
      let t = null;
      try { t = m.musicUserToken || null; } catch (e) { t = null; }
      secrets = [t, dev].filter(Boolean);
      if (t !== lastTok) {
        const first = lastTok === undefined;
        lastTok = t;
        const seq = ++tokSeq, was = lastTokH, at = since();
        hash6(t).then((h) => {
          if (seq !== tokSeq) return;
          lastTokH = h;
          if (first && !t) out(`user-tok absent ${at}`);
          else out(`user-tok ${t ? 'present' : 'absent'} h=${h} was=${first ? '-' : was} ${at}`);
        });
      }
    }
    function loop() {
      try { poll(); } catch (e) { /* observation only */ }
      g.setTimeout(loop, Date.now() - t0 < o.fastForMs ? o.fastPollMs : o.slowPollMs);
    }
    loop();
    return { installed: true };
  }

  const api = { install };
  g[NAME] = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);
