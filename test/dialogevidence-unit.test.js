'use strict';
// Isolated Node tests for page-dialog HTML capture, gone recovery summary, and main.js evidence persistence.
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const GUARD_SRC = fs.readFileSync(path.join(ROOT, 'src', 'guard', 'player-guard.js'), 'utf8');
const MAIN_SRC = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
const AUTHTRACE_SRC = fs.readFileSync(path.join(ROOT, 'src', 'guard', 'authtrace.js'), 'utf8');

function createGuardHarness() {
  let vnow = Date.parse('2026-12-07T01:05:00+09:00');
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
  const observers = [];
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; this.connected = false; }
    observe() { this.connected = true; observers.push(this); }
    disconnect() { this.connected = false; }
  }
  const notifyMutations = () => {
    for (const ob of observers) if (ob.connected) ob.cb([{ type: 'childList' }], ob);
  };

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
      get attributes() {
        return Array.from(attrMap.entries()).map(([name, value]) => ({ name, value }));
      },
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
      hasAttribute(k) { return attrMap.has(String(k).toLowerCase()); },
      appendChild(child) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        const setConn = (n, on) => { n.isConnected = on; for (const c of n.children) setConn(c, on); };
        setConn(child, this.isConnected);
        this.children.push(child);
        if (this.isConnected) notifyMutations();
        return child;
      },
      removeChild(child) {
        const i = this.children.indexOf(child);
        if (i >= 0) {
          this.children.splice(i, 1);
          child.parentNode = null;
          const setConn = (n, on) => { n.isConnected = on; for (const c of n.children) setConn(c, on); };
          setConn(child, false);
          if (this.isConnected) notifyMutations();
        }
        return child;
      },
      contains(target) {
        if (target === this) return true;
        return this.children.some((c) => c.contains(target));
      },
      closest() { return null; },
      querySelectorAll(sel) {
        const out = [];
        const parts = sel.split(',').map((s) => s.trim()).filter(Boolean);
        const matches = (node, p) => {
          if (p === '[role="alertdialog"]') return node.getAttribute('role') === 'alertdialog';
          if (p === '[role="dialog"]') return node.getAttribute('role') === 'dialog';
          if (p === 'dialog') return node.tagName === 'DIALOG';
          if (p === '[aria-modal="true"]') return node.getAttribute('aria-modal') === 'true';
          if (p === '[class*="modal"]') return /\b[\w-]*modal[\w-]*\b/i.test(node.className || '');
          if (p === '[class*="dialog"]') return /\b[\w-]*dialog[\w-]*\b/i.test(node.className || '');
          if (p === 'h1' || p === 'h2' || p === 'h3' || p === 'button') return node.tagName === p.toUpperCase();
          return false;
        };
        const walk = (node) => {
          for (const c of node.children) {
            if (parts.some((p) => matches(c, p))) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      },
    };
    return el;
  }

  const body = makeEl('body');
  body.isConnected = true;
  const documentElement = makeEl('html');
  documentElement.isConnected = true;
  documentElement.appendChild(body);
  const document = {
    documentElement,
    body,
    querySelectorAll: (sel) => documentElement.querySelectorAll(sel),
    createElement: (tag) => makeEl(tag),
    addEventListener() {},
  };

  const m = {
    isAuthorized: true,
    playbackState: 2,
    currentPlaybackTime: 10,
    currentPlaybackTimeRemaining: 100,
    repeatMode: 0,
    shuffleMode: 0,
    nowPlayingItem: { id: '1', title: 'Song', playParams: { catalogId: '1' } },
    queue: { position: 2, items: [{ id: '1', title: 'Song', playParams: { catalogId: '1' } }] },
    play: async () => {},
    addEventListener() {},
  };

  const sandbox = {
    Date: FDate, Math, JSON, Promise, Error, Set, Map, Array, Object, String, Number, Boolean, RegExp, URL,
    console: {
      info: (...a) => logs.push(a.join(' ')),
      warn: (...a) => logs.push(a.join(' ')),
      error: (...a) => logs.push(a.join(' ')),
    },
    localStorage,
    document,
    MutationObserver: FakeMutationObserver,
    location: { href: 'https://music.apple.com/kr/library', hostname: 'music.apple.com', host: 'music.apple.com', pathname: '/kr/library', origin: 'https://music.apple.com', reload: () => {} },
    navigator: { onLine: true },
    MusicKit: { getInstance: () => m },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    postMessage: () => {},
    setTimeout: (fn, ms = 0) => { const id = ++tid; timers.push({ id, at: vnow + ms, fn }); return id; },
    clearTimeout: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    setInterval: () => ++tid,
    clearInterval: () => {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(AUTHTRACE_SRC, sandbox);
  sandbox.__dogakeyAuthTrace.install();
  vm.runInContext(GUARD_SRC, sandbox);

  const fmtLocal = (ms) => {
    const d = new Date(ms);
    const z = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}`;
  };

  return {
    sandbox,
    body,
    makeEl,
    logs,
    localStorage,
    notifyMutations,
    advance: (ms) => { vnow += ms; },
    now: () => vnow,
    fmtLocal,
  };
}

function loadMainEvidenceFactory() {
  const sanitizeMatch = MAIN_SRC.match(/function sanitizeDiag\(s\) \{[\s\S]*?\n\}/);
  const factoryMatch = MAIN_SRC.match(/function createDialogEvidenceHandler\(dir, capturePage, writeLine, opts\) \{[\s\S]*?\n\}/);
  assert.ok(sanitizeMatch, 'sanitizeDiag found in main.js');
  assert.ok(factoryMatch, 'createDialogEvidenceHandler found in main.js');
  const ctx = { fs, path, Buffer, Date, JSON, Promise, Map, Set, Array, String, Number, Object, RegExp, Math };
  vm.createContext(ctx);
  vm.runInContext(`${sanitizeMatch[0]}\n${factoryMatch[0]}`, ctx);
  return ctx.createDialogEvidenceHandler;
}

async function run() {
  // 1. Page guard: HTML sanitization, single emission, 20000 cap, gone recovery summary
  {
    const h = createGuardHarness();
    const dlg = h.makeEl('div', {
      id: 'err-modal-1',
      role: 'alertdialog',
      class: 'amp-dialog modal-wrap',
      'aria-modal': 'true',
      'aria-label': '오류 창',
      style: 'color: red',
      'data-secret': 'leak-data-attr',
    });
    dlg.appendChild(h.makeEl('h2', { class: 'title', 'data-track': '123' }, '오류가 발생했습니다'));
    dlg.appendChild(h.makeEl('a', { href: 'https://apple.com/?token=SECRET', class: 'link' }, '자세히'));
    dlg.appendChild(h.makeEl('img', { src: 'https://apple.com/x.png?a=1', class: 'icon' }));
    dlg.appendChild(h.makeEl('input', { type: 'button', value: 'SECRET_VALUE', class: 'btn' }));
    dlg.appendChild(h.makeEl('p', {}, 'Token ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ABCDEFGH Bearer SECRET999'));
    h.body.appendChild(dlg);

    const htmlLogs = h.logs.filter((l) => l.startsWith('[dogakey] page-dialog-html '));
    const shownLogs = h.logs.filter((l) => l.startsWith('[dogakey] page-dialog shown '));
    assert.strictEqual(shownLogs.length, 1, 'Expected 1 shown log');
    assert.strictEqual(htmlLogs.length, 1, 'Expected 1 page-dialog-html log');

    // Mutate existing dialog -> must not emit duplicate page-dialog-html
    dlg.setAttribute('aria-hidden', 'false');
    h.notifyMutations();
    assert.strictEqual(h.logs.filter((l) => l.startsWith('[dogakey] page-dialog-html ')).length, 1, 'No duplicate html log on mutation');

    const payload = JSON.parse(htmlLogs[0].slice('[dogakey] page-dialog-html '.length));
    assert.ok(payload.html.includes('role="alertdialog"'), 'role kept');
    assert.ok(payload.html.includes('class="amp-dialog modal-wrap"'), 'class kept');
    assert.ok(payload.html.includes('id="err-modal-1"'), 'id kept');
    assert.ok(payload.html.includes('aria-modal="true"'), 'aria-* kept');
    assert.ok(payload.html.includes('type="button"'), 'type kept');
    assert.ok(!payload.html.includes('href='), 'href stripped');
    assert.ok(!payload.html.includes('src='), 'src stripped');
    assert.ok(!payload.html.includes('style='), 'style stripped');
    assert.ok(!payload.html.includes('data-secret'), 'data-* stripped');
    assert.ok(!payload.html.includes('data-track'), 'nested data-* stripped');
    assert.ok(!payload.html.includes('value='), 'value stripped');
    assert.ok(!payload.html.includes('SECRET999'), 'Bearer redacted');
    assert.ok(payload.html.includes('[LONG]'), '40+ char token masked as [LONG]');
    assert.ok(payload.html.length <= 20000, 'html length <= 20000');

    // Add recovery entries in K.log (1 stale 30s ago, 2 fresh within 20s)
    h.advance(3000);
    const tNow = h.now();
    h.localStorage.setItem('dogakey.log', JSON.stringify([
      `${h.fmtLocal(tNow - 30000)} recovery #1 (stale)`,
      `${h.fmtLocal(tNow - 8000)} fastfix step1 retry-song`,
      `${h.fmtLocal(tNow - 2000)} license retry 1 ok: playing`,
    ]));
    h.body.removeChild(dlg);
    const goneLogs = h.logs.filter((l) => l.includes('page-dialog gone'));
    assert.strictEqual(goneLogs.length, 1, 'Expected 1 gone log');
    assert.match(goneLogs[0], /^\[dogakey\] page-dialog gone after=3\.0s rec=2 last="license retry 1 ok: playing"$/);
    console.log('PASS U1: guard HTML sanitization, no-dup, [LONG] mask, and gone recovery summary');
  }

  // 2. Page guard: 20000 char hard cap
  {
    const h = createGuardHarness();
    const big = h.makeEl('div', { role: 'alertdialog' });
    big.appendChild(h.makeEl('h2', {}, '오류가 발생했습니다'));
    for (let i = 0; i < 400; i++) {
      big.appendChild(h.makeEl('p', { class: 'row-item-class-name-long' }, `Error item number ${i} short text`));
    }
    h.body.appendChild(big);
    const htmlLogs = h.logs.filter((l) => l.startsWith('[dogakey] page-dialog-html '));
    assert.strictEqual(htmlLogs.length, 1);
    const payload = JSON.parse(htmlLogs[0].slice('[dogakey] page-dialog-html '.length));
    assert.strictEqual(payload.html.length, 20000, 'Large dialog HTML must be capped at 20000 chars');
    console.log('PASS U2: 20000 char HTML cap verified');
  }

  // 3. Main.js evidence handler: HTML + PNG creation, 0600 mode, perDay=5, maxTotal=30, error resilience
  {
    const createHandler = loadMainEvidenceFactory();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dogakey-ev-unit-'));
    try {
      let fakeNow = Date.parse('2026-12-07T03:00:00+09:00');
      const mainLogs = [];
      const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
      const h = createHandler(
        tmpDir,
        async () => ({ toPNG: () => fakePng }),
        (line) => mainLogs.push(line),
        { perDay: 5, maxTotal: 30, nowFn: () => fakeNow }
      );

      h.onConsole('[dogakey] page-dialog shown title="오류가 발생했습니다" body="테스트" buttons="승인" state=2 idx=1 t=5.0');
      h.onConsole('[dogakey] page-dialog-html ' + JSON.stringify({ html: '<div role="alertdialog"><h2>오류가 발생했습니다</h2></div>' }));
      await new Promise((r) => setTimeout(r, 30));

      const files = fs.readdirSync(tmpDir).sort();
      assert.strictEqual(files.length, 2, 'Expected 1 html + 1 png, got: ' + JSON.stringify(files));
      const htmlFile = files.find((f) => f.endsWith('.html'));
      const pngFile = files.find((f) => f.endsWith('.png'));
      assert.ok(htmlFile && pngFile);
      assert.strictEqual(fs.statSync(path.join(tmpDir, htmlFile)).mode & 0o777, 0o600, 'HTML mode must be 0600');
      assert.strictEqual(fs.statSync(path.join(tmpDir, pngFile)).mode & 0o777, 0o600, 'PNG mode must be 0600');
      const htmlBody = fs.readFileSync(path.join(tmpDir, htmlFile), 'utf8');
      assert.ok(htmlBody.startsWith('<!-- dogakey page-dialog snapshot at 2026-12-07 03:00:00 | '), 'Header comment present');
      assert.ok(htmlBody.includes('page-dialog shown'), 'Header includes shown summary');
      assert.ok(mainLogs.some((l) => l.startsWith(`[guard] page-dialog-html saved=${htmlFile} bytes=`)), 'Short saved log line written');
      assert.ok(!mainLogs.some((l) => l.includes('<div role="alertdialog">')), 'Raw HTML must not be written to log');

      // Per-day 5 cap: push 6 more on the same day -> total 7 attempts -> only 5 pairs (10 files) remain
      for (let i = 1; i <= 6; i++) {
        fakeNow += 2000;
        h.onConsole(`[dogakey] page-dialog shown title="err${i}"`);
        h.onConsole('[dogakey] page-dialog-html ' + JSON.stringify({ html: `<div>err${i}</div>` }));
        await new Promise((r) => setTimeout(r, 20));
      }
      const sameDayFiles = fs.readdirSync(tmpDir).filter((f) => f.startsWith('dialog-20261207-'));
      assert.strictEqual(sameDayFiles.length, 10, 'Per-day cap 5 pairs = 10 files, got: ' + sameDayFiles.length);

      // Total 30 cap across multiple days: seed 24 old files (12 pairs across 3 prior days) -> total 34 -> prune keeps <= 30
      for (let d = 1; d <= 3; d++) {
        const dayStr = `2026120${d}`;
        for (let k = 1; k <= 4; k++) {
          const stem = `dialog-${dayStr}-01000${k}`;
          const tOld = new Date(Date.parse(`2026-12-0${d}T01:00:0${k}+09:00`) / 1000 * 1000);
          const hp = path.join(tmpDir, `${stem}.html`);
          const pp = path.join(tmpDir, `${stem}.png`);
          fs.writeFileSync(hp, 'old');
          fs.writeFileSync(pp, fakePng);
          fs.utimesSync(hp, tOld, tOld);
          fs.utimesSync(pp, tOld, tOld);
        }
      }
      fakeNow = Date.parse('2026-12-08T03:00:00+09:00');
      h.onConsole('[dogakey] page-dialog shown title="day8"');
      h.onConsole('[dogakey] page-dialog-html ' + JSON.stringify({ html: '<div>day8</div>' }));
      await new Promise((r) => setTimeout(r, 30));
      const allAfterPrune = fs.readdirSync(tmpDir).filter((f) => f.startsWith('dialog-'));
      assert.ok(allAfterPrune.length <= 30, 'Total dialog-* files must be <= 30, got: ' + allAfterPrune.length);
      assert.ok(!allAfterPrune.includes('dialog-20261201-010001.html'), 'Oldest file must be pruned');
      assert.ok(allAfterPrune.some((f) => f.startsWith('dialog-20261208-')), 'Newest file must be kept');

      // Error resilience: unwritable target (file path as directory) & failing capturePage
      const blocker = path.join(tmpDir, 'not-a-dir');
      fs.writeFileSync(blocker, 'block');
      const errLogs = [];
      const badH = createHandler(
        blocker,
        async () => { throw new Error('capture failed'); },
        (line) => errLogs.push(line)
      );
      badH.onConsole('[dogakey] page-dialog shown title="x"');
      badH.onConsole('[dogakey] page-dialog-html ' + JSON.stringify({ html: '<div>x</div>' }));
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(errLogs.some((l) => l.includes('page-dialog-html save-failed')), 'HTML save error logged without throwing');
      assert.ok(errLogs.some((l) => l.includes('page-dialog-png save-failed')), 'PNG save error logged without throwing');

      console.log('PASS U3: main.js HTML/PNG save, 0600 mode, perDay=5, maxTotal=30, and error resilience');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  console.log('ALL DIALOG EVIDENCE UNIT TESTS PASSED');
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
