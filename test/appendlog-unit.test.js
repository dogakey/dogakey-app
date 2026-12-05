// Run with: node --test dogakey-appendlog.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const appendlog = require('../src/guard/appendlog.js');

function concatBytes(arrays) {
  let total = 0;
  for (const a of arrays) total += a.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.byteLength;
  }
  return out;
}

function makeBox(type, payload) {
  const body = payload instanceof Uint8Array ? payload : concatBytes(payload);
  const out = new Uint8Array(8 + body.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, out.byteLength, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  return out;
}

function makeFullBox(type, version, flags, payload) {
  const hdr = new Uint8Array(4);
  hdr[0] = version & 0xff;
  hdr[1] = (flags >> 16) & 0xff;
  hdr[2] = (flags >> 8) & 0xff;
  hdr[3] = flags & 0xff;
  const rest = payload instanceof Uint8Array ? payload : concatBytes(payload);
  return makeBox(type, concatBytes([hdr, rest]));
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function u32(n) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, false);
  return b;
}

function buildInitSegment({ kidHex, timescale = 44100, trackId = 1, psshKidHex = null }) {
  const ftyp = makeBox('ftyp', new Uint8Array(12));
  const tkhdBody = concatBytes([u32(0), u32(0), u32(trackId), new Uint8Array(12)]);
  const tkhd = makeFullBox('tkhd', 0, 3, tkhdBody);
  const mdhdBody = concatBytes([u32(0), u32(0), u32(timescale), u32(0)]);
  const mdhd = makeFullBox('mdhd', 0, 0, mdhdBody);
  const tencBody = concatBytes([new Uint8Array([0, 0, 1, 8]), hexToBytes(kidHex)]);
  const tenc = makeFullBox('tenc', 0, 0, tencBody);
  const schi = makeBox('schi', [tenc]);
  const sinf = makeBox('sinf', [schi]);
  const enca = makeBox('enca', [new Uint8Array(28), sinf]);
  const stsd = makeFullBox('stsd', 0, 0, [u32(1), enca]);
  const stbl = makeBox('stbl', [stsd]);
  const minf = makeBox('minf', [stbl]);
  const mdia = makeBox('mdia', [mdhd, minf]);
  const trak = makeBox('trak', [tkhd, mdia]);

  const moovChildren = [trak];
  if (psshKidHex) {
    const sysId = hexToBytes('edef8ba979d64acea3c827dcd51d21ed');
    const psshBody = concatBytes([sysId, u32(1), hexToBytes(psshKidHex), u32(0)]);
    moovChildren.push(makeFullBox('pssh', 1, 0, psshBody));
  }
  const moov = makeBox('moov', moovChildren);
  return concatBytes([ftyp, moov]);
}

function buildMediaSegment({ trackId = 1, baseDecodeTime = 441000, sampleCount = 100, subsample = true }) {
  const tfhd = makeFullBox('tfhd', 0, 0, u32(trackId));
  const hi = Math.floor(baseDecodeTime / 4294967296);
  const lo = baseDecodeTime >>> 0;
  const tfdt = makeFullBox('tfdt', 1, 0, [u32(hi), u32(lo)]);
  const trun = makeFullBox('trun', 0, 0, u32(sampleCount));
  const senc = makeFullBox('senc', 0, subsample ? 0x02 : 0x00, u32(sampleCount));
  const saiz = makeFullBox('saiz', 0, 0, new Uint8Array(8));
  const traf = makeBox('traf', [tfhd, tfdt, trun, senc, saiz]);
  const moof = makeBox('moof', [traf]);
  const mdat = makeBox('mdat', new Uint8Array(64));
  return concatBytes([moof, mdat]);
}

function createFakeSourceBufferClass() {
  const received = [];
  class FakeSourceBuffer {
    constructor() {
      this.timestampOffset = 0;
      this.updating = false;
      this._ranges = [[0, 12.5]];
      this.buffered = {
        get length() {
          return this._owner._ranges.length;
        },
        end(i) {
          return this._owner._ranges[i][1];
        },
        _owner: this,
      };
    }
    appendBuffer(buf) {
      received.push(buf);
      if (this._shouldThrow) {
        throw new Error('QuotaExceededError');
      }
      return 'ok:' + buf.byteLength;
    }
  }
  return { FakeSourceBuffer, received };
}

test('① init default_KID 추출, ② pssh v1 KID 추출, ③ moof baseMediaDecodeTime 추출', () => {
  const { FakeSourceBuffer } = createFakeSourceBufferClass();
  let wall = 10000;
  let perf = 100;

  appendlog.install({
    maxEntries: 50,
    consoleEvery: 0,
    _targetProto: FakeSourceBuffer.prototype,
    _wallNow: () => (wall += 1000),
    _perfNow: () => (perf += 50),
  });

  const sb = new FakeSourceBuffer();
  sb.timestampOffset = 19380;

  const initSeg = buildInitSegment({
    kidHex: 'deadbeef0123456789abcdef01234567',
    timescale: 44100,
    trackId: 1,
    psshKidHex: 'cafebabe11223344556677889900aabb',
  });
  sb.appendBuffer(initSeg);

  const mediaSeg = buildMediaSegment({
    trackId: 1,
    baseDecodeTime: 44100 * 10,
    sampleCount: 128,
    subsample: true,
  });
  sb.appendBuffer(mediaSeg);

  const logs = appendlog.dump();
  assert.equal(logs.length, 2);

  assert.equal(logs[0].kind, 'init');
  assert.equal(logs[0].defaultKid, 'deadbeef');
  assert.equal(logs[0].kid, 'deadbeef');
  assert.equal(logs[0].timescale, 44100);
  assert.equal(logs[0].pssh.length, 1);
  assert.equal(logs[0].pssh[0].sysId, 'edef8ba9');
  assert.deepEqual(logs[0].pssh[0].kids, ['cafebabe']);

  assert.equal(logs[1].kind, 'media');
  assert.equal(logs[1].baseDecodeTime, 441000);
  assert.equal(logs[1].baseDecodeSec, 10);
  assert.equal(logs[1].sampleCount, 128);
  assert.equal(logs[1].hasSenc, true);
  assert.equal(logs[1].hasSubsampleEnc, true);
  assert.equal(logs[1].hasSaiz, true);
  assert.equal(logs[1].kid, 'deadbeef');
  assert.equal(logs[1].timestampOffset, 19380);
  assert.equal(logs[1].bufferedEnd, 12.5);

  appendlog.uninstall();
});

test('④ 깨진 박스에서 예외 없이 kid=? 기록', () => {
  const { FakeSourceBuffer } = createFakeSourceBufferClass();
  appendlog.install({
    _targetProto: FakeSourceBuffer.prototype,
  });

  const sb = new FakeSourceBuffer();
  const corrupt = new Uint8Array(12);
  new DataView(corrupt.buffer).setUint32(0, 999999, false);
  corrupt.set([0x6d, 0x6f, 0x6f, 0x76], 4);

  assert.doesNotThrow(() => sb.appendBuffer(corrupt));
  const [entry] = appendlog.dump(1);
  assert.equal(entry.corrupt, true);
  assert.equal(entry.kid, '?');

  appendlog.uninstall();
});

test('⑤ 링버퍼 상한 + dump(n)/last(sec), ⑥ 원래 함수 인자·반환값·예외 보존', () => {
  const { FakeSourceBuffer, received } = createFakeSourceBufferClass();
  let wall = 100000;

  appendlog.install({
    maxEntries: 3,
    _targetProto: FakeSourceBuffer.prototype,
    _wallNow: () => wall,
    _perfNow: () => wall - 100000,
  });

  const sb = new FakeSourceBuffer();
  for (let i = 0; i < 5; i++) {
    wall += 2000;
    const buf = new Uint8Array(16 + i);
    const ret = sb.appendBuffer(buf);
    assert.equal(ret, 'ok:' + buf.byteLength);
    assert.equal(received[i], buf);
  }

  const all = appendlog.dump();
  assert.equal(all.length, 3);
  assert.equal(all[0].seq, 3);
  assert.equal(all[2].seq, 5);
  assert.equal(appendlog.dump(2).length, 2);

  const recent = appendlog.last(3);
  assert.equal(recent.length, 2);
  assert.equal(recent[0].seq, 4);

  sb._shouldThrow = true;
  assert.throws(() => sb.appendBuffer(new Uint8Array(16)), /QuotaExceededError/);

  appendlog.uninstall();
});
