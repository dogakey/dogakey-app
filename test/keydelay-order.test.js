// Run with: node --test test/keydelay-order.test.js
// The delayed close must not start before the same session's delayed remove has finished, as without the delay.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const kd = require('../src/guard/keydelay.js');

class Sess {
  constructor() { this.sessionId = 'probe0001'; this.state = 'open'; this.events = []; }
  remove() {
    this.events.push('remove-start'); this.state = 'removing';
    return new Promise((r) => setTimeout(() => { this.state = 'removed'; this.events.push('remove-done'); r(); }, 30));
  }
  close() { this.events.push('close-start(state=' + this.state + ')'); return Promise.resolve(); }
}
class SlowRejectSess extends Sess {
  remove() {
    this.events.push('remove-start');
    return new Promise((_r, j) => setTimeout(() => { this.events.push('remove-done'); j(new Error('remove failed')); }, 30));
  }
}
class ThrowSess extends Sess {
  remove() { this.events.push('remove-start'); this.events.push('remove-done'); throw new Error('sync throw'); }
}

async function flow(mode, Cls = Sess, opts = {}) {
  const s = new Cls();
  const origLog = console.info; console.info = () => {};
  try {
    if (mode) kd.install(Object.assign({ delayMs: 50, mode, _targetProto: Cls.prototype }, opts));
    // MusicKit's order: close after remove has resolved.
    try { await s.remove(); } catch (e) { /* rejected remove */ }
    await s.close();
    await new Promise((r) => setTimeout(r, 250));
  } finally { if (mode) kd.uninstall(); console.info = origLog; }
  return s.events;
}
const before = (ev, a, b) => ev.findIndex((x) => x.startsWith(a)) < ev.findIndex((x) => x.startsWith(b));

test('order: remove-done before close-start in original, immediate and deferred', async () => {
  const orig = await flow(null);
  const imm = await flow('immediate');
  const def = await flow('deferred');
  console.log('original :', orig.join(' | '));
  console.log('immediate:', imm.join(' | '));
  console.log('deferred :', def.join(' | '));
  for (const ev of [orig, imm, def]) {
    assert.ok(ev.includes('remove-done') && ev.some((x) => x.startsWith('close-start')), ev.join(','));
    assert.ok(before(ev, 'remove-done', 'close-start'), 'remove-done before close-start: ' + ev.join(','));
  }
  assert.deepEqual(imm, orig, 'immediate gives the original order');
  assert.deepEqual(def, orig, 'deferred gives the original order');
});

test('order: close still runs after a remove that rejects or throws', async () => {
  for (const Cls of [SlowRejectSess, ThrowSess]) {
    for (const mode of ['immediate', 'deferred']) {
      const ev = await flow(mode, Cls);
      assert.ok(before(ev, 'remove-done', 'close-start'), Cls.name + ' ' + mode + ': ' + ev.join(','));
    }
  }
});

test('order: maxPending flush of the close alone still waits for the remove', async () => {
  // maxPending 1: queuing the close pushes the remove out at once; the close keeps waiting for the native remove.
  const ev = await flow('immediate', Sess, { maxPending: 1, delayMs: 5 });
  assert.ok(before(ev, 'remove-done', 'close-start'), ev.join(','));
});

test('default maxPending is 6', () => {
  const lines = []; const origLog = console.info; console.info = (m) => lines.push(m);
  try { kd.install({ _targetProto: Sess.prototype }); } finally { kd.uninstall(); console.info = origLog; }
  assert.ok(lines.some((l) => /keydelay installed delayMs=20000 mode=immediate maxPending=6/.test(l)), lines.join(' / '));
});
