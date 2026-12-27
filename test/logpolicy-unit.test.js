'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const lp = require('../src/logpolicy');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dogakey-logpolicy-'));
const day = new Date(2026, 11, 12, 10, 0, 0);

// 1. Basic mode drops the per-song diagnostics and keeps everything else.
const keep = [
  '[guard] [dogakey] page-dialog shown title="-" body="x"',
  '[guard] [dogakey] license retry 1 ok: playing 751 ms after play()',
  '[guard] [dogakey] diag-media state=2',
  '[guard] [dogakey] diag-sb-err something',
  '[guard] [dogakey] keydelay installed delayMs=20000',
  '[guard] [dogakey] auth-trace signed in',
  '[main:error] boom',
  '[main] app start pid=1',
];
const drop = [
  '[guard] [dogakey] diag-boundary start=1 samples=[]',
  '[guard] [dogakey] diag-boundary-ev start=1 ev=[]',
  '[guard] [dogakey] diag-sb x',
  '[guard] [dogakey] diag-key x',
  '[guard] [dogakey] diag-samples x',
  '[guard] [dogakey] diag-summary x',
  '[guard] [dogakey] keydelay ran close sid=A after=20000ms',
  '[guard] [dogakey] keydelay close sid=A waits for remove',
  '[guard] [dogakey] keydelay remove sid=A',
];
keep.forEach((l) => assert.strictEqual(lp.isNoise(l), false, 'kept: ' + l));
drop.forEach((l) => assert.strictEqual(lp.isNoise(l), true, 'dropped: ' + l));

const w = lp.createWriter(tmp, { debug: false });
[...keep, ...drop].forEach((l) => w(l, day));
const f = path.join(tmp, lp.dayFile(day));
assert.strictEqual(fs.readFileSync(f, 'utf8').trim().split('\n').length, keep.length);

// 2. Debug mode writes everything.
const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'dogakey-logpolicy-'));
const wd = lp.createWriter(tmp2, { debug: true });
[...keep, ...drop].forEach((l) => wd(l, day));
assert.strictEqual(fs.readFileSync(path.join(tmp2, lp.dayFile(day)), 'utf8').trim().split('\n').length, keep.length + drop.length);

// 3. The daily cap holds, with one notice line, also after a restart (new writer, same file).
const tmp3 = fs.mkdtempSync(path.join(os.tmpdir(), 'dogakey-logpolicy-'));
const cap = 4096, big = '[main:error] ' + 'x'.repeat(200);
let w3 = lp.createWriter(tmp3, { dayCap: cap });
for (let i = 0; i < 100; i++) w3(big, day);
w3 = lp.createWriter(tmp3, { dayCap: cap });
for (let i = 0; i < 100; i++) w3(big, day);
const s3 = fs.statSync(path.join(tmp3, lp.dayFile(day))).size;
assert.ok(s3 <= cap + 200, 'daily size ' + s3);
assert.strictEqual((fs.readFileSync(path.join(tmp3, lp.dayFile(day)), 'utf8').match(/log cap/g) || []).length, 1);

// 4. Pruning: age, total size, today's file and foreign files are protected.
const tmp4 = fs.mkdtempSync(path.join(os.tmpdir(), 'dogakey-logpolicy-'));
const now = Date.now(), put = (name, bytes, ageDays) => {
  const p = path.join(tmp4, name); fs.writeFileSync(p, Buffer.alloc(bytes, 97));
  const t = new Date(now - ageDays * 86400e3); fs.utimesSync(p, t, t);
};
put('dogakey-2026-11-01.log', 100, 40);
put('state-sampler-20261202.log', 100, 20);
put('dialog-20261201-1.png', 100, 20);
put('dogakey-2026-12-10.log', 600, 2);
put('dogakey-2026-12-11.log', 600, 1);
put('dogakey-2026-12-12.log', 600, 0);
put('notes.txt', 600, 90);
const n = lp.pruneDir(tmp4, { keepDays: 14, dirCap: 1300, now, keep: 'dogakey-2026-12-12.log' });
const left = fs.readdirSync(tmp4).sort();
assert.strictEqual(n, 4, 'removed ' + n + ' left ' + left);
assert.deepStrictEqual(left, ['dogakey-2026-12-11.log', 'dogakey-2026-12-12.log', 'notes.txt']);

// 5. Real-log shape: a day of mixed lines shrinks to about a tenth.
const sample = process.env.DOGAKEY_SAMPLE_LOG;
if (sample && fs.existsSync(sample)) {
  const lines = fs.readFileSync(sample, 'utf8').split('\n').filter(Boolean).map((l) => l.replace(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d /, ''));
  const all = lines.reduce((n2, l) => n2 + l.length + 1, 0), kept = lines.filter((l) => !lp.isNoise(l)).reduce((n2, l) => n2 + l.length + 1, 0);
  console.log(`sample ${all} -> ${kept} bytes (${(kept / all * 100).toFixed(1)}%)`);
  assert.ok(kept * 10 <= all, 'not reduced to a tenth');
}
console.log('logpolicy-unit ok');
