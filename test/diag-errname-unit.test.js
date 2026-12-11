'use strict';
// Unit tests for the per-operation / per-name error tally in src/guard/diag.js.
// Usage: node test/diag-errname-unit.test.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const DIAG_SRC = fs.readFileSync(path.join(__dirname, '..', 'src', 'guard', 'diag.js'), 'utf8');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('PASS', name);
}

function makeEnv() {
  const infoLogs = [];
  const ranges = [[0, 10]];
  const buffered = () => ({ length: 1, start: (i) => ranges[i][0], end: (i) => ranges[i][1] });
  const audio = {
    id: 'apple-music-player',
    currentSrc: 'blob:https://music.apple.com/abc',
    currentTime: 5.25,
    readyState: 4,
    webkitAudioDecodedByteCount: 1,
    get buffered() { return buffered(); },
  };
  class FakeSB {
    constructor() { this.updating = false; this.next = null; }
    get buffered() { return buffered(); }
    appendBuffer() { if (this.next && this.next.a) throw this.next.a; return 'ok-append'; }
    remove() { if (this.next && this.next.r) throw this.next.r; return 'ok-remove'; }
    abort() { if (this.next && this.next.x) throw this.next.x; return 'ok-abort'; }
  }
  const ctx = {
    Date,
    performance: { now: () => 1000 },
    SourceBuffer: FakeSB,
    document: { getElementById: (id) => (id === 'apple-music-player' ? audio : null), querySelectorAll: () => [audio] },
    console: { info: (...a) => infoLogs.push(a.join(' ')), warn() {}, error() {} },
    setInterval: () => 1,
    clearInterval: () => {},
    Number, String, Array, Object, Math, JSON, Error,
  };
  ctx.window = ctx;
  ctx.top = ctx;
  vm.createContext(ctx);
  vm.runInContext(DIAG_SRC, ctx);
  return { ctx, infoLogs, FakeSB, diag: ctx.window.__dogakeyDiag };
}

const named = (name, msg) => { const e = new Error(msg || name); e.name = name; return e; };
const sbErrLines = (logs) => logs.filter((l) => l.includes('diag-sb-err'));

test('per-op and per-name counters; original exception rethrown unchanged; err keeps counting', () => {
  const { infoLogs, FakeSB, diag } = makeEnv();
  const sb = new FakeSB();
  const eA = named('InvalidStateError', 'append while updating');
  const eR = named('QuotaExceededError', 'remove quota');
  const eX = named('TypeError', 'abort bad');
  sb.next = { a: eA, r: eR, x: eX };
  for (let i = 0; i < 3; i++) assert.throws(() => sb.appendBuffer(new Uint8Array(8)), (e) => e === eA);
  for (let i = 0; i < 2; i++) assert.throws(() => sb.remove(0, 5), (e) => e === eR);
  assert.throws(() => sb.abort(), (e) => e === eX);
  assert.strictEqual(diag.counts.err, 6);
  assert.strictEqual(diag.counts.errAppend, 3);
  assert.strictEqual(diag.counts.errRemove, 2);
  assert.strictEqual(diag.counts.errAbort, 1);
  assert.strictEqual(diag.errNames['append:InvalidStateError'], 3);
  assert.strictEqual(diag.errNames['remove:QuotaExceededError'], 2);
  assert.strictEqual(diag.errNames['abort:TypeError'], 1);
  diag.emitSummary();
  const line = infoLogs.find((l) => l.includes('diag-summary'));
  assert.ok(line.endsWith(' errOp=a:3,r:2,x:1 errName=append:InvalidStateError=3,remove:QuotaExceededError=2,abort:TypeError=1'), line);
  assert.ok(sbErrLines(infoLogs).some((l) => l.includes('op=r name=QuotaExceededError') && l.includes('clamped=')), 'remove detail has clamped=');
});

test('summary keeps the existing field order and only appends the new fields at the end', () => {
  const { infoLogs, diag } = makeEnv();
  diag.emitSummary();
  const line = infoLogs.find((l) => l.includes('diag-summary'));
  const m = /^\[dogakey\] diag-summary append=0 remove=0 abort=0 clamp=0 err=0 ksc=0 sb=0 samples=\d+ t=\S+ rs=\d+ buf=\S+ dec=\S+ pnow=\d+ errOp=a:0,r:0,x:0 errName=-$/.exec(line);
  assert.ok(m, 'format: ' + line);
});

test('only the first 5 details per op are logged; names beyond 16 fold into other', () => {
  const { infoLogs, FakeSB, diag } = makeEnv();
  const sb = new FakeSB();
  for (let i = 0; i < 9; i++) {
    sb.next = { a: named('InvalidStateError') };
    assert.throws(() => sb.appendBuffer(new Uint8Array(1)));
  }
  assert.strictEqual(sbErrLines(infoLogs).filter((l) => l.includes('op=a ')).length, 5);
  assert.strictEqual(diag.counts.errAppend, 9);
  for (let i = 0; i < 20; i++) {
    sb.next = { r: named('Err' + i) };
    assert.throws(() => sb.remove(0, 1));
  }
  const keys = Object.keys(diag.errNames);
  assert.ok(keys.includes('other'), 'other present');
  assert.strictEqual(keys.filter((k) => k !== 'other').length, 16);
  assert.strictEqual(diag.errNames.other, 5);
  assert.strictEqual(diag.counts.errRemove, 20);
});

test('hostile exception (throwing name/message getters) is rethrown as is and does not break the wrapper', () => {
  const { FakeSB, diag } = makeEnv();
  const sb = new FakeSB();
  const hostile = {};
  Object.defineProperty(hostile, 'name', { get() { throw new Error('name getter'); } });
  Object.defineProperty(hostile, 'message', { get() { throw new Error('message getter'); } });
  sb.next = { a: hostile, r: hostile };
  assert.throws(() => sb.appendBuffer(new Uint8Array(1)), (e) => e === hostile);
  assert.throws(() => sb.remove(0, 1), (e) => e === hostile);
  assert.strictEqual(diag.counts.err, 2);
  assert.strictEqual(diag.counts.errAppend, 1);
  assert.strictEqual(diag.counts.errRemove, 1);
  // a normal call afterwards still works
  sb.next = null;
  assert.strictEqual(sb.appendBuffer(new Uint8Array(1)), 'ok-append');
  assert.strictEqual(sb.remove(0, 1), 'ok-remove');
});

test('detail line failure (snapState/console throwing) does not replace the original exception', () => {
  const { ctx, FakeSB, diag } = makeEnv();
  const sb = new FakeSB();
  ctx.console.info = () => { throw new Error('console broken'); };
  const e0 = named('InvalidStateError');
  sb.next = { a: e0 };
  assert.throws(() => sb.appendBuffer(new Uint8Array(1)), (e) => e === e0);
  assert.strictEqual(diag.counts.errAppend, 1);
});

test('successful calls do not touch error counters', () => {
  const { FakeSB, diag } = makeEnv();
  const sb = new FakeSB();
  sb.appendBuffer(new Uint8Array(1));
  sb.remove(0, 1);
  sb.abort();
  assert.strictEqual(diag.counts.err, 0);
  assert.strictEqual(diag.counts.errAppend + diag.counts.errRemove + diag.counts.errAbort, 0);
  assert.deepStrictEqual(Object.keys(diag.errNames), []);
});

test('hostile call arguments (throwing byteLength / toString) do not replace the original exception', () => {
  const { FakeSB, diag } = makeEnv();
  const sb = new FakeSB();
  const e1 = named('TypeError');
  const badData = {}; Object.defineProperty(badData, 'byteLength', { get() { throw new Error('bl'); } });
  const badArg = { toString() { throw new Error('ts'); } };
  sb.next = { a: e1, r: e1 };
  assert.throws(() => sb.appendBuffer(badData), (e) => e === e1);
  assert.throws(() => sb.remove(badArg, badArg), (e) => e === e1);
  assert.strictEqual(diag.counts.errAppend, 1);
  assert.strictEqual(diag.counts.errRemove, 1);
});

console.log(`ALL ${passed} DIAG ERRNAME TESTS PASSED`);
