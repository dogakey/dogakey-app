'use strict';
// Isolated Node tests (mocked DOM, MutationObserver, MusicKit, virtual clock) for page error dialog logging.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const GUARD_SRC = fs.readFileSync(path.join(ROOT, 'src', 'guard', 'player-guard.js'), 'utf8');
const AUTHTRACE_SRC = fs.readFileSync(path.join(ROOT, 'src', 'guard', 'authtrace.js'), 'utf8');

function createHarness() {
  let vnow = Date.parse('2026-12-07T01:05:00Z');
  const timers = [];
  let tid = 0;
  const store = new Map();
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  class FDate extends Date {
    constructor(...a) { if (a.length) super(...a); else super(vnow); }
    static now() { return vnow; }
  }

  const logs = [];
  const counts = { play: 0, reload: 0, btnClick: 0 };
  const observers = [];

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.connected = false;
    }
    observe(_target, _opts) {
      this.connected = true;
      observers.push(this);
    }
    disconnect() {
      this.connected = false;
    }
  }

  function notifyMutations() {
    for (const ob of observers) {
      if (ob.connected) ob.cb([{ type: 'childList' }], ob);
    }
  }

  function makeEl(tag, attrs = {}, text = '') {
    const attrMap = new Map();
    for (const [k, v] of Object.entries(attrs)) attrMap.set(String(k).toLowerCase(), String(v));
    const el = {
      nodeType: 1,
      tagName: String(tag || 'DIV').toUpperCase(),
      id: attrMap.get('id') || '',
      className: attrMap.get('class') || '',
      style: {},
      children: [],
      parentNode: null,
      isConnected: false,
      _text: text,
      get textContent() {
        if (this.children.length === 0) return this._text;
        return [this._text, ...this.children.map((c) => c.textContent)].filter(Boolean).join(' ');
      },
      set textContent(v) { this._text = String(v == null ? '' : v); },
      getAttribute(k) { return attrMap.has(String(k).toLowerCase()) ? attrMap.get(String(k).toLowerCase()) : null; },
      setAttribute(k, v) {
        const key = String(k).toLowerCase();
        attrMap.set(key, String(v));
        if (key === 'id') this.id = String(v);
        if (key === 'class') this.className = String(v);
      },
      removeAttribute(k) { attrMap.delete(String(k).toLowerCase()); },
      hasAttribute(k) { return attrMap.has(String(k).toLowerCase()); },
      appendChild(child) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        setConnected(child, this.isConnected);
        this.children.push(child);
        if (this.isConnected) notifyMutations();
        return child;
      },
      removeChild(child) {
        const i = this.children.indexOf(child);
        if (i >= 0) {
          this.children.splice(i, 1);
          child.parentNode = null;
          setConnected(child, false);
          if (this.isConnected) notifyMutations();
        }
        return child;
      },
      remove() {
        if (this.parentNode) this.parentNode.removeChild(this);
      },
      contains(target) {
        if (target === this) return true;
        return this.children.some((c) => c.contains(target));
      },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (matchesSimple(cur, sel)) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      querySelectorAll(sel) {
        const out = [];
        const parts = sel.split(',').map((s) => s.trim()).filter(Boolean);
        const walk = (node) => {
          for (const c of node.children) {
            if (parts.some((p) => matchesSimple(c, p))) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      },
      click() { counts.btnClick++; },
      addEventListener() {},
    };
    return el;
  }

  function setConnected(el, val) {
    el.isConnected = val;
    for (const c of el.children) setConnected(c, val);
  }

  function matchesSimple(el, sel) {
    if (sel === '[hidden]') return el.hasAttribute('hidden');
    if (sel === '[aria-hidden="true"]') return el.getAttribute('aria-hidden') === 'true';
    if (sel === '[role="alertdialog"]') return el.getAttribute('role') === 'alertdialog';
    if (sel === '[role="dialog"]') return el.getAttribute('role') === 'dialog';
    if (sel === 'dialog') return el.tagName === 'DIALOG';
    if (sel === '[aria-modal="true"]') return el.getAttribute('aria-modal') === 'true';
    if (sel === '[class*="modal"]') return /\b[\w-]*modal[\w-]*\b/i.test(el.className || '');
    if (sel === '[class*="dialog"]') return /\b[\w-]*dialog[\w-]*\b/i.test(el.className || '');
    if (sel === 'h1' || sel === 'h2' || sel === 'h3') return el.tagName === sel.toUpperCase();
    if (sel === '[role="heading"]') return el.getAttribute('role') === 'heading';
    if (sel === '.title') return /\btitle\b/.test(el.className || '');
    if (sel === '[class*="title"]') return /title/i.test(el.className || '');
    if (sel === '[class*="header"]') return /header/i.test(el.className || '');
    if (sel === 'button') return el.tagName === 'BUTTON';
    if (sel === '[role="button"]') return el.getAttribute('role') === 'button';
    if (sel === 'input[type="button"]') return el.tagName === 'INPUT' && el.getAttribute('type') === 'button';
    if (sel === 'input[type="submit"]') return el.tagName === 'INPUT' && el.getAttribute('type') === 'submit';
    return false;
  }

  const body = makeEl('body');
  const documentElement = makeEl('html');
  documentElement.isConnected = true;
  documentElement.appendChild(body);

  const audioEl = makeEl('audio', { id: 'apple-music-player' });
  audioEl.currentTime = 42.3;
  audioEl.readyState = 4;
  audioEl.networkState = 1;
  audioEl.paused = false;
  audioEl.buffered = { length: 1, start: () => 0, end: () => 120 };
  audioEl.currentSrc = 'blob:https://music.apple.com/mock';
  body.appendChild(audioEl);

  const document = {
    documentElement,
    body,
    getElementById(id) {
      const walk = (n) => {
        if (n.id === id) return n;
        for (const c of n.children) {
          const found = walk(c);
          if (found) return found;
        }
        return null;
      };
      return walk(documentElement);
    },
    querySelectorAll(sel) {
      return documentElement.querySelectorAll(sel);
    },
    createElement(tag) { return makeEl(tag); },
    addEventListener() {},
  };

  const m = {
    isAuthorized: true,
    playbackState: 2,
    currentPlaybackTime: 42.3,
    currentPlaybackTimeRemaining: 150,
    repeatMode: 2,
    shuffleMode: 0,
    nowPlayingItem: { id: '1001', title: 'Test Song', playParams: { catalogId: '1001' } },
    queue: { position: 7, items: [{ id: '1001', title: 'Test Song', playParams: { catalogId: '1001' } }] },
    play: async () => { counts.play++; },
    addEventListener() {},
  };

  const sandbox = {
    Date: FDate,
    Math,
    JSON,
    Promise,
    Error,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    URL,
    console: {
      info: (...a) => logs.push(a.join(' ')),
      warn: (...a) => logs.push(a.join(' ')),
      error: (...a) => logs.push(a.join(' ')),
    },
    localStorage,
    document,
    MutationObserver: FakeMutationObserver,
    location: {
      href: 'https://music.apple.com/kr/library/playlist/p.Test',
      hostname: 'music.apple.com',
      host: 'music.apple.com',
      pathname: '/kr/library/playlist/p.Test',
      origin: 'https://music.apple.com',
      reload: () => { counts.reload++; },
    },
    navigator: { onLine: true },
    MusicKit: { getInstance: () => m },
    getComputedStyle: (el) => ({
      display: (el.style && el.style.display) || 'block',
      visibility: (el.style && el.style.visibility) || 'visible',
      opacity: (el.style && el.style.opacity) || '1',
    }),
    postMessage: () => {},
    setTimeout: (fn, ms = 0) => {
      const id = ++tid;
      timers.push({ id, at: vnow + ms, every: null, fn });
      return id;
    },
    clearTimeout: (id) => {
      const i = timers.findIndex((t) => t.id === id);
      if (i >= 0) timers.splice(i, 1);
    },
    setInterval: (fn, ms) => {
      const id = ++tid;
      timers.push({ id, at: vnow + ms, every: ms, fn });
      return id;
    },
    clearInterval: (id) => {
      const i = timers.findIndex((t) => t.id === id);
      if (i >= 0) timers.splice(i, 1);
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;

  const advance = async (ms) => {
    vnow += ms;
    for (let guard = 0; guard < 100; guard++) {
      timers.sort((a, b) => a.at - b.at);
      const next = timers.find((t) => t.at <= vnow);
      if (!next) break;
      const idx = timers.indexOf(next);
      if (next.every != null) next.at += next.every;
      else timers.splice(idx, 1);
      await next.fn();
    }
  };

  vm.createContext(sandbox);
  vm.runInContext(AUTHTRACE_SRC, sandbox);
  sandbox.__dogakeyAuthTrace.install();
  vm.runInContext(GUARD_SRC, sandbox);

  return {
    sandbox,
    body,
    makeEl,
    logs,
    counts,
    advance,
    notifyMutations,
    dialogLogs: () => logs.filter((l) => l.includes('page-dialog') && !l.includes('page-dialog-html')),
  };
}

async function run() {
  // 1. alertdialog + error text -> shown 1 line, re-insert no duplicate, remove -> gone 1 line
  {
    const h = createHarness();
    h.sandbox.__dogakeyNoAutoclose = true;
    h.sandbox.__dogakeyOnHttpNet({ status: 503, method: 'POST', where: 'play.music.apple.com/WebObjects/MZPlay.woa/wa/webPlayback', at: h.sandbox.Date.now() - 3000 });

    const dlg = h.makeEl('div', { role: 'alertdialog' });
    dlg.appendChild(h.makeEl('h2', {}, '오류가 발생했습니다'));
    dlg.appendChild(h.makeEl('p', {}, '문제가 발생했습니다. 페이지를 새로 고치고 다시 시도하십시오.'));
    dlg.appendChild(h.makeEl('button', {}, '승인'));
    h.body.appendChild(dlg);

    let dlogs = h.dialogLogs();
    assert.strictEqual(dlogs.length, 1, 'Expected exactly 1 shown log, got: ' + JSON.stringify(dlogs));
    assert.match(dlogs[0], /\[dogakey\] page-dialog shown /);
    assert.match(dlogs[0], /title="오류가 발생했습니다"/);
    assert.match(dlogs[0], /buttons="승인"/);
    assert.match(dlogs[0], /state=2 idx=7 t=42\.3/);
    assert.match(dlogs[0], /net="503 POST play\.music\.apple\.com\/WebObjects\/MZPlay\.woa\/wa\/webPlayback \(3s ago\)"/);

    // Re-insert / mutate same dialog -> no duplicate
    h.body.removeChild(dlg);
    // Simulate re-insertion inside same observer batch or attribute change on existing dialog
    h.body.appendChild(dlg); // Note: removeChild already triggered gone; let's test same-el mutation & duplicate wrapper
    const beforeLen = h.dialogLogs().length;
    dlg.setAttribute('aria-modal', 'true');
    h.notifyMutations();
    assert.strictEqual(h.dialogLogs().length, beforeLen, 'Attribute mutation on active dialog must not duplicate shown');

    // Duplicate dialog with same content while active -> no duplicate
    const dup = h.makeEl('div', { role: 'alertdialog' });
    dup.appendChild(h.makeEl('h2', {}, '오류가 발생했습니다'));
    dup.appendChild(h.makeEl('p', {}, '문제가 발생했습니다. 페이지를 새로 고치고 다시 시도하십시오.'));
    dup.appendChild(h.makeEl('button', {}, '승인'));
    h.body.appendChild(dup);
    assert.strictEqual(h.dialogLogs().length, beforeLen, 'Duplicate active dialog must not emit extra shown');

    await h.advance(4500);
    h.body.removeChild(dup);
    h.body.removeChild(dlg);

    dlogs = h.dialogLogs();
    const goneLogs = dlogs.filter((l) => l.includes('page-dialog gone'));
    assert.strictEqual(goneLogs.length, 2, 'Two cycles should produce 2 gone logs: ' + JSON.stringify(dlogs));
    assert.match(goneLogs[1], /page-dialog gone after=4\.5s/);
    assert.strictEqual(h.counts.play, 0, 'Must never call play()');
    assert.strictEqual(h.counts.reload, 0, 'Must never call reload()');
    assert.strictEqual(h.counts.btnClick, 0, 'Must never click dialog buttons');
    console.log('PASS T1: alertdialog shown/no-dup/gone + recent 5xx summary + no action');
  }

  // 2. Unrelated modal ("로그아웃하시겠습니까") and plain text must not be logged
  {
    const h = createHarness();
    const unrelated = h.makeEl('div', { role: 'dialog' });
    unrelated.appendChild(h.makeEl('h2', {}, '로그아웃하시겠습니까'));
    unrelated.appendChild(h.makeEl('button', {}, '취소'));
    unrelated.appendChild(h.makeEl('button', {}, '로그아웃'));
    h.body.appendChild(unrelated);

    const plain = h.makeEl('div', { class: 'song-title' }, '오류가 발생했습니다');
    h.body.appendChild(plain);

    const hiddenDlg = h.makeEl('div', { role: 'alertdialog', hidden: '' }, 'An error occurred');
    h.body.appendChild(hiddenDlg);

    assert.strictEqual(h.dialogLogs().length, 0, 'Unrelated modal, plain text, and hidden dialog must not be logged: ' + JSON.stringify(h.dialogLogs()));
    console.log('PASS T2: unrelated modal, plain text, and hidden dialog ignored');
  }

  // 3. English variants + token redaction + 20s net window cutoff
  {
    const h = createHarness();
    // Stale 25s old 500 error should NOT appear
    h.sandbox.__dogakeyOnHttpNet({ status: 500, method: 'GET', where: 'play.itunes.apple.com/old', at: h.sandbox.Date.now() - 25000 });
    // Fresh 10s old 404 error SHOULD appear
    h.sandbox.__dogakeyOnHttpNet({ status: 404, method: 'GET', where: 'amp-api.music.apple.com/v1/test', at: h.sandbox.Date.now() - 10000 });

    const dlg = h.makeEl('div', { class: 'action-modal' });
    dlg.appendChild(h.makeEl('h3', {}, 'There was a problem'));
    dlg.appendChild(h.makeEl('p', {}, 'An error occurred Bearer SECRET_ABC1234567890 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.sig1234567890'));
    h.body.appendChild(dlg);

    const dlogs = h.dialogLogs();
    assert.strictEqual(dlogs.length, 1);
    assert.ok(!dlogs[0].includes('SECRET_ABC'), 'Bearer secret must be redacted');
    assert.ok(!dlogs[0].includes('eyJhbGci'), 'JWT must be redacted');
    assert.match(dlogs[0], /404 GET amp-api\.music\.apple\.com\/v1\/test \(10s ago\)/);
    assert.ok(!dlogs[0].includes('play.itunes.apple.com/old'), 'Errors older than 20s must be excluded');
    console.log('PASS T3: English error text, secret redaction, and 20s net window');
  }

  console.log('ALL DIALOGLOG UNIT TESTS PASSED');
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
