'use strict';
// Log volume policy: a basic log by default, the full diagnostic stream with DOGAKEY_DEBUG=1, a size cap per
// daily file, and age/total-size pruning of the log folder.
const fs = require('fs');
const path = require('path');

const DAY_CAP_BYTES = 2 * 1024 * 1024;
const KEEP_DAYS = 14;
const CAP_NOTICE = '[dogakey] log cap ';
const DIR_CAP_BYTES = 50 * 1024 * 1024;

// Per-song or per-sample diagnostic lines that make up almost all of a day's log. Everything not matched here
// (errors, warnings, page dialogs, licence retries, recovery actions, auth-trace, media-state dumps) stays in the
// basic log. "keydelay installed" is kept; its per-close lines are not.
const NOISE = /^\[guard\] \[dogakey\] (diag-boundary(-ev)? |diag-sb |diag-key |diag-samples |diag-summary |keydelay (ran|close|remove)\b)/;
function isNoise(line) { return NOISE.test(line); }

// Files this app writes into the log folder; anything else in the folder is left alone.
const OWN = /^(dogakey-\d{4}-\d{2}-\d{2}\.log|media-\d{8}-[\d-]+\.log|state-sampler-[\w-]+\.log|stress-[\w-]+\.log|soak-report-[\w-]+\.txt|dialog-[\w-]+\.(png|html))$/;

// Removes own files older than keepDays, then the oldest ones until the total is within dirCap. Never removes the
// file named by `keep` (today's log). Returns the number of files removed.
function pruneDir(dir, o = {}) {
  const keepDays = o.keepDays || KEEP_DAYS, dirCap = o.dirCap || DIR_CAP_BYTES, now = o.now || Date.now();
  let removed = 0;
  let items = [];
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!OWN.test(f)) continue;
      const full = path.join(dir, f);
      try { const st = fs.statSync(full); items.push({ f, full, size: st.size, mtime: st.mtimeMs }); } catch (e) { /* gone */ }
    }
  } catch (e) { return 0; }
  const del = (it) => { try { fs.unlinkSync(it.full); it.gone = true; removed++; } catch (e) { /* best effort */ } };
  for (const it of items) if (it.f !== o.keep && now - it.mtime > keepDays * 86400e3) del(it);
  items = items.filter((it) => !it.gone).sort((a, b) => a.mtime - b.mtime);
  let total = items.reduce((n, it) => n + it.size, 0);
  for (const it of items) {
    if (total <= dirCap) break;
    if (it.f === o.keep) continue;
    total -= it.size; del(it);
  }
  return removed;
}

function dayFile(d = new Date()) {
  const z = (n) => String(n).padStart(2, '0');
  return `dogakey-${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}.log`;
}

// Appends lines to one file per day, refusing writes past dayCap bytes (one notice line is written instead).
function createWriter(dir, o = {}) {
  const dayCap = o.dayCap || DAY_CAP_BYTES, debug = !!o.debug;
  const sizes = new Map();
  const z = (n) => String(n).padStart(2, '0');
  return function write(line, d = new Date()) {
    if (!debug && isNoise(line)) return false;
    const day = `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`;
    const file = path.join(dir, `dogakey-${day}.log`);
    let size = sizes.get(file);
    if (size === undefined) {
      size = 0;
      try {
        size = fs.statSync(file).size;
        // A file that already ends with the cap notice is full, however far under dayCap the notice left it.
        const fd = fs.openSync(file, 'r');
        const tail = Buffer.alloc(Math.min(size, 300));
        fs.readSync(fd, tail, 0, tail.length, size - tail.length);
        fs.closeSync(fd);
        if (tail.toString('utf8').includes(CAP_NOTICE)) size = dayCap;
      } catch (e) { /* no file yet */ }
    }
    if (size >= dayCap) return false;
    const ts = `${day} ${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}`;
    let text = `${ts} ${line}\n`, full = false;
    if (size + Buffer.byteLength(text) > dayCap) { full = true; text = `${ts} ${CAP_NOTICE}${dayCap} bytes reached, further lines for ${day} are dropped\n`; }
    try { fs.appendFileSync(file, text); size += Buffer.byteLength(text); } catch (e) { return false; }
    sizes.set(file, full ? dayCap : size);
    return true;
  };
}

module.exports = { dayFile, isNoise, pruneDir, createWriter, DAY_CAP_BYTES, KEEP_DAYS, DIR_CAP_BYTES };
