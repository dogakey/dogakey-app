'use strict';
// Isolated Node tests (mocked DOM, virtual clock) for the page error dialog auto-close.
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
    dialogLogs: () => logs.filter((l) => l.includes('page-dialog')),
  };
}


function errDialog(h, buttons) {
  const dlg = h.makeEl('div', { role: 'alertdialog' });
  dlg.appendChild(h.makeEl('h2', {}, '오류가 발생했습니다'));
  dlg.appendChild(h.makeEl('p', {}, '문제가 발생했습니다. 페이지를 새로 고치고 다시 시도하십시오.'));
  const btns = buttons.map((t) => h.makeEl('button', {}, t));
  btns.forEach((b) => dlg.appendChild(b));
  return { dlg, btns };
}
// Advance virtual time in 1 s steps while the mock audio element keeps playing, so the guard's
// no-sound recovery never starts (it would wait on virtual timers and stall the test clock).
async function adv(h, ms) {
  const audio = h.sandbox.document.getElementById('apple-music-player');
  for (let left = ms; left > 0; left -= 1000) {
    const step = Math.min(1000, left);
    audio.currentTime += step / 1000;
    const mk = h.sandbox.MusicKit.getInstance();
    mk.currentPlaybackTime += step / 1000;
    await h.advance(step);
  }
}
const lines = (h, re) => h.logs.filter((l) => re.test(l));

async function run() {
  // 1. one button "승인" -> exactly one click after 3 s, none before; evidence line precedes it
  {
    const h = createHarness();
    let clicks = 0;
    const { dlg, btns } = errDialog(h, ['승인']);
    btns[0].click = () => { clicks++; };
    h.body.appendChild(dlg);
    await adv(h, 2900);
    assert.strictEqual(clicks, 0, 'no click before 3 s');
    await adv(h, 200);
    assert.strictEqual(clicks, 1, 'exactly one click');
    await adv(h, 30000);
    assert.strictEqual(clicks, 1, 'still one click');
    const ac = lines(h, /page-dialog autoclose ok=true playing=true/);
    assert.strictEqual(ac.length, 1, JSON.stringify(h.logs));
    assert.ok(h.logs.findIndex((l) => /page-dialog shown/.test(l)) < h.logs.findIndex((l) => /page-dialog autoclose ok/.test(l)));
    assert.strictEqual(h.counts.play, 0); assert.strictEqual(h.counts.reload, 0);
    console.log('PASS A1: single acknowledge button -> one click after 3 s, playback untouched');
  }
  // 2. two buttons / unknown label -> no click, skip logged
  {
    const h = createHarness();
    const { dlg } = errDialog(h, ['승인', '취소']);
    h.body.appendChild(dlg);
    await adv(h, 5000);
    assert.strictEqual(h.counts.btnClick, 0);
    assert.strictEqual(lines(h, /autoclose-skip reason=buttons-2/).length, 1);
    const h2 = createHarness();
    const d2 = errDialog(h2, ['로그아웃']);
    h2.body.appendChild(d2.dlg);
    await h2.advance(5000);
    assert.strictEqual(h2.counts.btnClick, 0);
    assert.strictEqual(lines(h2, /autoclose-skip reason=label/).length, 1);
    const h3 = createHarness();
    const d3 = errDialog(h3, []);
    h3.body.appendChild(d3.dlg);
    await h3.advance(5000);
    assert.strictEqual(h3.counts.btnClick, 0);
    assert.strictEqual(lines(h3, /autoclose-skip reason=buttons-0/).length, 1);
    console.log('PASS A2: ambiguous dialogs are left alone');
  }
  // 3. dialog gone before the delay -> no click
  {
    const h = createHarness();
    const { dlg } = errDialog(h, ['승인']);
    h.body.appendChild(dlg);
    await adv(h, 1000);
    h.body.removeChild(dlg);
    await adv(h, 5000);
    assert.strictEqual(h.counts.btnClick, 0);
    console.log('PASS A3: dialog already gone -> no click');
  }
  // 4. rate limit 3 per 10 min; re-appearance within 5 s of a click is not touched
  {
    const h = createHarness();
    let clicks = 0;
    for (let i = 0; i < 4; i++) {
      const { dlg, btns } = errDialog(h, ['승인']);
      btns[0].click = () => { clicks++; };
      h.body.appendChild(dlg);
      await adv(h, 3100);
      h.body.removeChild(dlg);
      await adv(h, 5200);
    }
    assert.strictEqual(clicks, 3, 'only 3 clicks within 10 min');
    assert.strictEqual(lines(h, /autoclose-skip reason=rate/).length, 1);
    console.log('PASS A4: rate limit 3 per window');
  }
  // 4b. dialog re-appearing within 5 s after a click is not touched again
  {
    const h = createHarness();
    let clicks = 0;
    const first = errDialog(h, ['승인']);
    first.btns[0].click = () => { clicks++; };
    h.body.appendChild(first.dlg);
    await adv(h, 3100);
    assert.strictEqual(clicks, 1);
    h.body.removeChild(first.dlg);
    await adv(h, 1000);
    const again = errDialog(h, ['승인']);
    again.btns[0].click = () => { clicks++; };
    h.body.appendChild(again.dlg);
    await adv(h, 4000);
    assert.strictEqual(clicks, 1, 'reappear within 5 s -> not touched');
    assert.strictEqual(lines(h, /autoclose-skip reason=recurred/).length, 1);
    console.log('PASS A4b: recurrence guard');
  }
  // 4c. the 10-minute window expires -> allowed again
  {
    const h = createHarness();
    let clicks = 0;
    for (let i = 0; i < 3; i++) {
      const { dlg, btns } = errDialog(h, ['승인']);
      btns[0].click = () => { clicks++; };
      h.body.appendChild(dlg);
      await adv(h, 3100);
      h.body.removeChild(dlg);
      await adv(h, 5200);
    }
    assert.strictEqual(clicks, 3);
    await adv(h, 11 * 60 * 1000);
    const { dlg, btns } = errDialog(h, ['승인']);
    btns[0].click = () => { clicks++; };
    h.body.appendChild(dlg);
    await adv(h, 3100);
    assert.strictEqual(clicks, 4, 'window expired -> allowed again');
    console.log('PASS A4c: rate window expiry');
  }
  // 8. same element hidden and re-shown inside the 3 s window -> one click, 3 s after the re-show
  {
    const h = createHarness();
    let clicks = 0;
    const { dlg, btns } = errDialog(h, ['승인']);
    btns[0].click = () => { clicks++; };
    h.body.appendChild(dlg);
    await adv(h, 1000);
    h.body.removeChild(dlg);
    await adv(h, 500);
    h.body.appendChild(dlg);
    await adv(h, 1600); // 3.1 s after first show, 1.6 s after re-show
    assert.strictEqual(clicks, 0, 'no early click from the stale timer');
    await adv(h, 2000);
    assert.strictEqual(clicks, 1, 'exactly one click after the full delay');
    await adv(h, 8000);
    assert.strictEqual(clicks, 1);
    console.log('PASS A8: stale timer cancelled, no early or double click');
  }
  // 9. disabled button is not clicked
  {
    const h = createHarness();
    const { dlg, btns } = errDialog(h, ['승인']);
    btns[0].setAttribute('aria-disabled', 'true');
    h.body.appendChild(dlg);
    await adv(h, 4000);
    assert.strictEqual(h.counts.btnClick, 0);
    assert.strictEqual(lines(h, /autoclose-skip reason=disabled-button/).length, 1);
    console.log('PASS A9: disabled button left alone');
  }
  // 10. dialog whose text changed to something else before the click is not touched
  {
    const h = createHarness();
    const { dlg } = errDialog(h, ['확인']);
    h.body.appendChild(dlg);
    await adv(h, 1000);
    dlg.children[0].textContent = '로그아웃하시겠습니까';
    dlg.children[1].textContent = '계속하시겠습니까';
    await adv(h, 3000);
    assert.strictEqual(h.counts.btnClick, 0, 'changed dialog not clicked');
    console.log('PASS A10: re-verified text before clicking');
  }
  // 11. stop watch cancels pending click
  {
    const h = createHarness();
    const { dlg } = errDialog(h, ['승인']);
    h.body.appendChild(dlg);
    await adv(h, 1000);
    h.sandbox.__dogakeyStop();
    await adv(h, 4000);
    assert.strictEqual(h.counts.btnClick, 0, 'no click after stop');
    console.log('PASS A11: __dogakeyStop cancels pending click');
  }
  // 5. kill switch
  {
    const h = createHarness();
    h.sandbox.__dogakeyNoAutoclose = true;
    const { dlg } = errDialog(h, ['승인']);
    h.body.appendChild(dlg);
    await adv(h, 10000);
    assert.strictEqual(h.counts.btnClick, 0);
    assert.strictEqual(lines(h, /autoclose/).length, 0, 'kill switch is silent');
    console.log('PASS A5: kill switch');
  }
  // 6. click throwing -> logged ok=false, watcher keeps working
  {
    const h = createHarness();
    const { dlg, btns } = errDialog(h, ['확인']);
    btns[0].click = () => { throw new Error('boom'); };
    h.body.appendChild(dlg);
    await adv(h, 4000);
    assert.strictEqual(lines(h, /autoclose ok=false/).length, 1);
    h.body.removeChild(dlg);
    assert.strictEqual(lines(h, /page-dialog gone/).length, 1);
    console.log('PASS A6: throwing click is contained');
  }
  // 7. source guard: autoclose block has no reload / play / location / remove / click-by-coordinates
  {
    const a = GUARD_SRC.indexOf('const AUTOCLOSE_DELAY_MS');
    const b = GUARD_SRC.indexOf('function checkDialogs()');
    const blockSrc = GUARD_SRC.slice(a, b);
    for (const bad of [/\.reload\s*\(/, /\.play\s*\(/, /location\./, /\.remove\s*\(/, /dispatchEvent/, /elementFromPoint/, /\.submit\s*\(/]) {
      assert.ok(!bad.test(blockSrc), 'forbidden call in autoclose block: ' + bad);
    }
    assert.strictEqual((blockSrc.match(/\.click\(\)/g) || []).length, 1, 'exactly one click call');
    console.log('PASS A7: autoclose block contains only one click() and no reload/play/remove');
  }
  console.log('ALL AUTOCLOSE TESTS PASSED');
}

run().catch((e) => { console.error(e); process.exit(1); });
