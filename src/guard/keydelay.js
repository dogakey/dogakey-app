// On by default (20 s delay, at most 6 pending); off only when localStorage['dogakey.keydelay'] holds
// {"enabled":false}. Delays MediaKeySession close/remove so the
// previous song's key stays usable for a while after a song change (tests whether stalls come from frames of
// the previous key period that can no longer be decrypted). A close never runs before the same session's delayed
// remove has really finished. Runs at document start in the page's main world; also loadable in Node for tests.
(function (globalScope) {
  'use strict';

  const FLAG_KEY = '__dogakeyKeyDelayInstalled';
  const GLOBAL_NAME = '__dogakeyKeyDelay';

  const DEFAULT_CONFIG = {
    enabled: true,
    delayMs: 20000,
    mode: 'immediate', // 'immediate' | 'deferred'
    maxPending: 6,
  };

  // Settings for install() from the stored localStorage['dogakey.keydelay'] value (parsed JSON or null): the defaults
  // unless the stored value says enabled:false (then null = do not install). Stored numbers override the defaults.
  function resolveConfig(raw) {
    const c = raw && typeof raw === 'object' ? raw : {};
    if (c.enabled === false) return null;
    return {
      enabled: true,
      delayMs: Number(c.delayMs) > 0 ? Number(c.delayMs) : DEFAULT_CONFIG.delayMs,
      mode: c.mode === 'deferred' ? 'deferred' : 'immediate',
      maxPending: Number(c.maxPending) > 0 ? Number(c.maxPending) : DEFAULT_CONFIG.maxPending,
    };
  }

  let state = null;

  function shortSid(session) {
    try {
      const sid = session && typeof session.sessionId === 'string' ? session.sessionId : '';
      return sid ? sid.slice(0, 8) : '?';
    } catch (_) {
      return '?';
    }
  }

  function logInfo(msg) {
    try {
      console.info('[dogakey] ' + msg);
    } catch (_) {
      // ignore console errors
    }
  }

  function install(userConfig) {
    const cfg = Object.assign({}, DEFAULT_CONFIG, userConfig || {});

    if (!cfg.enabled) {
      return { installed: false, reason: 'disabled' };
    }

    if (state && state.active) {
      logInfo('keydelay already installed; skipping duplicate install');
      return { installed: false, reason: 'already_installed' };
    }

    const targetProto =
      cfg._targetProto ||
      (typeof globalScope.MediaKeySession === 'function' && globalScope.MediaKeySession.prototype) ||
      null;

    if (!targetProto) {
      logInfo('keydelay skip: MediaKeySession.prototype unavailable');
      return { installed: false, reason: 'no_target' };
    }

    if (targetProto[FLAG_KEY]) {
      logInfo('keydelay already marked on prototype; skipping duplicate install');
      return { installed: false, reason: 'already_marked' };
    }

    const origClose = typeof targetProto.close === 'function' ? targetProto.close : null;
    const origRemove = typeof targetProto.remove === 'function' ? targetProto.remove : null;
    if (!origClose && !origRemove) {
      logInfo('keydelay skip: close/remove methods not found');
      return { installed: false, reason: 'no_methods' };
    }

    const _setTimeout = cfg._setTimeout || globalScope.setTimeout.bind(globalScope);
    const _clearTimeout = cfg._clearTimeout || globalScope.clearTimeout.bind(globalScope);
    const _now = cfg._now || (() => Date.now());
    const _addEventListener =
      cfg._addEventListener ||
      (typeof globalScope.addEventListener === 'function'
        ? globalScope.addEventListener.bind(globalScope)
        : null);
    const _removeEventListener =
      cfg._removeEventListener ||
      (typeof globalScope.removeEventListener === 'function'
        ? globalScope.removeEventListener.bind(globalScope)
        : null);

    const delayMs = Math.max(0, Number(cfg.delayMs) || 0);
    const maxPending = Math.max(1, Number(cfg.maxPending) || 6);
    const mode = cfg.mode === 'deferred' ? 'deferred' : 'immediate';

    const queue = [];
    const sessionMeta = new WeakMap();

    const localState = {
      active: true,
      cfg: { enabled: true, delayMs, mode, maxPending },
      targetProto,
      origClose,
      origRemove,
      wrappedClose: null,
      wrappedRemove: null,
      queue,
      unloadHandler: null,
      _removeEventListener,
    };

    function getMeta(session) {
      let m = sessionMeta.get(session);
      if (!m) {
        // removeSettled: the native promise of this session's delayed remove, settled or not, once it has run.
        m = { closeQueued: false, closeRan: false, closePromise: null, removeQueued: false, removeSettled: null, removeDone: false };
        sessionMeta.set(session, m);
      }
      return m;
    }

    function executeEntry(entry, reason) {
      const idx = queue.indexOf(entry);
      if (idx !== -1) {
        queue.splice(idx, 1);
      }
      if (entry.timerId != null) {
        try {
          _clearTimeout(entry.timerId);
        } catch (_) {
          // ignore
        }
        entry.timerId = null;
      }
      if (entry.done) return;
      entry.done = true;

      const meta = getMeta(entry.session);
      if (entry.op === 'close') {
        meta.closeQueued = false;
        meta.closeRan = true;
        // A remove of the same session that is still queued or still running goes first: the close waits for it.
        if (meta.removeQueued || (meta.removeSettled && !meta.removeDone)) {
          const waitFor = meta.removeQueued ? new Promise((r) => { meta.removeWaiters = (meta.removeWaiters || []).concat(r); }) : meta.removeSettled;
          logInfo('keydelay close sid=' + entry.sid + ' waits for remove');
          waitFor.then(() => runEntry(entry, meta, reason), () => runEntry(entry, meta, reason));
          return;
        }
      }
      runEntry(entry, meta, reason);
    }

    // The native remove has been called: a close waiting for it runs once its promise settles (either way).
    function noteRemoveRan(meta, result) {
      meta.removeQueued = false;
      const isP = result && typeof result.then === 'function';
      meta.removeDone = !isP;
      meta.removeSettled = (isP ? Promise.resolve(result).then(() => {}, () => {}) : Promise.resolve()).then(() => { meta.removeDone = true; });
      const waiters = meta.removeWaiters || [];
      meta.removeWaiters = null;
      for (const w of waiters) meta.removeSettled.then(w);
    }

    function runEntry(entry, meta, reason) {
      const elapsed = Math.max(0, Math.round(_now() - entry.queuedAt));
      let result;
      try {
        result = entry.origFn.apply(entry.session, entry.args);
      } catch (err) {
        logInfo(
          'keydelay err ' +
            entry.op +
            ' sid=' +
            entry.sid +
            ' reason=' +
            reason +
            ' msg=' +
            (err && err.message ? err.message : String(err))
        );
        if (entry.op === 'remove') noteRemoveRan(meta, undefined);
        if (entry.reject) entry.reject(err);
        return;
      }

      logInfo(
        'keydelay ran ' +
          entry.op +
          ' sid=' +
          entry.sid +
          ' after=' +
          elapsed +
          'ms' +
          (reason !== 'timer' ? ' reason=' + reason : '')
      );

      if (entry.op === 'remove') noteRemoveRan(meta, result);

      if (result && typeof result.then === 'function') {
        result.then(
          (val) => {
            if (entry.resolve) entry.resolve(val);
          },
          (err) => {
            logInfo(
              'keydelay rejected ' +
                entry.op +
                ' sid=' +
                entry.sid +
                ' msg=' +
                (err && err.message ? err.message : String(err))
            );
            if (entry.reject) entry.reject(err);
          }
        );
      } else if (entry.resolve) {
        entry.resolve(result);
      }
    }

    function flushOldestIfNeeded() {
      while (queue.length > maxPending) {
        const oldest = queue[0];
        logInfo(
          'keydelay flush oldest op=' +
            oldest.op +
            ' sid=' +
            oldest.sid +
            ' pending=' +
            queue.length
        );
        executeEntry(oldest, 'maxPending');
      }
    }

    function flushAll(reason) {
      if (queue.length === 0) return;
      logInfo('keydelay flush all count=' + queue.length + ' reason=' + reason);
      const snapshot = queue.slice();
      for (let i = 0; i < snapshot.length; i++) {
        executeEntry(snapshot[i], reason);
      }
    }

    function makeWrapper(op, origFn) {
      return function dogakeyDelayedSessionOp() {
        const args = Array.prototype.slice.call(arguments);
        if (!localState.active) {
          return origFn.apply(this, args);
        }

        try {
          const session = this;
          const sid = shortSid(session);
          const meta = getMeta(session);

          if (op === 'close' && (meta.closeQueued || meta.closeRan)) {
            logInfo('keydelay dedup close sid=' + sid + ' pending=' + queue.length);
            if (mode === 'deferred' && meta.closePromise) {
              return meta.closePromise;
            }
            return Promise.resolve(undefined);
          }

          let deferredResolve = null;
          let deferredReject = null;
          let returnPromise;

          if (mode === 'deferred') {
            returnPromise = new Promise((res, rej) => {
              deferredResolve = res;
              deferredReject = rej;
            });
          } else {
            returnPromise = Promise.resolve(undefined);
          }

          const entry = {
            op,
            origFn,
            session,
            args,
            sid,
            queuedAt: _now(),
            timerId: null,
            done: false,
            resolve: deferredResolve,
            reject: deferredReject,
          };

          if (op === 'close') {
            meta.closeQueued = true;
            meta.closePromise = returnPromise;
          } else {
            meta.removeQueued = true;
            meta.removeDone = false;
          }

          queue.push(entry);
          logInfo('keydelay queued ' + op + ' sid=' + sid + ' pending=' + queue.length);

          entry.timerId = _setTimeout(() => {
            executeEntry(entry, 'timer');
          }, delayMs);

          flushOldestIfNeeded();

          return returnPromise;
        } catch (err) {
          logInfo(
            'keydelay wrapper-err ' +
              op +
              ' msg=' +
              (err && err.message ? err.message : String(err))
          );
          return origFn.apply(this, args);
        }
      };
    }

    if (origClose) {
      localState.wrappedClose = makeWrapper('close', origClose);
      targetProto.close = localState.wrappedClose;
    }
    if (origRemove) {
      localState.wrappedRemove = makeWrapper('remove', origRemove);
      targetProto.remove = localState.wrappedRemove;
    }

    Object.defineProperty(targetProto, FLAG_KEY, {
      value: true,
      configurable: true,
      writable: true,
    });

    if (_addEventListener) {
      localState.unloadHandler = function () {
        flushAll('unload');
      };
      _addEventListener('pagehide', localState.unloadHandler);
      _addEventListener('beforeunload', localState.unloadHandler);
    }

    localState.flushAll = flushAll;
    state = localState;
    logInfo('keydelay installed delayMs=' + delayMs + ' mode=' + mode + ' maxPending=' + maxPending);
    return { installed: true };
  }

  function uninstall() {
    if (!state || !state.active) {
      return { uninstalled: false, reason: 'not_installed' };
    }
    const s = state;
    s.active = false;

    try {
      s.flushAll('uninstall');
    } catch (_) {
      // ignore
    }

    if (s._removeEventListener && s.unloadHandler) {
      try {
        s._removeEventListener('pagehide', s.unloadHandler);
        s._removeEventListener('beforeunload', s.unloadHandler);
      } catch (_) {
        // ignore
      }
    }

    try {
      if (s.origClose && s.targetProto.close === s.wrappedClose) {
        s.targetProto.close = s.origClose;
      }
      if (s.origRemove && s.targetProto.remove === s.wrappedRemove) {
        s.targetProto.remove = s.origRemove;
      }
      delete s.targetProto[FLAG_KEY];
    } catch (_) {
      // ignore
    }

    state = null;
    logInfo('keydelay uninstalled');
    return { uninstalled: true };
  }

  const api = { install, uninstall, resolveConfig, DEFAULT_CONFIG };
  globalScope[GLOBAL_NAME] = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
