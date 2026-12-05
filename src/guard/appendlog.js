// dogakey-appendlog.js — Observation-only SourceBuffer.prototype.appendBuffer tracer
// Pure JS (ES2020), zero dependencies, zero-copy ISO BMFF header parser.
(function (globalScope) {
  'use strict';

  const FLAG_KEY = '__dogakeyAppendLogInstalled';
  const GLOBAL_NAME = '__dogakeyAppendLog';

  const DEFAULT_CONFIG = {
    maxEntries: 300,
    maxParseBytes: 65536,
    consoleEvery: 0, // 0 = off; N > 0 = log summary every N appends
  };

  let state = null;
  let ring = [];
  let totalAppends = 0;

  function logInfo(msg) {
    try {
      console.info('[dogakey] ' + msg);
    } catch (_) {
      // ignore
    }
  }

  function hexPrefix(view, offset, len, maxHexChars) {
    if (offset < 0 || offset + len > view.byteLength) return '?';
    const byteCount = Math.min(len, Math.ceil(maxHexChars / 2));
    let out = '';
    for (let i = 0; i < byteCount; i++) {
      out += view.getUint8(offset + i).toString(16).padStart(2, '0');
    }
    return out.slice(0, maxHexChars);
  }

  function readFourCC(view, offset) {
    return String.fromCharCode(
      view.getUint8(offset),
      view.getUint8(offset + 1),
      view.getUint8(offset + 2),
      view.getUint8(offset + 3)
    );
  }

  function readBoxHeader(view, offset, limit) {
    if (offset + 8 > limit) return null;
    let size = view.getUint32(offset, false);
    const type = readFourCC(view, offset + 4);
    let headerSize = 8;

    if (size === 1) {
      if (offset + 16 > limit) return null;
      const hi = view.getUint32(offset + 8, false);
      const lo = view.getUint32(offset + 12, false);
      size = hi * 4294967296 + lo;
      headerSize = 16;
    } else if (size === 0) {
      size = limit - offset;
    }

    if (!Number.isFinite(size) || size < headerSize) return null;
    const end = offset + size;
    return { type, start: offset, headerSize, payloadStart: offset + headerSize, size, end };
  }

  function getView(input) {
    if (!input) return null;
    if (input instanceof ArrayBuffer) {
      return new DataView(input, 0, input.byteLength);
    }
    if (ArrayBuffer.isView(input)) {
      return new DataView(input.buffer, input.byteOffset, input.byteLength);
    }
    return null;
  }

  function parsePssh(view, box, limit, out) {
    const p = box.payloadStart;
    if (p + 20 > limit || p + 20 > box.end) {
      out.corrupt = true;
      return;
    }
    const version = view.getUint8(p);
    const sysId = hexPrefix(view, p + 4, 16, 8);
    const psshKids = [];
    if (version >= 1) {
      if (p + 24 > limit || p + 24 > box.end) {
        out.corrupt = true;
        return;
      }
      const kidCount = view.getUint32(p + 20, false);
      const safeCount = Math.min(kidCount, 16);
      let cursor = p + 24;
      for (let i = 0; i < safeCount; i++) {
        if (cursor + 16 > limit || cursor + 16 > box.end) {
          out.corrupt = true;
          break;
        }
        psshKids.push(hexPrefix(view, cursor, 16, 8));
        cursor += 16;
      }
    }
    out.pssh.push({ sysId, version, kids: psshKids });
  }

  function parseTenc(view, box, limit, out) {
    const p = box.payloadStart;
    if (p + 24 > limit || p + 24 > box.end) {
      out.corrupt = true;
      return;
    }
    const kid8 = hexPrefix(view, p + 8, 16, 8);
    if (!out.defaultKid) {
      out.defaultKid = kid8;
    }
  }

  function walkChildren(view, start, end, limit, visitor) {
    const cap = Math.min(end, limit);
    let offset = start;
    let guard = 0;
    while (offset + 8 <= cap && guard < 256) {
      guard++;
      const box = readBoxHeader(view, offset, cap);
      if (!box) {
        return false;
      }
      if (box.end > end) {
        return false;
      }
      visitor(box);
      if (box.end > cap) {
        break;
      }
      offset = box.end;
    }
    return true;
  }

  function parseStsd(view, box, limit, out) {
    const entriesStart = box.payloadStart + 8;
    if (entriesStart > limit || entriesStart > box.end) {
      out.corrupt = true;
      return;
    }
    const ok = walkChildren(view, entriesStart, box.end, limit, (entry) => {
      if (entry.type === 'enca' || entry.type === 'encv') {
        const fixedLen = entry.type === 'enca' ? 28 : 78;
        const childStart = entry.payloadStart + fixedLen;
        if (childStart + 8 <= Math.min(entry.end, limit)) {
          walkChildren(view, childStart, entry.end, limit, (sub) => {
            if (sub.type === 'sinf') {
              walkChildren(view, sub.payloadStart, sub.end, limit, (sinfChild) => {
                if (sinfChild.type === 'schi') {
                  walkChildren(view, sinfChild.payloadStart, sinfChild.end, limit, (schiChild) => {
                    if (schiChild.type === 'tenc') {
                      parseTenc(view, schiChild, limit, out);
                    }
                  });
                }
              });
            }
          });
        }
      }
    });
    if (!ok) out.corrupt = true;
  }

  function parseTrak(view, box, limit, out, trackTimescales) {
    let trackId = null;
    let timescale = null;

    const ok = walkChildren(view, box.payloadStart, box.end, limit, (child) => {
      if (child.type === 'tkhd') {
        const p = child.payloadStart;
        if (p + 4 <= limit) {
          const ver = view.getUint8(p);
          const idOff = ver === 1 ? p + 20 : p + 12;
          if (idOff + 4 <= Math.min(child.end, limit)) {
            trackId = view.getUint32(idOff, false);
          }
        }
      } else if (child.type === 'mdia') {
        walkChildren(view, child.payloadStart, child.end, limit, (mdiaChild) => {
          if (mdiaChild.type === 'mdhd') {
            const p = mdiaChild.payloadStart;
            if (p + 4 <= limit) {
              const ver = view.getUint8(p);
              const tsOff = ver === 1 ? p + 20 : p + 12;
              if (tsOff + 4 <= Math.min(mdiaChild.end, limit)) {
                timescale = view.getUint32(tsOff, false);
              }
            }
          } else if (mdiaChild.type === 'minf') {
            walkChildren(view, mdiaChild.payloadStart, mdiaChild.end, limit, (minfChild) => {
              if (minfChild.type === 'stbl') {
                walkChildren(view, minfChild.payloadStart, minfChild.end, limit, (stblChild) => {
                  if (stblChild.type === 'stsd') {
                    parseStsd(view, stblChild, limit, out);
                  }
                });
              }
            });
          }
        });
      }
    });

    if (!ok) out.corrupt = true;
    if (timescale && timescale > 0) {
      out.timescale = timescale;
      if (trackTimescales) {
        if (trackId != null) trackTimescales.set(trackId, timescale);
        trackTimescales.set('__last', timescale);
      }
    }
  }

  function parseMoov(view, box, limit, out, trackTimescales) {
    out.kind = 'init';
    const ok = walkChildren(view, box.payloadStart, box.end, limit, (child) => {
      if (child.type === 'trak') {
        parseTrak(view, child, limit, out, trackTimescales);
      } else if (child.type === 'pssh') {
        parsePssh(view, child, limit, out);
      }
    });
    if (!ok) out.corrupt = true;
  }

  function parseMoof(view, box, limit, out, trackTimescales) {
    if (out.kind === 'unknown') out.kind = 'media';
    const ok = walkChildren(view, box.payloadStart, box.end, limit, (child) => {
      if (child.type === 'pssh') {
        parsePssh(view, child, limit, out);
      } else if (child.type === 'traf') {
        let trackId = null;
        const trafOk = walkChildren(view, child.payloadStart, child.end, limit, (tChild) => {
          const p = tChild.payloadStart;
          if (tChild.type === 'tfhd') {
            if (p + 8 <= Math.min(tChild.end, limit)) {
              trackId = view.getUint32(p + 4, false);
              out.trackId = trackId;
            }
          } else if (tChild.type === 'tfdt') {
            if (p + 8 <= Math.min(tChild.end, limit)) {
              const ver = view.getUint8(p);
              if (ver === 1 && p + 12 <= Math.min(tChild.end, limit)) {
                const hi = view.getUint32(p + 4, false);
                const lo = view.getUint32(p + 8, false);
                out.baseDecodeTime = hi * 4294967296 + lo;
              } else if (ver === 0) {
                out.baseDecodeTime = view.getUint32(p + 4, false);
              }
            }
          } else if (tChild.type === 'trun') {
            if (p + 8 <= Math.min(tChild.end, limit)) {
              const sc = view.getUint32(p + 4, false);
              out.sampleCount = (out.sampleCount || 0) + sc;
            }
          } else if (tChild.type === 'senc') {
            out.hasSenc = true;
            if (p + 4 <= Math.min(tChild.end, limit)) {
              const flags =
                (view.getUint8(p + 1) << 16) |
                (view.getUint8(p + 2) << 8) |
                view.getUint8(p + 3);
              if ((flags & 0x02) !== 0) {
                out.hasSubsampleEnc = true;
              }
            }
          } else if (tChild.type === 'saiz') {
            out.hasSaiz = true;
          }
        });
        if (!trafOk) out.corrupt = true;

        if (out.baseDecodeTime != null && trackTimescales) {
          const ts =
            (trackId != null && trackTimescales.get(trackId)) ||
            trackTimescales.get('__last') ||
            null;
          if (ts && ts > 0) {
            out.timescale = ts;
            out.baseDecodeSec = Number((out.baseDecodeTime / ts).toFixed(4));
          }
        }
      }
    });
    if (!ok) out.corrupt = true;
  }

  function parseIsoBmff(input, maxParseBytes, sbMeta) {
    const out = {
      kind: 'unknown',
      kid: '?',
      defaultKid: null,
      pssh: [],
      timescale: null,
      trackId: null,
      baseDecodeTime: null,
      baseDecodeSec: null,
      sampleCount: null,
      hasSenc: false,
      hasSaiz: false,
      hasSubsampleEnc: false,
      corrupt: false,
    };

    const view = getView(input);
    if (!view || view.byteLength < 8) {
      out.corrupt = true;
      return out;
    }

    const totalLen = view.byteLength;
    const limit = Math.min(totalLen, maxParseBytes);
    let offset = 0;
    let guard = 0;

    while (offset + 8 <= limit && guard < 128) {
      guard++;
      const box = readBoxHeader(view, offset, totalLen);
      if (!box || box.end > totalLen) {
        out.corrupt = true;
        break;
      }

      if (box.type === 'ftyp') {
        if (out.kind === 'unknown') out.kind = 'init';
      } else if (box.type === 'moov') {
        parseMoov(view, box, limit, out, sbMeta.timescales);
        if (box.end > limit && !out.defaultKid && out.pssh.length === 0) {
          out.corrupt = true;
        }
      } else if (box.type === 'moof') {
        parseMoof(view, box, limit, out, sbMeta.timescales);
      } else if (box.type === 'pssh') {
        parsePssh(view, box, limit, out);
      } else if (box.type === 'mdat') {
        if (out.kind === 'unknown') out.kind = 'media';
      }

      if (box.end > limit) {
        break;
      }
      offset = box.end;
    }

    if (out.corrupt && !out.defaultKid && out.pssh.length === 0) {
      out.kid = '?';
    } else if (out.defaultKid) {
      out.kid = out.defaultKid;
      sbMeta.lastInitKid = out.defaultKid;
    } else if (out.pssh.length > 0 && out.pssh[0].kids.length > 0) {
      out.kid = out.pssh[0].kids[0];
      if (out.kind === 'init') sbMeta.lastInitKid = out.kid;
    } else if (out.kind === 'media' && sbMeta.lastInitKid) {
      out.kid = sbMeta.lastInitKid;
    } else {
      out.kid = '?';
    }

    return out;
  }

  function getBufferedEnd(sb) {
    try {
      const b = sb && sb.buffered;
      if (b && b.length > 0) {
        return Number(b.end(b.length - 1).toFixed(3));
      }
    } catch (_) {
      // ignore InvalidStateError if SourceBuffer removed
    }
    return null;
  }

  function install(userConfig) {
    const cfg = Object.assign({}, DEFAULT_CONFIG, userConfig || {});

    if (state && state.active) {
      logInfo('appendlog already installed; skipping duplicate install');
      return { installed: false, reason: 'already_installed' };
    }

    const targetProto =
      cfg._targetProto ||
      (typeof globalScope.SourceBuffer === 'function' && globalScope.SourceBuffer.prototype) ||
      null;

    if (!targetProto || typeof targetProto.appendBuffer !== 'function') {
      logInfo('appendlog skip: SourceBuffer.prototype.appendBuffer unavailable');
      return { installed: false, reason: 'no_target' };
    }

    if (targetProto[FLAG_KEY]) {
      logInfo('appendlog already marked on prototype; skipping duplicate install');
      return { installed: false, reason: 'already_marked' };
    }

    const origAppendBuffer = targetProto.appendBuffer;
    const maxEntries = Math.max(1, Number(cfg.maxEntries) || 300);
    const maxParseBytes = Math.max(64, Number(cfg.maxParseBytes) || 65536);
    const consoleEvery = Math.max(0, Number(cfg.consoleEvery) || 0);
    const _perfNow =
      cfg._perfNow ||
      (globalScope.performance && typeof globalScope.performance.now === 'function'
        ? () => globalScope.performance.now()
        : () => Date.now());
    const _wallNow = cfg._wallNow || (() => Date.now());

    const sbMap = new WeakMap();
    ring = [];
    totalAppends = 0;

    const localState = {
      active: true,
      targetProto,
      origAppendBuffer,
      wrappedAppendBuffer: null,
      _perfNow,
      _wallNow,
    };

    function getSbMeta(sb) {
      let m = sbMap.get(sb);
      if (!m) {
        m = { timescales: new Map(), lastInitKid: null };
        sbMap.set(sb, m);
      }
      return m;
    }

    localState.wrappedAppendBuffer = function dogakeyAppendObserver(data) {
      if (localState.active) {
        try {
          const perfMs = Number(_perfNow().toFixed(2));
          const wallMs = _wallNow();
          const byteLength = data && typeof data.byteLength === 'number' ? data.byteLength : 0;
          const timestampOffset =
            typeof this.timestampOffset === 'number' ? this.timestampOffset : null;
          const bufferedEnd = getBufferedEnd(this);
          const updating = Boolean(this.updating);

          const parsed = parseIsoBmff(data, maxParseBytes, getSbMeta(this));

          const entry = {
            seq: ++totalAppends,
            perfMs,
            wallMs,
            byteLength,
            timestampOffset,
            bufferedEnd,
            updating,
            kind: parsed.kind,
            kid: parsed.kid,
            defaultKid: parsed.defaultKid,
            pssh: parsed.pssh,
            timescale: parsed.timescale,
            trackId: parsed.trackId,
            baseDecodeTime: parsed.baseDecodeTime,
            baseDecodeSec: parsed.baseDecodeSec,
            sampleCount: parsed.sampleCount,
            hasSenc: parsed.hasSenc,
            hasSaiz: parsed.hasSaiz,
            hasSubsampleEnc: parsed.hasSubsampleEnc,
            corrupt: parsed.corrupt,
          };

          ring.push(entry);
          if (ring.length > maxEntries) {
            ring.shift();
          }

          if (consoleEvery > 0 && totalAppends % consoleEvery === 0) {
            logInfo(
              'appendlog #' +
                entry.seq +
                ' kind=' +
                entry.kind +
                ' bytes=' +
                entry.byteLength +
                ' kid=' +
                entry.kid +
                ' tfdtSec=' +
                (entry.baseDecodeSec != null ? entry.baseDecodeSec : '-') +
                ' bufEnd=' +
                (entry.bufferedEnd != null ? entry.bufferedEnd : '-') +
                ' tsOff=' +
                (entry.timestampOffset != null ? entry.timestampOffset : '-')
            );
          }
        } catch (err) {
          logInfo('appendlog err msg=' + (err && err.message ? err.message : String(err)));
        }
      }

      return origAppendBuffer.apply(this, arguments);
    };

    targetProto.appendBuffer = localState.wrappedAppendBuffer;
    Object.defineProperty(targetProto, FLAG_KEY, {
      value: true,
      configurable: true,
      writable: true,
    });

    state = localState;
    logInfo(
      'appendlog installed maxEntries=' +
        maxEntries +
        ' maxParseBytes=' +
        maxParseBytes +
        ' consoleEvery=' +
        consoleEvery
    );
    return { installed: true };
  }

  function uninstall() {
    if (!state || !state.active) {
      return { uninstalled: false, reason: 'not_installed' };
    }
    const s = state;
    s.active = false;
    try {
      if (s.targetProto.appendBuffer === s.wrappedAppendBuffer) {
        s.targetProto.appendBuffer = s.origAppendBuffer;
      }
      delete s.targetProto[FLAG_KEY];
    } catch (_) {
      // ignore
    }
    state = null;
    logInfo('appendlog uninstalled');
    return { uninstalled: true };
  }

  function dump(n) {
    if (typeof n === 'number' && n >= 0) {
      return n === 0 ? [] : ring.slice(-n);
    }
    return ring.slice();
  }

  function last(sec) {
    const windowMs = Math.max(0, Number(sec) || 0) * 1000;
    const nowWall = state ? state._wallNow() : Date.now();
    const cutoff = nowWall - windowMs;
    return ring.filter((e) => e.wallMs >= cutoff);
  }

  function clear() {
    ring = [];
  }

  const api = { install, uninstall, dump, last, clear };
  globalScope[GLOBAL_NAME] = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
