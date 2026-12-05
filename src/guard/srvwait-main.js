'use strict';
// Main-process watcher and cookie-free probe for unresponsive Apple playback servers.
// 애플 재생 서버의 무응답을 main 프로세스에서 감지하고 쿠키·토큰 없이 재확인한다.
const http = require('http');
const https = require('https');

const TARGET_HOST_RE = /^play\.(itunes|music)\.apple\.com$/i;
const TARGET_PATH_RE = /\/MZPlay\.woa\/wa\/(acquireWebPlaybackLicense|widevineCert|webPlayback)(?:\/|$)/i;
const NET_ERR_RE = /^(?:net::)?(ERR_CONNECTION_TIMED_OUT|ERR_CONNECTION_RESET|ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED)$/;
const PROBE_REQ_RE = /^\[dogakey\] srv-wait probe-req id=(\d+)(?:\s+host=([\w.-]+))?/;
const PROBE_HOSTS = ['play.itunes.apple.com', 'play.music.apple.com'];
const PROBE_PATH = '/WebObjects/MZPlay.woa/wa/widevineCert';
const DEFAULT_PROBE_URL = `https://${PROBE_HOSTS[0]}${PROBE_PATH}`;
const DEFAULT_TIMEOUT_MS = 4000;

// Build a cookie-free probe URL for a known playback host so checks hit the failing server.
// 장애를 일으킨 재생 호스트로 쿠키 없는 확인 요청 주소를 만든다.
function probeUrlForHost(host) {
  const h = String(host || '').toLowerCase();
  if (!TARGET_HOST_RE.test(h)) return '';
  return `https://${h}${PROBE_PATH}`;
}

// Resolve probe target hosts: use the failing host when known, or both playback hosts otherwise.
// 원인 호스트를 알면 그 호스트만, 알 수 없으면 두 재생 호스트를 모두 확인 대상으로 정한다.
function resolveProbeHosts(host) {
  const h = String(host || '').toLowerCase();
  return TARGET_HOST_RE.test(h) ? [h] : PROBE_HOSTS.slice();
}

// Extract host and endpoint name only so query strings and tokens never cross to logs or renderer.
// 쿼리와 토큰이 로그나 렌더러로 넘어가지 않도록 호스트와 엔드포인트 이름만 추출한다.
function parseSrvWaitReq(rawUrl) {
  try {
    const u = new URL(String(rawUrl));
    if (!TARGET_HOST_RE.test(u.hostname)) return null;
    const m = TARGET_PATH_RE.exec(u.pathname);
    if (!m) return null;
    return { host: u.hostname.toLowerCase(), ep: m[1] };
  } catch (e) {
    return null;
  }
}

// Match network errors that indicate an unreachable or timed-out server rather than a local cancel.
// 로컬 취소가 아닌 서버 도달 불가·시간 초과 네트워크 오류만 판별한다.
function isSrvWaitNetError(err) {
  const m = NET_ERR_RE.exec(String(err || ''));
  return m ? m[1] : '';
}

// Send a single short GET without app cookies or tokens; 2xx-4xx means the server answered, 5xx or timeout keeps waiting.
// 앱 쿠키·토큰 없이 짧은 GET 1회를 보내고, 2xx~4xx면 응답으로, 5xx·시간 초과는 계속 대기로 판정한다.
function probeCert(opts) {
  const o = opts || {};
  const url = o.url || probeUrlForHost(o.host) || DEFAULT_PROBE_URL;
  const timeoutMs = typeof o.timeoutMs === 'number' && o.timeoutMs > 0 ? o.timeoutMs : DEFAULT_TIMEOUT_MS;
  const nowFn = typeof o.now === 'function' ? o.now : Date.now;
  const t0 = nowFn();

  return new Promise((resolve) => {
    let settled = false;
    const done = (ok, status, result) => {
      if (settled) return;
      settled = true;
      let host = '';
      try { host = new URL(url).hostname.toLowerCase(); } catch (e) { host = ''; }
      resolve({ ok, status, result, ms: Math.max(0, nowFn() - t0), host });
    };

    let parsed;
    try { parsed = new URL(url); } catch (e) { done(false, 0, 'err-invalid-url'); return; }
    const getter = typeof o.httpGet === 'function' ? o.httpGet : (parsed.protocol === 'http:' ? http.get : https.get);

    let req;
    let timer = null;
    const finish = (ok, status, result) => {
      if (timer) { clearTimeout(timer); timer = null; }
      done(ok, status, result);
    };

    try {
      req = getter(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
        const code = Number(res && res.statusCode) || 0;
        try { if (res && typeof res.resume === 'function') res.resume(); } catch (e) { /* ignore drain error */ }
        if (code >= 200 && code < 500) finish(true, code, `http-${code}`);
        else finish(false, code, code >= 500 ? `http-${code}` : 'err-status');
      });
    } catch (e) {
      finish(false, 0, 'err-request');
      return;
    }

    timer = setTimeout(() => {
      try { if (req && typeof req.destroy === 'function') req.destroy(); } catch (e) { /* ignore */ }
      finish(false, 0, 'timeout');
    }, timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();

    if (req && typeof req.on === 'function') {
      req.on('error', (e) => {
        const code = String((e && e.code) || 'network').replace(/[^\w.-]/g, '').slice(0, 32) || 'network';
        finish(false, 0, `err-${code}`);
      });
    }
  });
}

// Bridge main-process webRequest events and probe responses to the page guard without adding a preload script.
// 별도 preload 없이 main 프로세스의 webRequest 이벤트와 재확인 결과를 페이지 가드에 전달한다.
function attachSrvWaitMain(wc, opts) {
  const o = opts || {};
  const runProbe = typeof o.probe === 'function' ? o.probe : probeCert;
  let disposed = false;
  let probeInFlight = false;

  const pushToPage = (fnName, payload) => {
    if (disposed || !wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) return;
    const code = `if(typeof window.${fnName}==='function')window.${fnName}(${JSON.stringify(payload)});`;
    try { Promise.resolve(wc.executeJavaScript(code)).catch(() => {}); } catch (e) { /* page gone */ }
  };

  function onWebEvent(ev) {
    if (disposed || !ev) return;
    const target = parseSrvWaitReq(ev.url);
    if (!target) return;
    const payload = {
      type: ev.phase,
      id: ev.id != null ? String(ev.id) : '',
      host: target.host,
      ep: target.ep,
      at: typeof ev.at === 'number' ? ev.at : Date.now(),
    };
    if (ev.phase === 'done') {
      payload.status = Number(ev.status) || 0;
      payload.durMs = typeof ev.durMs === 'number' ? ev.durMs : 0;
    } else if (ev.phase === 'error') {
      payload.error = isSrvWaitNetError(ev.error) || String(ev.error || '').replace(/[^\w.:-]/g, '').slice(0, 40);
      payload.durMs = typeof ev.durMs === 'number' ? ev.durMs : 0;
    }
    pushToPage('__dogakeyOnServerNet', payload);
  }

  function onConsole(msg) {
    if (disposed || typeof msg !== 'string') return;
    const m = PROBE_REQ_RE.exec(msg);
    if (!m || probeInFlight) return;
    const id = Number(m[1]);
    const hosts = resolveProbeHosts(m[2]);
    probeInFlight = true;
    const runOne = (host) => Promise.resolve(
      runProbe(Object.assign({}, o.probeOpts, { url: probeUrlForHost(host), host }))
    ).then(
      (res) => Object.assign({ ok: false, status: 0, result: 'err-probe', ms: 0 }, res || {}, { host }),
      () => ({ ok: false, status: 0, result: 'err-probe', ms: 0, host })
    );
    Promise.all(hosts.map(runOne)).then((results) => {
      probeInFlight = false;
      if (disposed) return;
      if (results.length === 1) {
        pushToPage('__dogakeyOnServerProbe', Object.assign({ id }, results[0]));
        return;
      }
      const ok = results.every((r) => r.ok);
      const failed = results.find((r) => !r.ok);
      const status = ok ? (results[0].status || 200) : (failed ? failed.status : 0);
      const result = results.map((r) => r.result || 'err-probe').join(':');
      const ms = results.reduce((acc, r) => Math.max(acc, Number(r.ms) || 0), 0);
      pushToPage('__dogakeyOnServerProbe', { id, host: hosts.join(','), ok, status, result, ms });
    });
  }

  function dispose() {
    disposed = true;
  }

  return { onWebEvent, onConsole, dispose };
}

module.exports = {
  PROBE_HOSTS,
  PROBE_PATH,
  DEFAULT_PROBE_URL,
  DEFAULT_TIMEOUT_MS,
  probeUrlForHost,
  resolveProbeHosts,
  parseSrvWaitReq,
  isSrvWaitNetError,
  probeCert,
  attachSrvWaitMain,
};
