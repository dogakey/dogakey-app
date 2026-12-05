// Run with: node --test dogakey-keydelay.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const keydelay = require('../src/guard/keydelay.js');

function createFakeClock() {
  let now = 1000;
  let nextId = 1;
  const timers = new Map();

  return {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
    advance: (ms) => {
      const target = now + ms;
      while (true) {
        let earliest = null;
        for (const [id, t] of timers.entries()) {
          if (t.at <= target && (!earliest || t.at < earliest.t.at)) {
            earliest = { id, t };
          }
        }
        if (!earliest) break;
        now = earliest.t.at;
        timers.delete(earliest.id);
        earliest.t.fn();
      }
      now = target;
    },
  };
}

function createFakeEnv() {
  const calls = [];
  const listeners = new Map();

  class FakeMediaKeySession {
    constructor(sid) {
      this.sessionId = sid;
    }
    close() {
      calls.push({ op: 'close', sid: this.sessionId });
      return Promise.resolve('closed:' + this.sessionId);
    }
    remove() {
      calls.push({ op: 'remove', sid: this.sessionId });
      return Promise.resolve('removed:' + this.sessionId);
    }
  }

  return {
    FakeMediaKeySession,
    calls,
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
    },
    removeEventListener: (ev, fn) => {
      if (listeners.has(ev)) listeners.get(ev).delete(fn);
    },
    dispatchEvent: (ev) => {
      for (const fn of listeners.get(ev) || []) fn();
    },
  };
}

test('① 4초 전에는 실제 close 미호출, ② 4초 뒤 호출', async () => {
  const clock = createFakeClock();
  const env = createFakeEnv();

  keydelay.install({
    enabled: true,
    delayMs: 4000,
    mode: 'immediate',
    _targetProto: env.FakeMediaKeySession.prototype,
    _setTimeout: clock.setTimeout,
    _clearTimeout: clock.clearTimeout,
    _now: clock.now,
    _addEventListener: env.addEventListener,
    _removeEventListener: env.removeEventListener,
  });

  const s1 = new env.FakeMediaKeySession('aaaaaaaa11111111');
  await s1.close();

  clock.advance(3999);
  assert.equal(env.calls.length, 0);

  clock.advance(1);
  assert.equal(env.calls.length, 1);
  assert.deepEqual(env.calls[0], { op: 'close', sid: 'aaaaaaaa11111111' });

  keydelay.uninstall();
});

test('③ maxPending 초과 시 가장 오래된 항목 즉시 실행 + remove→close 순서 및 중복 close 제거', async () => {
  const clock = createFakeClock();
  const env = createFakeEnv();

  keydelay.install({
    enabled: true,
    delayMs: 4000,
    mode: 'immediate',
    maxPending: 3,
    _targetProto: env.FakeMediaKeySession.prototype,
    _setTimeout: clock.setTimeout,
    _clearTimeout: clock.clearTimeout,
    _now: clock.now,
    _addEventListener: env.addEventListener,
    _removeEventListener: env.removeEventListener,
  });

  const s1 = new env.FakeMediaKeySession('11111111aaaa');
  const s2 = new env.FakeMediaKeySession('22222222bbbb');
  const s3 = new env.FakeMediaKeySession('33333333cccc');

  await s1.remove();
  await s1.close();
  await s1.close();
  await s2.close();
  assert.equal(env.calls.length, 0);

  await s3.close();
  assert.equal(env.calls.length, 1);
  assert.deepEqual(env.calls[0], { op: 'remove', sid: '11111111aaaa' });

  // s1's close waits until the native remove promise has settled; let it settle (a few microtasks) first.
  await new Promise((r) => setImmediate(r));
  clock.advance(4000);
  assert.deepEqual(env.calls, [
    { op: 'remove', sid: '11111111aaaa' },
    { op: 'close', sid: '11111111aaaa' },
    { op: 'close', sid: '22222222bbbb' },
    { op: 'close', sid: '33333333cccc' },
  ]);

  keydelay.uninstall();
});

test('④ immediate 모드는 즉시 resolve, ⑤ deferred 모드는 지연 후 resolve', async () => {
  const clock = createFakeClock();
  const env = createFakeEnv();

  keydelay.install({
    enabled: true,
    delayMs: 4000,
    mode: 'immediate',
    _targetProto: env.FakeMediaKeySession.prototype,
    _setTimeout: clock.setTimeout,
    _clearTimeout: clock.clearTimeout,
    _now: clock.now,
  });
  const s1 = new env.FakeMediaKeySession('imm00001');
  let immResolved = false;
  await s1.close().then(() => {
    immResolved = true;
  });
  assert.equal(immResolved, true);
  assert.equal(env.calls.length, 0);
  keydelay.uninstall();

  env.calls.length = 0;
  keydelay.install({
    enabled: true,
    delayMs: 4000,
    mode: 'deferred',
    _targetProto: env.FakeMediaKeySession.prototype,
    _setTimeout: clock.setTimeout,
    _clearTimeout: clock.clearTimeout,
    _now: clock.now,
  });
  const s2 = new env.FakeMediaKeySession('def00002');
  let defResult = null;
  const p = s2.close().then((val) => {
    defResult = val;
  });

  await Promise.resolve();
  assert.equal(defResult, null);
  assert.equal(env.calls.length, 0);

  clock.advance(4000);
  await p;
  assert.equal(defResult, 'closed:def00002');
  assert.equal(env.calls.length, 1);

  keydelay.uninstall();
});

test('⑥ uninstall 후 원복, ⑦ 이중 install 방지, enabled=false 미설치, pagehide flush', async () => {
  const clock = createFakeClock();
  const env = createFakeEnv();
  const origClose = env.FakeMediaKeySession.prototype.close;

  const resOff = keydelay.install({
    enabled: false,
    _targetProto: env.FakeMediaKeySession.prototype,
  });
  assert.equal(resOff.installed, false);
  assert.equal(env.FakeMediaKeySession.prototype.close, origClose);

  const res1 = keydelay.install({
    enabled: true,
    delayMs: 4000,
    _targetProto: env.FakeMediaKeySession.prototype,
    _setTimeout: clock.setTimeout,
    _clearTimeout: clock.clearTimeout,
    _now: clock.now,
    _addEventListener: env.addEventListener,
    _removeEventListener: env.removeEventListener,
  });
  const wrappedFn = env.FakeMediaKeySession.prototype.close;
  const res2 = keydelay.install({
    enabled: true,
    delayMs: 1000,
    _targetProto: env.FakeMediaKeySession.prototype,
  });
  assert.equal(res1.installed, true);
  assert.equal(res2.installed, false);
  assert.equal(env.FakeMediaKeySession.prototype.close, wrappedFn);

  const s1 = new env.FakeMediaKeySession('unload01');
  await s1.close();
  assert.equal(env.calls.length, 0);
  env.dispatchEvent('pagehide');
  assert.equal(env.calls.length, 1);

  keydelay.uninstall();
  assert.equal(env.FakeMediaKeySession.prototype.close, origClose);

  const s2 = new env.FakeMediaKeySession('after002');
  await s2.close();
  assert.equal(env.calls.length, 2);
});
