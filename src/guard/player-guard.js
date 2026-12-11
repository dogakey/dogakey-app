// Runs inside the Apple Music page (page JS world) and keeps playback going.
//
// Behaviour follows the user's own settings and never reorders the queue:
// - repeat off: stops after the last song (that is not treated as a stall)
// - repeat all: loops in the same order (a shuffled order stays as MusicKit shuffled it)
// - repeat one: keeps playing the same song
//
// Recovery steps, checked once per second:
// 1. Upcoming songs that the storefront catalog no longer has are removed from the play queue
//    (queue only, never the playlist or library) before the player asks for them, because asking
//    for one shows "An unknown error occurred" and stops playback. Removal happens within the last
//    4 s of a song or while not playing.
// 2. Stopped (state 4) for 4 s: jump to the next song.
//    Any other non-playing, non-paused state for 10 s: call play().
//    Playing (state 2) but the clock does not move for 10 s: nudge the playhead forward inside the buffered
//    audio, then pause and replay the audio element.
// 3. Still not playing 20 s after step 2: reload the page and rebuild the same queue
//    (same order, same repeat, same position).
// 4. No timed restarts (refreshHours is 0 by default; opt in through dogakey.config).
// 5. Circuit breaker: every recovery counts as a failure until the player has really played for 60 s.
//    After 2 failures the guard stops skipping to other songs and only retries the same song; after the 2nd
//    failure it waits 1, 2, 5, then 15 minutes before each further recovery.
// 6. Signed out: the guard never reloads a signed-out page (that would interrupt signing in). It shows a
//    banner and waits; after signing in it leaves the player alone for two minutes.
//
// Nothing is done until the user has started playback in this page. A pause by the user (playing -> paused
// without the guard causing it) is kept until the user plays again: no play(), restore, reload or storefront
// switch happens in between, also across app restarts.
(() => {
  if (window.__dogakeyGuard) return;
  window.__dogakeyGuard = true;

  const DEFAULTS = {
    refreshHours: 0, // 0 = no unconditional timed restart (only recovery restarts); set via dogakey.config to opt in
    stoppedMs: 4000,
    notPlayingMs: 10000,
    frozenMs: 10000,
    stage2Ms: 20000,
    noSoundMs: 60000,
    ahead: 100,
    removeAtRemaining: 4,
    restoreValidMs: 30 * 86400000, // a saved list is kept until restored; a sign-in can come days later
  };
  const K = { prefs: 'dogakey.prefs', home: 'dogakey.home', restore: 'dogakey.restore', best: 'dogakey.best', last: 'dogakey.lastRefresh', log: 'dogakey.log', cfg: 'dogakey.config', sfFix: 'dogakey.sfFix', plCache: 'dogakey.plCache.' };
  const store = {
    get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage blocked */ } },
    del(k) { try { localStorage.removeItem(k); } catch { /* storage blocked */ } },
  };
  // dogakey.config may only override the timings above, with non-negative numbers.
  const CFG = Object.assign({}, DEFAULTS);
  { const c = store.get(K.cfg); if (c && typeof c === 'object') for (const k of Object.keys(DEFAULTS)) if (typeof c[k] === 'number' && Number.isFinite(c[k]) && c[k] >= 0) CFG[k] = c[k]; }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const race = (p, ms) => Promise.race([Promise.resolve(p).catch((e) => e), sleep(ms)]);
  const post = (type, data) => window.postMessage(Object.assign({ __dogakey: true, type }, data), location.origin);
  const stamp = () => new Date().toLocaleString('sv-SE');
  function log(msg) {
    console.info('[dogakey]', msg);
    const a = store.get(K.log) || [];
    a.push(stamp() + ' ' + msg);
    store.set(K.log, a.slice(-300));
    post('log', { msg });
  }

  const kit = () => { try { return window.MusicKit && window.MusicKit.getInstance(); } catch { return null; } };
  const ready = (m) => !!(m && m.isAuthorized && m.queue);
  // The user's shuffle/repeat choice survives app restarts: it is saved whenever it changes and applied again once
  // the player is ready and nothing has been started yet. The guard's own changes (e.g. shuffleMode 0 while a saved
  // order is restored) go through gset(), so they are not mistaken for a choice of the user.
  let seenMode = null, prefsApplied = false;
  function gset(m, shuf, repeat) { heldShuf = null; m.shuffleMode = shuf; m.repeatMode = repeat; seenMode = { shuf: m.shuffleMode, rep: m.repeatMode }; }
  // A restore turns shuffle off for a moment to keep the saved order; the user's own shuffle choice is kept here
  // meanwhile, and that choice (not the temporary 0) is what gets saved.
  let heldShuf = null;
  const intendedShuf = (m) => (heldShuf !== null ? heldShuf : (m && m.shuffleMode === 1 ? 1 : 0));
  function trackPrefs(m) {
    if (!ready(m)) return;
    const cur = { shuf: m.shuffleMode, rep: m.repeatMode };
    if (!seenMode) { seenMode = cur; return; }
    if (cur.shuf === seenMode.shuf && cur.rep === seenMode.rep) return;
    if (cur.shuf !== seenMode.shuf) heldShuf = null; // the user switched shuffle: that is the new choice
    seenMode = cur;
    store.set(K.prefs, { shuf: intendedShuf(m), rep: cur.rep });
    log(`play mode changed: shuffle ${cur.shuf === 1 ? 'on' : 'off'}, repeat ${cur.rep}`);
  }
  function applyPrefs(m) {
    if (prefsApplied || !ready(m) || started || store.get(K.restore)) return;
    prefsApplied = true;
    const pr = store.get(K.prefs);
    if (!pr) { seenMode = { shuf: m.shuffleMode, rep: m.repeatMode }; return; }
    gset(m, pr.shuf ? 1 : 0, pr.rep || 0);
    log(`play mode restored from the last session: shuffle ${pr.shuf ? 'on' : 'off'}, repeat ${pr.rep || 0}`);
  }
  const catOf = (it) => {
    const pp = (it && it.playParams) || {};
    const raw = pp.catalogId || (/^[0-9]+$/.test(String(pp.id || (it && it.id) || '')) ? (pp.id || it.id) : '');
    return String(raw || '');
  };
  // The page also keeps 30-second preview <audio> elements; only #apple-music-player (an MSE blob) is the real player.
  const playerElement = () => document.getElementById('apple-music-player') || Array.from(document.querySelectorAll('audio,video')).find((a) => String(a.currentSrc || a.src).startsWith('blob:')) || null;
  // Recent media events of the audio element and MusicKit; written to the log only when playback freezes.
  const mediaEvents = [];
  const noteEvent = (s) => { mediaEvents.push(new Date().toLocaleTimeString('sv-SE') + ' ' + s); if (mediaEvents.length > 20) mediaEvents.shift(); };
  let watchedEl = null, watchedKit = null;
  function watchMedia(m) {
    const a = playerElement();
    if (a && a !== watchedEl) {
      watchedEl = a;
      for (const ev of ['waiting', 'waitingforkey', 'stalled', 'abort', 'error', 'emptied', 'ended']) a.addEventListener(ev, (e) => {
        noteEvent(`audio ${ev} rs=${a.readyState} ns=${a.networkState} t=${Number(a.currentTime).toFixed(1)}`);
        if (ev === 'waiting' && a.id === 'apple-music-player' && a.readyState <= 2 && a.currentTime >= 1 && !a.paused && !a.seeking && window.__dogakeyDiag) window.__dogakeyDiag.dump('waiting');
        if (ev === 'waitingforkey' && a.id === 'apple-music-player' && window.__dogakeyDiag && window.__dogakeyDiag.onWaitingForKey) window.__dogakeyDiag.onWaitingForKey(e);
        if (ev === 'waitingforkey' && a.id === 'apple-music-player') { try { fastfixArm(a); } catch (err) { /* recovery watch is best-effort */ } }
        if ((ev === 'waiting' || ev === 'stalled') && ff && ff.a === a) ff.playing = 0;
      });
      a.addEventListener('playing', () => { try { fastfixPlaying(a); } catch (err) { /* recovery watch is best-effort */ } try { noteFastFirstPlaying(); } catch (err) { /* telemetry only */ } });
    }
    if (m && m !== watchedKit && m.addEventListener) {
      watchedKit = m;
      try {
        m.addEventListener('mediaPlaybackError', (e) => {
          const msg = `MusicKit mediaPlaybackError: ${String((e && (e.errorCode || e.name)) || '')} ${String((e && e.message) || '').slice(0, 200)}`;
          noteEvent(msg); log(msg);
          try { errOnPlaybackError(m, e); } catch (err) { /* error retry is best-effort */ }
        });
      } catch (e) { /* event not offered by this MusicKit */ }
      for (const ev of ['nowPlayingItemDidChange', 'queuePositionDidChange', 'queueItemsDidChange', 'playbackStateDidChange', 'shuffleModeDidChange']) {
        try {
          m.addEventListener(ev, () => {
            if (ev === 'shuffleModeDidChange' && m.shuffleMode === 1 && activePlOrder.length) syncUnshuffledOrder(m, activePlOrder);
            if (ev === 'playbackStateDidChange' && m.playbackState === 2) { try { noteFastFirstPlaying(); } catch (e) { /* telemetry only */ } }
            try { srvWaitOnKitEvent(ev, m); } catch (e) { /* server wait watch is best-effort */ }
            try { updateNowPlayingRow(m); } catch (e) { /* panel update is best-effort */ }
          });
        } catch (e) { /* event not offered by this MusicKit */ }
      }
    }
  }
  function mediaDiag(label) {
    const a = playerElement();
    let d = 'no audio element';
    if (a) {
      const b = [];
      try { for (let i = 0; i < a.buffered.length; i++) b.push(`${a.buffered.start(i).toFixed(1)}-${a.buffered.end(i).toFixed(1)}`); } catch (e) { /* no ranges */ }
      const src = String(a.currentSrc || a.src || '').split(':')[0];
      d = `rs=${a.readyState} ns=${a.networkState} paused=${a.paused} t=${Number(a.currentTime).toFixed(2)} dur=${Number(a.duration).toFixed(1)} rate=${a.playbackRate} buf=[${b.join(',')}] err=${a.error ? a.error.code + ' ' + (a.error.message || '') : 'none'} src=${src} keys=${!!a.mediaKeys} decoded=${a.webkitAudioDecodedByteCount}`;
    }
    log(`diag ${label}: ${d}; recent: ${mediaEvents.slice(-8).join(' | ') || 'none'}`);
  }
  // A no-cors request resolves (opaque) whenever the network path to Apple works and rejects when it does not.
  async function netUp() {
    if (navigator.onLine === false) return false;
    const c = new AbortController(); const to = setTimeout(() => c.abort(), 5000);
    try { await fetch('https://amp-api.music.apple.com/v1/storefronts?limit=1&_=' + Date.now(), { mode: 'no-cors', cache: 'no-store', signal: c.signal }); return true; }
    catch (e) { return false; } finally { clearTimeout(to); }
  }
  // The account's storefront decides what can be played; the page's storefront can differ (see checkPreviewOnly).
  const storefront = (m) => m.storefrontCountryCode || m.storefrontId || 'us';

  // ---- catalog availability -------------------------------------------------------------
  // stuck: unavailable songs the queue refused to remove; they are skipped by nextIndex but not retried every second.
  const found = new Set(), missing = new Set(), stuck = new Set();
  let lookupFailures = 0, lookupBusy = false;
  async function lookup(m, ids) {
    for (let k = 0; k < ids.length; k += 100) {
      const part = ids.slice(k, k + 100);
      try {
        const res = await m.api.music(`/v1/catalog/${storefront(m)}/songs`, { ids: part.join(',') });
        const ok = new Set(((res && res.data && res.data.data) || []).map((d) => String(d.id)));
        part.forEach((c) => (ok.has(c) ? found.add(c) : missing.add(c)));
      } catch (e) { lookupFailures++; return false; }
    }
    return true;
  }
  async function checkAhead(m) {
    if (lookupBusy) return;
    const q = m.queue, lo = q.position + 1, hi = Math.min(q.items.length, lo + CFG.ahead);
    const unknown = new Set();
    for (let i = lo; i < hi; i++) { const c = catOf(q.items[i]); if (c && !found.has(c) && !missing.has(c)) unknown.add(c); }
    if (!unknown.size) return;
    lookupBusy = true;
    try { await lookup(m, Array.from(unknown)); } finally { lookupBusy = false; }
  }
  async function removeMissing(m, s) {
    const canRemove = s.st !== 2 || (s.rem > 0 && s.rem <= CFG.removeAtRemaining);
    if (!canRemove) return;
    const q = m.queue;
    let first = -1;
    const gone = (it) => { const c = catOf(it); return missing.has(c) && !stuck.has(c); };
    for (let i = q.position + 1; i < q.items.length; i++) { if (gone(q.items[i])) { first = i; break; } }
    if (first < 0) return;
    let last = first;
    while (last + 1 < q.items.length && gone(q.items[last + 1])) last++;
    const removed = [], failed = [];
    for (let i = last; i >= first; i--) {
      const it = q.items[i], before = q.items.length;
      await race(q.remove(i), 3000);
      if (q.items.length < before) removed.push(it.title); else { failed.push(it.title); stuck.add(catOf(it)); }
    }
    if (removed.length) log(`removed ${removed.length} unavailable song(s) from the queue: ${removed.join(' / ')}`);
    if (failed.length) log(`could not remove ${failed.length} unavailable song(s) from the queue; they are skipped instead: ${failed.join(' / ')}`);
  }

  // ---- queue snapshot and rebuild --------------------------------------------------------
  // Playlist id from an address (p.xxx or pl.xxx), '' when there is none.
  const plIdOf = (url) => { const x = /playlist\/(p\.[A-Za-z0-9]+|pl\.[A-Za-z0-9.-]+)/.exec(url || ''); return x ? x[1] : ''; };
  // The address with the account's storefront in the path (the page can come up on another one, see checkPreviewOnly).
  // Addresses without a country (/library/... after moving inside the page) open on the us storefront when
  // loaded fresh, so the account's country is added to the known paths too.
  function canonicalUrl(url, account) {
    try {
      const u = new URL(url, location.origin); const parts = u.pathname.split('/');
      if (account && /^[a-z]{2}$/.test(account)) {
        if (/^[a-z]{2}$/.test(parts[1] || '')) { if (parts[1] !== account) parts[1] = account; }
        else if (/^(library|playlist|album|home|browse|radio|search|new)$/.test(parts[1] || '')) parts.splice(1, 0, account);
        u.pathname = parts.join('/');
      }
      return u.href;
    } catch (e) { return url; }
  }
  const accountSf = (m) => String((m && m.storefrontCountryCode) || '').toLowerCase();
  // The last full, healthy list of the playlist that was playing. A degraded queue (after a failed recovery) must
  // never replace it: that is how a 1,037-song playlist once became a single song.
  function saveBest(m, s) {
    const pl = plIdOf(location.href);
    if (!pl || s.st !== 2 || !m.queue || !m.queue.items.length) return;
    const all = m.queue.items.map(catOf);
    if (!all.every(Boolean)) return;
    const best = store.get(K.best);
    if (best && best.pl === pl && all.length < best.all.length * 0.9) return;
    store.set(K.best, { pl, acct: acctCache || '', url: canonicalUrl(location.href, accountSf(m)), all, n: all.length, cur: catOf(m.queue.items[s.pos]), rep: m.repeatMode, shuf: intendedShuf(m), at: Date.now() });
  }
  function snapshot(m, startIdx, reason, url) {
    const cur = m.queue.items.map(catOf);
    const dest = url || location.href;
    const rec = { at: Date.now(), url: dest, all: cur.length && cur.every(Boolean) ? cur : null, startIdx, rep: m.repeatMode, shuf: intendedShuf(m), reason, cur: catOf(m.queue.items[startIdx]) };
    const best = store.get(K.best);
    if (best && best.all && plIdOf(dest) === best.pl && cur.length < best.all.length * 0.9) {
      log(`current queue has ${cur.length} songs; keeping the saved list of ${best.all.length}`);
      rec.all = best.all; rec.cur = best.cur; rec.startIdx = Math.max(0, best.all.indexOf(best.cur)); rec.rep = best.rep; rec.shuf = best.shuf;
    }
    store.set(K.restore, rec);
    return rec;
  }
  // url: open this address instead of reloading the current one (used to switch the storefront in the path).
  // Where a reload lands: the playlist that is playing, on the account's storefront. A plain reload of
  // /library/... comes up on the us storefront, and a reload of /kr/home (playlist started from a home card)
  // loses the playlist.
  function reloadTarget(m) {
    const acct = accountSf(m);
    if (!plIdOf(location.href) && activePl && /^[a-z]{2}$/.test(acct)) return `${location.origin}/${acct}/${/^p\./.test(activePl) ? 'library/' : ''}playlist/${activePl}`;
    return canonicalUrl(location.href, acct);
  }
  async function reloadWithRestore(m, startIdx, reason, url) {
    restoring = true;
    const dest = url || reloadTarget(m);
    const rec = snapshot(m, startIdx, reason, dest);
    store.set(K.last, Date.now());
    const move = dest !== location.href;
    log(`${reason}: ${move ? 'opening ' + dest : 'reloading page'}, will resume at queue index ${startIdx} of ${m.queue.items.length} (repeat ${rec.rep})`);
    post('restoring', { url: dest, want: true });
    await sleep(300);
    if (move) location.href = dest; else location.reload();
  }

  // A page that comes up on a storefront other than the account's (for example /us/ after a reload during a
  // network drop) plays only 30-90 s previews of every song while still looking signed in. MusicKit reports
  // this as previewOnly, and the audio source becomes an AudioPreview file instead of the MSE blob.
  let lastPreviewCheck = 0;
  async function checkPreviewOnly(m, s) {
    if (Date.now() - lastPreviewCheck < 15000) return false;
    lastPreviewCheck = Date.now();
    const a = playerElement();
    const preview = m.previewOnly === true || (a && /AudioPreview/i.test(a.currentSrc || a.src || ''));
    if (!preview || !m.isAuthorized) return false;
    let account = (m.storefrontCountryCode || '').toLowerCase();
    try { const r = await m.api.music('/v1/me/storefront'); account = r.data.data[0].id || account; } catch (e) { /* keep the country code */ }
    const prev = store.get('dogakey.lastPreviewFix') || 0;
    if (Date.now() - prev < 10 * 60000) {
      if (!checkPreviewOnly.warned) { checkPreviewOnly.warned = true; log(`still playing previews only (account storefront ${account || '?'}); already tried within 10 minutes, not retrying`); }
      return false;
    }
    store.set('dogakey.lastPreviewFix', Date.now());
    const parts = location.pathname.split('/');
    const pageSf = parts[1] || '?';
    let url = null;
    if (account && /^[a-z]{2}$/.test(parts[1] || '') && parts[1] !== account) { parts[1] = account; url = location.origin + parts.join('/') + location.search; }
    await reloadWithRestore(m, s.pos, `previews only (page storefront ${pageSf}, account ${account || '?'})`, url);
    return true;
  }
  // Catalog ids of the library playlist named in the address, or null when it cannot be read completely.
  async function livePlaylistIds(m, url) {
    const pl = /library\/playlist\/(p\.[A-Za-z0-9]+)/.exec(url || '');
    if (!pl) return null;
    const ids = new Set();
    try {
      let next = `/v1/me/library/playlists/${pl[1]}/tracks?limit=100`;
      for (let n = 0; next && n < 60; n++) {
        const r = await race(m.api.music(next), 15000);
        const d = r && r.data;
        if (!d || !Array.isArray(d.data)) return null;
        d.data.forEach((x) => { rememberTrackMap(x); const pp = (x.attributes && x.attributes.playParams) || {}; ids.add(String(pp.catalogId || pp.id || x.id)); });
        next = d.next;
      }
    } catch (e) { return null; }
    return ids.size ? ids : null;
  }
  // Fast start reports how its background fill ended here (see fastQueue).
  let fillState = null;
  // Rebuilds the saved queue. Returns true only when the whole saved list (minus songs the catalog or the
  // playlist no longer has) is in the queue. A single song from fast start is not a restored queue.
  async function rebuild(m, rec) {
    const recPl = plIdOf(rec && rec.url);
    let all = rec.all, startIdx = rec.startIdx;
    if (rec.cur && all) { const i = all.indexOf(rec.cur); if (i >= 0) startIdx = i; }
    if (all) {
      const unknown = Array.from(new Set(all)).filter((c) => !found.has(c) && !missing.has(c));
      const okLookup = await lookup(m, unknown);
      // The saved list can be older than the playlist: songs removed from it since (for example un-favorited)
      // must not come back. Songs added since are picked up by the next fresh start.
      const live = await livePlaylistIds(m, rec.url);
      const keep = []; let newStart = -1;
      for (let i = 0; i < all.length; i++) {
        if (okLookup && missing.has(all[i])) continue;
        if (live && !live.has(all[i])) continue;
        if (newStart < 0 && i >= startIdx) newStart = keep.length;
        keep.push(all[i]);
      }
      if (newStart < 0) newStart = 0;
      // shuffleMode 0 keeps the saved order exactly; turning shuffle on would reshuffle it.
      gset(m, 0, rec.rep); heldShuf = rec.shuf ? 1 : 0;
      // setQueue with ~1000 songs at once comes back with an empty queue, so start with a small block and
      // append the rest. The queue starts at the saved song; with repeat-all the songs before it follow at the
      // end, which is the same cycle. With repeat off they would never play again, so they are left out.
      const order = rec.rep === 2 ? keep.slice(newStart).concat(keep.slice(0, newStart)) : keep.slice(newStart);
      const BLOCK = 100;
      const r0 = await race(m.setQueue({ songs: order.slice(0, BLOCK) }), 30000);
      if (r0 instanceof Error) log(`setQueue of the first ${BLOCK} songs failed on page storefront ${m.storefrontId || '?'} (account ${accountSf(m) || '?'}): ${String(r0.message).slice(0, 200)}`);
      if (m.queue.items.length > 0) {
        if (recPl) activePl = recPl;
        await race(m.play(), 15000);
        let failed = 0;
        for (let i = BLOCK; i < order.length; i += BLOCK) {
          const part = order.slice(i, i + BLOCK);
          let done = false;
          for (let t = 1; t <= 4 && !done; t++) {
            try {
              const before = m.queue.items.length;
              await race(m.playLater({ songs: part }), 30000);
              if (m.queue.items.length < before + part.length) throw new Error(`queue grew by ${m.queue.items.length - before} of ${part.length}`);
              done = true;
            } catch (e) { log(`adding songs ${i}-${i + BLOCK} failed (try ${t}): ${e && e.message}`); await sleep(3000 * t); }
          }
          if (!done) failed++;
        }
        const got = m.queue.items.length;
        const ok = failed === 0 && got >= order.length * 0.98;
        if (live && live.size) {
          activePlOrder = Array.from(live).filter((c) => !missing.has(c));
          syncUnshuffledOrder(m, activePlOrder);
        }
        log(`restored ${got} of ${order.length} songs (${all.length - keep.length} unavailable dropped), resumed at ${newStart} of ${keep.length}${ok ? '' : '; INCOMPLETE, ' + failed + ' block(s) failed'}`);
        return ok;
      }
      log(`rebuilding ${order.length} songs left an empty queue; trying the playlist from the address`);
    }
    const pl = plIdOf(rec.url);
    if (!pl) { log('queue could not be restored: no playlist in the saved address'); return false; }
    gset(m, rec.shuf ? 1 : 0, rec.rep);
    fillState = null;
    await race(m.setQueue({ playlist: pl }), 20000);
    if (m.queue.items.length > 0) activePl = pl;
    await race(m.play(), 15000);
    // fast start fills the rest in the background; the restore counts only when that fill is complete
    const t0 = Date.now();
    while (fillState && !fillState.done && Date.now() - t0 < 240000) await sleep(2000);
    const ok = !!(fillState && fillState.done && fillState.complete);
    log(`restarted playlist ${pl}: ${m.queue.items.length} songs, ${ok ? 'complete' : 'INCOMPLETE'}`);
    return ok;
  }
  function showResumeButton(m) {
    if (document.getElementById('dogakey-resume')) return;
    const b = document.createElement('button');
    b.id = 'dogakey-resume';
    b.textContent = '▶ Resume playback (dogakey)';
    b.style.cssText = 'position:fixed;right:16px;bottom:96px;z-index:2147483647;padding:12px 18px;border-radius:10px;border:0;background:#fa2d48;color:#fff;font:600 15px system-ui;box-shadow:0 4px 16px rgba(0,0,0,.3);cursor:pointer';
    b.onclick = async () => { b.remove(); await race(m.play(), 10000); };
    document.body.appendChild(b);
    log('browser blocked automatic playback after reload; showing a resume button');
  }
  // The saved list is removed only after a restore has really completed. It survives failed attempts, page
  // reloads and sign-outs (a sign-in can come hours later), and is dropped only after restoreValidMs.
  let pendingRestore = false, lastRestoreTry = 0;
  const keepAliveRestore = () => post('restoring', { url: location.href, want: true });
  function restoreRecord() {
    const rec = store.get(K.restore);
    if (rec) return rec;
    const b = store.get(K.best);
    if (!b || !b.all) return null;
    return { at: Date.now(), url: b.url, all: b.all, startIdx: 0, cur: b.cur, rep: b.rep, shuf: b.shuf, reason: 'queue lost; saved list' };
  }
  // A restore is wanted when a saved list exists and the playlist open now is that playlist with a queue that is
  // much shorter than the saved one (empty after a sign-out or reload, or degraded by a failed recovery).
  // A different playlist or song chosen by the user, or a complete queue, means nothing to restore.
  function restoreWanted(m) {
    const rec = restoreRecord();
    if (!rec) return false;
    const best = store.get(K.best);
    if (!best || !best.all) return true;
    if (best.acct && acctCache && best.acct !== acctCache) return false; // another account: never restore its list
    if (plIdOf(location.href) !== best.pl) return false;
    return !!m && !!m.queue && m.queue.items.length < best.all.length * 0.9;
  }
  // Rebuilds the queue in this page (the player is ready). Retries; keeps the saved list when it fails.
  async function restoreInPlace(m, rec) {
    restoring = true;
    let ok = false;
    try {
      for (let attempt = 1; attempt <= 3 && !ok && ready(m); attempt++) {
        keepAliveRestore();
        try { ok = await rebuild(m, rec); } catch (e) { log(`restore attempt ${attempt} failed: ${e && e.message}`); }
        if (!ok) { log(`restore attempt ${attempt} incomplete; trying again`); await sleep(10000); }
      }
      if (ok) {
        store.del(K.restore); pendingRestore = false;
        let played = false;
        for (let i = 0; i < 12 && !played; i++) { played = m.playbackState === 2; if (!played) await sleep(1000); }
        if (!played) showResumeButton(m);
        log(`restore complete: ${m.queue.items.length} songs${played ? ', playing' : ''}`);
      } else {
        pendingRestore = true;
        if (rec) store.set(K.restore, rec);
        log('restore not complete; the saved list is kept and retried');
      }
    } finally { restoring = false; started = true; lastPlayPos = m ? m.queue.position : -1; selfUntil = Date.now() + 30000; lastSt = -1; lastT = -1; lastTrackKey = ''; badSince = 0; stage = 0; stageAt = 0; resetNoSound(); }
    return ok;
  }
  async function restoreIfPending() {
    const rec = store.get(K.restore);
    if (!rec) return;
    if (Date.now() - rec.at > CFG.restoreValidMs) { store.del(K.restore); log(`found an old restore request (over ${Math.round(CFG.restoreValidMs / 86400000)} days); ignored`); return; }
    if (userPaused) { pendingRestore = true; log('paused by the user before this page was loaded; the saved list is kept and nothing is played until the user plays'); return; }
    restoring = true;
    keepAliveRestore();
    // Rebuilding while offline leaves an empty queue, and the page may look signed out: wait for the network first.
    for (let i = 0; i < 600 && !(await netUp()); i++) { if (i === 0) log('network is down after reload; waiting before restoring the queue'); if (i % 5 === 0) keepAliveRestore(); await sleep(1000); }
    let m = null;
    for (let i = 0; i < 120 && !ready(m = kit()); i++) { if (i % 5 === 0) keepAliveRestore(); await sleep(1000); }
    if (!ready(m)) {
      // Signed out: never reload (a reload would break the sign-in). The list stays saved; tick() restores it after sign-in.
      if (m && m.isAuthorized === false) { restoring = false; started = true; pendingRestore = true; log('signed out after reload; the saved list is kept until sign-in'); return; }
      const tries = (rec.tries || 0) + 1;
      if (tries <= 2) { log(`player not signed in/ready after reload (try ${tries}); reloading again`); store.set(K.restore, Object.assign({}, rec, { tries, at: Date.now() })); keepAliveRestore(); await sleep(300); location.reload(); return; }
      restoring = false; started = true; pendingRestore = true;
      log('player not ready after reload; the saved list is kept and restored after sign-in');
      return;
    }
    if (!acctCache) acctCache = await acctKey(m);
    if (!restoreWanted(m)) { store.del(K.restore); restoring = false; started = true; log('nothing to restore (queue complete, another playlist, or another account)'); return; }
    // Open the playlist's own address (with the account's storefront) before restoring; it is what was playing.
    const want = canonicalUrl(rec.url, accountSf(m));
    if (new URL(want).pathname !== location.pathname && (rec.navs || 0) < 3) {
      store.set(K.restore, Object.assign({}, rec, { url: want, navs: (rec.navs || 0) + 1, at: Date.now() }));
      log(`address is not the playlist's own; opening ${want}`);
      keepAliveRestore(); await sleep(300); location.href = want; return;
    }
    restoring = false;
    await restoreInPlace(m, rec);
  }

  // ---- watch loop --------------------------------------------------------------------------
  let restoring = false, started = false;
  // userPaused: the user paused (kept in storage across reloads and restarts until playback runs again).
  // selfUntil: the guard itself is pausing/seeking/switching songs until then, so a pause then is not the user's.
  let userPaused = !!store.get('dogakey.userPaused'), lastSt = -1, selfUntil = 0;
  let lastT = -1, lastTimeFrozen = false, lastTrackKey = '', noSoundSince = 0, badSince = 0, stage = 0, stageAt = 0, noSoundStage = 0, noSoundStageAt = 0, lastPlayPos = -1, lastHb = 0, lastAhead = 0, ticking = false, tickStart = 0;
  function resetNoSound() { noSoundSince = 0; noSoundStage = 0; noSoundStageAt = 0; }
  let netDown = false, lastNetCheck = 0;

  // ---- circuit breaker ----------------------------------------------------------------------
  const BACKOFF_MS = [0, 0, 60e3, 120e3, 300e3, 900e3];
  let fails = 0, nextOk = 0, healthySince = 0;
  const canSkip = () => fails < 2;
  function recoveryAllowed() { return Date.now() >= nextOk; }
  function noteRecovery(kind) {
    fails++;
    const wait = BACKOFF_MS[Math.min(fails, BACKOFF_MS.length - 1)];
    nextOk = Date.now() + wait;
    log(`recovery #${fails} (${kind}); ${canSkip() ? '' : 'no more skipping; '}next recovery allowed ${wait ? 'in ' + Math.round(wait / 1000) + ' s' : 'now'}`);
    store.set('dogakey.breaker', { fails, nextOk });
  }
  function noteHealthy(s, timeFrozen) {
    if (s.st === 2 && !timeFrozen) {
      if (!healthySince) healthySince = Date.now();
      if (fails && Date.now() - healthySince >= 60000) { log(`playing normally for 60 s; failure count ${fails} reset`); fails = 0; nextOk = 0; store.del('dogakey.breaker'); }
    } else healthySince = 0;
  }
  // The breaker survives page reloads (a reload is a recovery, the next page must not start from zero).
  { const b = store.get('dogakey.breaker'); if (b && typeof b.fails === 'number') { fails = b.fails; nextOk = b.nextOk || 0; } }

  // ---- signed out -----------------------------------------------------------------------------
  let signedOutAt = 0, graceUntil = 0;
  // Manual sign-out vs. a sign-out the user did not ask for. This is a shared computer: a manual sign-out must
  // leave nothing behind (no saved list, no restore), and a list is only ever restored for the same account.
  let manualSignOutAt = 0, signOutDecided = false, acctCache = '', acctPending = false;
  let songRowClickAt = 0;
  const SIGNOUT_TEXT = /^(로그아웃|sign\s*out|log\s*out)$/i;
  function noteSongRowClick(e) {
    const t = e && e.target;
    if (!t || typeof t.closest !== 'function') return;
    if (t.closest('[data-testid="track-play-button"], .songs-list-row')) {
      if (sw) srvWaitExit('user-song-click');
      if (activePl && plIdOf(location.href) === activePl) songRowClickAt = Date.now();
    } else if (e.type === 'click') {
      songRowClickAt = 0;
    }
    if (e.type === 'click' && t.closest('button[data-testid="up-next-button"]')) {
      setTimeout(() => { const m = kit(); if (m) try { updateNowPlayingRow(m); } catch (err) { /* ignore */ } }, 150);
    }
  }
  document.addEventListener('click', (e) => {
    noteSongRowClick(e);
    const el = e.target && e.target.closest ? e.target.closest('button,a,li,[role=menuitem],[role=button]') : null;
    const text = el ? String(el.textContent || el.getAttribute('aria-label') || '').trim() : '';
    if (text && text.length <= 20 && SIGNOUT_TEXT.test(text)) { manualSignOutAt = Date.now(); log('sign-out menu clicked by the user'); }
  }, true);
  document.addEventListener('dblclick', noteSongRowClick, true);
  // Hash of the account token (never the token itself), to tell accounts apart.
  async function acctKey(m) {
    try {
      const t = m && m.musicUserToken; if (!t) return '';
      const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(t)));
      return Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 24);
    } catch (e) { return ''; }
  }
  function banner(show) {
    let b = document.getElementById('dogakey-signedout');
    if (!show) { if (b) b.remove(); return; }
    if (b || !document.body) return;
    b = document.createElement('div'); b.id = 'dogakey-signedout';
    b.textContent = 'Signed out of Apple Music. dogakey is waiting and will not reload this page. Sign in to continue.';
    b.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);top:12px;z-index:2147483647;padding:10px 16px;border-radius:10px;background:#fa2d48;color:#fff;font:600 14px system-ui;box-shadow:0 4px 16px rgba(0,0,0,.3)';
    document.body.appendChild(b);
  }

  function readState(m) {
    const n = m.nowPlayingItem;
    const itemId = n ? (catOf(n) || String(n.id || '') || String(n.title || '')) : '';
    return { st: m.playbackState, t: m.currentPlaybackTime, rem: m.currentPlaybackTimeRemaining, pos: m.queue.position, len: m.queue.items.length, rep: m.repeatMode, title: n ? n.title : null, trackKey: `${m.queue.position}:${itemId}` };
  }
  function nextIndex(m, s) {
    if (s.rep === 1) return s.pos;
    let n = s.pos + 1;
    while (n < s.len && missing.has(catOf(m.queue.items[n]))) n++;
    if (n >= s.len) return s.rep === 2 ? 0 : -1;
    return n;
  }

  // Last resort when nothing is playing and the normal recovery cannot act (empty queue, signed-out player,
  // resume button ignored): start the remembered playlist again, alternating an in-place restart with a page
  // reload, at most once a minute and without any upper limit on attempts.
  let lastRevive = 0, reviveTries = 0, deadSince = 0, resumeSince = 0, lastResumePlay = 0, lastHome = 0;
  async function reviveFromScratch(m, why) {
    if (Date.now() - lastRevive < 60000) return;
    if (Date.now() < graceUntil || !recoveryAllowed()) return;
    lastRevive = Date.now();
    const home = store.get(K.home);
    if (home && home.acct && acctCache && home.acct !== acctCache) { log(`${why}; the remembered playlist belongs to another account, not starting it`); return; }
    noteRecovery('restart from remembered address');
    const pl = home && /playlist\/(p\.[A-Za-z0-9]+|pl\.[A-Za-z0-9.-]+)/.exec(home.url);
    reviveTries++;
    log(`${why}; starting again from the remembered address (attempt ${reviveTries})`);
    if (ready(m) && pl && reviveTries % 2 === 1) {
      try {
        gset(m, home.shuf ? 1 : 0, home.rep);
        await race(m.setQueue({ playlist: pl[1] }), 20000);
        await race(m.play(), 15000);
        if (m.playbackState === 2 || m.playbackState === 1) { deadSince = 0; resumeSince = 0; return; }
      } catch (e) { log(`in-place restart failed: ${e && e.message}`); }
    }
    const url = home ? home.url : location.href;
    store.set(K.restore, { at: Date.now(), url, all: null, startIdx: 0, rep: home ? home.rep : 2, shuf: home ? home.shuf : 1, reason: why });
    store.set(K.last, Date.now());
    restoring = true;
    post('restoring', { url, want: true });
    await sleep(300);
    location.href = url;
  }

  // The address that opens the account's own storefront, or null when the page already is on it (or unknown).
  function storefrontMismatch(m) {
    const acct = accountSf(m);
    if (!acct || !m.isAuthorized) return null;
    const cur = (location.pathname.split('/')[1] || '').toLowerCase();
    if (!/^[a-z]{2}$/.test(cur) || cur === acct) return null;
    return canonicalUrl(location.href, acct);
  }

  async function tick() {
    try { watchMedia(kit()); } catch (e) { /* diagnostics only */ }
    try { installDialogWatch(); } catch (e) { /* dialog watch is best-effort */ }
    const m = kit();
    if (restoring) { resetNoSound(); heartbeat(false); return; }
    applyPrefs(m); trackPrefs(m);
    if (ready(m)) { try { updateNowPlayingRow(m); } catch (e) { /* panel update is best-effort */ } }
    if (m) {
      const a = m.isAuthorized === true;
      if (authSeen === true && !a) authFastTrigger('signed-out', 'isAuthorized true -> false');
      authSeen = a;
    }
    if (m && m.isAuthorized === false && started) {
      // Really signed out: reloading cannot sign in and would interrupt the user. Wait.
      resetNoSound();
      heartbeat(false);
      if (!signedOutAt) { signedOutAt = Date.now(); acctCache = ''; log('signed out of Apple Music; waiting for sign-in, no reloads'); }
      if (!signOutDecided) {
        signOutDecided = true;
        if (Date.now() - manualSignOutAt < 60000) {
          // The user signed out on purpose: forget the list, so nothing is restored for whoever signs in next.
          store.del(K.restore); store.del(K.best); store.del(K.home); store.del(K.log); store.del('dogakey.lastStage2'); store.del('dogakey.userPaused');
          pendingRestore = false; userPaused = false;
          log('signed out by the user: saved list deleted, nothing will be restored');
        } else {
          // Not the user's doing (expired session, network, page): keep the list for restore after sign-in.
          if (store.get(K.best) && !store.get(K.restore)) store.set(K.restore, restoreRecord());
          pendingRestore = true;
          log('signed out without the user: saved list kept for restore after sign-in');
        }
      }
      banner(true);
      return;
    }
    if (signedOutAt && ready(m)) { signedOutAt = 0; signOutDecided = false; graceUntil = Date.now() + 120000; resetNoSound(); banner(false); log('signed in again; leaving the player alone for 2 minutes'); }
    if (ready(m) && !acctCache) acctCache = await acctKey(m); // before any restore decision below
    if (!ready(m)) {
      resetNoSound();
      // No player, or signed out: nothing to revive here (a reload or a new address would break the sign-in).
      if (!m || m.isAuthorized === false) { heartbeat(false); return; }
      if (!started || userPaused) { heartbeat(false); return; }
      heartbeat(true);
      if (!deadSince) deadSince = Date.now();
      if (Date.now() - deadSince > 60000) { deadSince = Date.now(); await reviveFromScratch(null, 'player not signed in/ready for 60 s'); }
      return;
    }
    {
      const st = readState(m).st;
      if (sw && st === 3 && Date.now() > selfUntil) {
        userPaused = true; store.set('dogakey.userPaused', true);
        log('paused by the user; nothing is played automatically until the user plays again');
        srvWaitExit('user-pause');
      }
      if (st === 3 && lastSt === 2 && Date.now() > selfUntil && !userPaused) { userPaused = true; store.set('dogakey.userPaused', true); log('paused by the user; nothing is played automatically until the user plays again'); }
      if (st === 2 && userPaused) { userPaused = false; store.del('dogakey.userPaused'); resetNoSound(); lastT = -1; lastTrackKey = ''; badSince = 0; stage = 0; stageAt = 0; log('playing again (started by the user)'); }
      lastSt = st;
    }
    if (userPaused) { resetNoSound(); heartbeat(false); return; }
    // Signed in (again) after a failed restore or a sign-out: rebuild the saved list, after the grace period.
    if ((pendingRestore || store.get(K.restore)) && Date.now() >= graceUntil && !restoring && Date.now() - lastRestoreTry > 60000) {
      if (restoreWanted(m)) {
        lastRestoreTry = Date.now();
        log('restoring the saved list (signed in / queue short)');
        await restoreInPlace(m, restoreRecord());
        return;
      }
      store.del(K.restore); pendingRestore = false;
    }
    // Signed in on another country's page (for example /us/ after a sign-in): open the account's own storefront.
    // Only while nothing plays, and at most 3 times in 10 minutes, so a redirect loop cannot continue.
    const sfWant = storefrontMismatch(m);
    if (sfWant && readState(m).st !== 2) {
      const sf = store.get(K.sfFix) || { at: 0, n: 0 };
      const recent = Date.now() - sf.at < 600000;
      if (!recent || sf.n < 3) {
        resetNoSound();
        store.set(K.sfFix, { at: Date.now(), n: recent ? sf.n + 1 : 1 });
        log(`signed in on another storefront's page; opening the account storefront: ${sfWant}`);
        location.href = sfWant;
        return;
      }
    }
    const s = readState(m);
    if (sw) {
      if (Date.now() > selfUntil && (s.pos !== sw.pos || s.trackKey !== sw.trackKey)) {
        srvWaitExit('user-track-change');
      } else {
        srvWaitRenderBanner();
        resetNoSound();
        heartbeat(true);
        return;
      }
    }
    if (s.st === 2) {
      started = true; lastPlayPos = s.pos; deadSince = 0; resumeSince = 0;
      const b = document.getElementById('dogakey-resume'); if (b) b.remove();
      if (Date.now() - lastHome > 30000 && /\/playlist\//.test(location.pathname)) { lastHome = Date.now(); store.set(K.home, { url: location.href, rep: s.rep, shuf: intendedShuf(m), acct: acctCache || '' }); saveBest(m, s); }
    }
    if (started && s.len === 0) {
      resetNoSound();
      heartbeat(true);
      if (!deadSince) deadSince = Date.now();
      if (Date.now() - deadSince > 20000) { deadSince = Date.now(); await reviveFromScratch(m, 'queue is empty'); }
      return;
    }
    if (started && s.len > 0 && s.st !== 2 && document.getElementById('dogakey-resume')) {
      resetNoSound();
      heartbeat(true);
      if (!resumeSince) resumeSince = Date.now();
      if (Date.now() - lastResumePlay > 15000) { lastResumePlay = Date.now(); await race(m.play(), 10000); }
      if (Date.now() - resumeSince > 180000) { resumeSince = Date.now(); await reviveFromScratch(m, 'resume button not accepted for 3 minutes'); }
      return;
    }
    const finished = s.rep === 0 && [0, 4, 5, 9, 10].includes(s.st) && s.len > 0 && Math.max(lastPlayPos, s.pos) >= s.len - 1;
    const active = started && s.len > 0 && s.st !== 3 && !finished;
    heartbeat(active);
    if (!started || s.len === 0) { resetNoSound(); return; }

    if (s.st === 2 && await checkPreviewOnly(m, s)) { resetNoSound(); return; }
    if (Date.now() - lastAhead > 5000) { lastAhead = Date.now(); checkAhead(m); }
    await removeMissing(m, s);

    // planned fresh start at the end of a song
    const last = store.get(K.last) || 0;
    if (!last) store.set(K.last, Date.now());
    if (CFG.refreshHours > 0 && last && s.st === 2 && Date.now() - last >= CFG.refreshHours * 3600e3 && s.rem > 0 && s.rem <= 2) {
      const ni = nextIndex(m, s);
      if (ni < 0) { store.set(K.last, Date.now()); log('planned restart skipped: repeat is off and this is the last song'); }
      else { await reloadWithRestore(m, ni, 'planned restart'); return; }
    }

    const now = Date.now();
    // Reset stall timers and previous playhead when the track changes so rapid skipping
    // never compares playhead positions across different songs.
    const trackChanged = lastTrackKey !== '' && s.trackKey !== lastTrackKey;
    if (trackChanged) {
      badSince = 0;
      stage = 0;
      stageAt = 0;
      lastT = -1;
    }
    lastTrackKey = s.trackKey;

    const timeFrozen = s.st === 2 && lastT >= 0 && Math.abs(s.t - lastT) < 0.05;
    lastTimeFrozen = timeFrozen;
    const notPlaying = active && s.st !== 2;
    const sounded = s.st === 2 && (lastT >= 0 ? Math.abs(s.t - lastT) >= 0.05 : s.t >= 0.05);
    lastT = s.st === 2 ? s.t : -1;
    // Count chained no-sound duration only while playback is actively monitored for recovery.
    if (!active || now < graceUntil) {
      resetNoSound();
    } else if (sounded) {
      noSoundSince = now;
      noSoundStage = 0;
      noSoundStageAt = 0;
    } else if (!noSoundSince) {
      noSoundSince = now;
    }

    noteHealthy(s, !sounded);
    const noSoundDur = (active && noSoundSince > 0) ? (now - noSoundSince) : 0;
    const noSound = noSoundDur >= CFG.noSoundMs;
    if (!timeFrozen && !notPlaying && !noSound) {
      badSince = 0; stage = 0; stageAt = 0; netDown = false;
      if (cuAt && now - cuAt > 15000) { cuAt = 0; cuAuthTried = false; }
      return;
    }
    if (!badSince) badSince = now;
    const dur = now - badSince;
    if (now < graceUntil) return; // just signed in: the user is choosing what to play
    if (sw) { resetNoSound(); return; }
    if (srvWaitCheckPending(false)) { resetNoSound(); return; }
    if (er || ar) return; // the license error retry / sign-in check owns the recovery until it hands over

    // While the network is down, skipping or reloading only makes things worse: wait, then resume in place.
    if (dur > 3000 || netDown || noSound) {
      if (now - lastNetCheck > 3000) {
        lastNetCheck = now;
        const up = await netUp();
        if (!up) { if (!netDown) log(`network is down (state ${s.st}, ${s.title}); waiting instead of skipping or reloading`); netDown = true; badSince = now; stage = 0; resetNoSound(); return; }
        if (netDown) { netDown = false; log('network is back; resuming playback'); badSince = now; stage = 0; resetNoSound(); await race(m.play(), 10000); return; }
      } else if (netDown) { resetNoSound(); return; }
    }

    // Every recovery below goes through the circuit breaker (see noteRecovery).
    if (stage === 0 && notPlaying && s.st === 4 && dur > CFG.stoppedMs) {
      if (!recoveryAllowed()) return;
      const ni = canSkip() ? nextIndex(m, s) : s.pos;
      if (ni >= 0) {
        selfUntil = now + 15000; stage = 1; stageAt = now; noteRecovery('stopped');
        log(`stopped for ${CFG.stoppedMs / 1000}s at index ${s.pos} (${s.title}); moving to index ${ni}`);
        await race(m.changeToMediaAtIndex(ni), 10000);
        lastTrackKey = readState(m).trackKey;
        lastT = -1;
      }
    } else if (stage === 0 && notPlaying && dur > CFG.notPlayingMs) {
      if (!recoveryAllowed()) return;
      stage = 1; stageAt = now; noteRecovery('not playing');
      log(`not playing for ${CFG.notPlayingMs / 1000}s (state ${s.st}, index ${s.pos}, ${s.title}); calling play()`);
      await race(m.play(), 10000);
    } else if (stage === 0 && timeFrozen && dur > CFG.frozenMs) {
      if (!recoveryAllowed()) return;
      selfUntil = now + 20000; stage = 1; stageAt = now; noteRecovery('clock frozen');
      log(`clock frozen for ${CFG.frozenMs / 1000}s at ${Math.round(s.t)}s (${s.title}); nudging the playhead, then restarting the audio element if needed`);
      appendTail('clock-frozen');
      mediaDiag('before audio restart');
      if (window.__dogakeyDiag) window.__dogakeyDiag.dump('clock-frozen');
      const a = playerElement();
      if (a && await nudgePlayhead(a)) return;
      if (a) { try { a.pause(); await sleep(500); await race(a.play(), 4000); } catch (e) { /* replay failed; step 3 follows */ } }
    } else if (stage === 1 && now - stageAt > CFG.stage2Ms) {
      if (!recoveryAllowed()) return;
      if (await authBeforeReload(m)) return;
      stage = 2; noteRecovery('reload page');
      // Resume on the same song unless the same song already needed this within 15 minutes (and skipping is still allowed).
      const prev = store.get('dogakey.lastStage2') || {};
      let idx = s.pos;
      if (canSkip() && prev.pos === s.pos && prev.title === s.title && now - prev.at < 15 * 60000) idx = nextIndex(m, s) >= 0 ? nextIndex(m, s) : s.pos;
      store.set('dogakey.lastStage2', { at: now, pos: s.pos, title: s.title });
      mediaDiag('before reload');
      await reloadWithRestore(m, idx, `still not playing (state ${s.st})`);
    } else if (noSound && noSoundStage === 0) {
      if (!recoveryAllowed()) return;
      noSoundStage = 1; noSoundStageAt = now; noteRecovery('no sound');
      log(`no sound for ${Math.round(noSoundDur / 1000)}s across track changes (state ${s.st}, index ${s.pos}, ${s.title}); calling play()`);
      mediaDiag('before no-sound play');
      await race(m.play(), 10000);
    } else if (noSound && noSoundStage === 1 && now - noSoundStageAt > CFG.stage2Ms) {
      if (!recoveryAllowed()) return;
      if (await authBeforeReload(m)) { resetNoSound(); return; }
      noSoundStage = 2; noteRecovery('reload page');
      mediaDiag('before reload');
      await reloadWithRestore(m, s.pos, `no sound for ${Math.round(noSoundDur / 1000)}s (state ${s.st})`);
    }
  }

  // Seen in the field: the playhead sits at the very start of a buffered range (t=6340.09, buf 6340.0-6616.8),
  // readyState stays 2 and nothing advances although the data is there. A small forward seek inside the
  // range makes the decoder start from the next frame; restarting the element does not.
  async function nudgePlayhead(a) {
    try {
      const t0 = a.currentTime;
      let end = -1;
      for (let i = 0; i < a.buffered.length; i++) if (a.buffered.start(i) <= t0 + 0.05 && t0 < a.buffered.end(i)) end = a.buffered.end(i);
      if (end < 0 || end - t0 < 0.6) { log(`nudge skipped: t=${t0.toFixed(2)} is not inside a buffered range`); return false; }
      a.currentTime = Math.min(t0 + 0.3, end - 0.3);
      await sleep(3000);
      const t1 = a.currentTime, ok = t1 > t0 + 0.5 && !a.paused;
      log(`nudge: t ${t0.toFixed(2)} -> ${t1.toFixed(2)} after 3 s, rs=${a.readyState}; ${ok ? 'playing again' : 'still stuck, restarting the audio element'}`);
      return ok;
    } catch (e) { log(`nudge failed: ${e && e.message}`); return false; }
  }

  // The last appends the appendlog observer saw (key ID of each init/media segment, its decode time, the offset and
  // the buffered end at that moment), to tell an old-key period at the stall point from a key ID mismatch on the
  // next song. Key IDs are the first 8 hex digits only.
  function appendTail(at) {
    const al = window.__dogakeyAppendLog;
    if (!al || typeof al.last !== 'function') { log(`fastfix append-tail: [${at}] appendlog not installed`); return; }
    try {
      const z = (n, w = 2) => String(n).padStart(w, '0');
      const wall = (ms) => { const d = new Date(ms); return `${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}.${z(d.getMilliseconds(), 3)}`; };
      const v = (x) => (x == null ? '-' : x);
      const list = al.last(30).slice(-20);
      const parts = list.map((e) => `#${e.seq} ${e.kind} ${e.kid} ${v(e.baseDecodeSec)} ${v(e.timestampOffset)} ${v(e.bufferedEnd)} ${wall(e.wallMs)}`);
      log(`fastfix append-tail: [${at}] n=${list.length} #seq kind kid tfdtSec tsOff bufEnd wall: ${parts.join(' | ') || 'none'}`);
    } catch (e) { log(`fastfix append-tail: [${at}] failed: ${e && e.message}`); }
  }

  // ---- fast fix after waitingforkey -------------------------------------------------------------
  // Seen in the field: during a song change the element fires waitingforkey, the key arrives ~240 ms later,
  // one timeupdate and a waiting follow, and then playing never comes (rs=2, not paused, data buffered).
  // A nudge or an audio element restart does not help; only reloading the song or the page does.
  // Instead of waiting 10 s for the frozen-clock check and going through nudge and element restart, this
  // watches the 3 s after a mid-stream waitingforkey and then (1) reloads the current song in MusicKit,
  // (2) reloads the page if that did not get the clock moving within another 3 s.
  // A waitingforkey right after page load (element time < 5 s) is the normal first key request and is ignored.
  // It shares the guard's state: it does not run while the guard restores or already recovers (stage != 0),
  // it sets stage/selfUntil so the frozen-clock check does not start a second recovery meanwhile, and it runs at
  // most twice in a row for the same song and 3 times in 60 s. Step 1 is bounded by those limits only; the page
  // reload of step 2 counts in the circuit breaker like any reload and waits for it (the guard's own stage 2
  // then takes over), so a song that keeps failing cannot turn into a reload loop.
  // Step 0 runs before step 1: the stalls end ~0.5 s past the waitingforkey point and a 0.3 s nudge never helped,
  // which fits frames of the previous key period that can no longer be decrypted. A jump clearly past that point
  // (stall position +2 s, then +5 s, each only inside the buffered data) may let the decoder go on without a
  // song reload. Each jump gets step0Ms to show progress; a jump outside the buffered data is skipped.
  const FASTFIX = { watchMs: 3000, step0Seeks: [2, 5], step0Ms: 2000, step1Ms: 3000, pollMs: 250, minT: 5, progress: 1.0, sameSong: 2, sameSongResetMs: 15 * 60000, perWindow: 3, windowMs: 60000 };
  const FF_KEY = 'dogakey.fastfix';
  let ff = null; // { a, at, elT0, phase: 'armed' | 'step1', playing, timer }
  function fastfixPlaying(a) {
    if (ff && ff.a === a) ff.playing = Date.now();
  }
  function fastfixLimit(key) {
    const now = Date.now();
    const h = store.get(FF_KEY) || {};
    const runs = (Array.isArray(h.runs) ? h.runs : []).filter((x) => typeof x === 'number' && now - x < FASTFIX.windowMs);
    const n = fastfixSameSongCount(h, key, now);
    if (n >= FASTFIX.sameSong) return `already ran ${n} times in a row for this song`;
    if (runs.length >= FASTFIX.perWindow) return `already ran ${runs.length} times in ${FASTFIX.windowMs / 1000} s`;
    return '';
  }
  function fastfixCount(key) {
    const now = Date.now();
    const h = store.get(FF_KEY) || {};
    const runs = (Array.isArray(h.runs) ? h.runs : []).filter((x) => typeof x === 'number' && now - x < FASTFIX.windowMs);
    runs.push(now);
    store.set(FF_KEY, { runs, key, n: fastfixSameSongCount(h, key, now) + 1, lastAt: now });
  }
  // Runs in a row for the same song; a run more than sameSongResetMs ago no longer counts, so a song that
  // failed twice long ago is not refused for good.
  function fastfixSameSongCount(h, key, now) {
    if (h.key !== key || typeof h.lastAt !== 'number' || now - h.lastAt > FASTFIX.sameSongResetMs) return 0;
    return h.n || 0;
  }
  function fastfixArm(a) {
    if (ff || sw) return;
    if (srvWaitCheckPending(true)) return;
    const m = kit();
    if (!ready(m) || !started || userPaused || restoring || stage !== 0 || a.paused) return;
    const t = Number(a.currentTime);
    if (!Number.isFinite(t) || t < FASTFIX.minT) return;
    const s = readState(m);
    ff = { a, at: Date.now(), elT0: t, phase: 'armed', playing: 0, timer: null, pos: s.pos, songT: Number(s.t) || 0, title: s.title, key: s.trackKey };
    log(`fastfix armed t=${t.toFixed(2)} song ${ff.songT.toFixed(1)}s index ${s.pos} (${s.title}) rs=${a.readyState}`);
    appendTail('armed');
    fastfixPoll();
  }
  function fastfixEnd() {
    if (ff && ff.timer !== null) clearTimeout(ff.timer);
    ff = null;
  }
  // Moving again: a playing event after the watch started (only while armed), or the element clock (or, after
  // step 1, the song clock) 1 s past where it stood, each only with readyState >= 3. A stalled element still
  // plays out about 0.5 s of buffered audio after waitingforkey (one timeupdate, then rs=2), so a smaller step or
  // a clock check without readyState would take the stall for playback. After step 1 only clock progress counts.
  function fastfixMoved(base, baseSong) {
    const a = ff.a;
    if (a.paused || !(a.readyState >= 3)) return '';
    if (baseSong === undefined && ff.playing) return 'playing event';
    const t = Number(a.currentTime);
    if (Number.isFinite(t) && t - base >= FASTFIX.progress) return `clock +${(t - base).toFixed(2)} s`;
    if (baseSong != null) {
      const m = kit();
      const st = m ? Number(m.currentPlaybackTime) : NaN;
      if (m && m.playbackState === 2 && Number.isFinite(st) && st - baseSong >= FASTFIX.progress) return `song clock +${(st - baseSong).toFixed(2)} s`;
    }
    return '';
  }
  function fastfixPoll() {
    if (!ff) return;
    if (sw) { fastfixEnd(); return; }
    const now = Date.now();
    if (ff.phase === 'armed') {
      const why = fastfixMoved(ff.elT0);
      if (why) { log(`fastfix cleared (playing after ${now - ff.at} ms, ${why})`); fastfixEnd(); return; }
      if (now - ff.at >= FASTFIX.watchMs) {
        if (srvWaitCheckPending(true)) { fastfixEnd(); return; }
        if (srvWaitHasPending()) { ff.timer = setTimeout(fastfixPoll, FASTFIX.pollMs); return; }
        fastfixBegin();
        return;
      }
    } else if (ff.phase === 'step0') {
      // Clock progress only (null: no playing event, no song clock): a seek alone fires playing/timeupdate.
      const why = fastfixMoved(ff.seekBase, null);
      if (why) { log(`fastfix step0 ok seek +${ff.seekN} s after ${now - ff.seekAt} ms (${why}); ${fastfixMediaState(ff.a)} ${fastfixKitState()}`); fastfixRelease(); fastfixEnd(); return; }
      if (now - ff.seekAt >= FASTFIX.step0Ms) { log(`fastfix step0 no progress after seek +${ff.seekN} s (${now - ff.seekAt} ms); ${fastfixMediaState(ff.a)} ${fastfixKitState()}`); appendTail(`step0-fail+${ff.seekN}s`); fastfixStep0Next(); return; }
    } else if (ff.phase === 'step1') {
      const why = fastfixMoved(ff.elT1, ff.songT1);
      if (why) { log(`fastfix step1 ok after ${now - ff.step1At} ms (${why})`); fastfixRelease(); fastfixEnd(); return; }
      if (now - ff.step1At >= FASTFIX.step1Ms) { fastfixStep2().catch((e) => { log(`fastfix step2 failed: ${e && e.message}`); fastfixEnd(); }); return; }
    } else return;
    ff.timer = setTimeout(fastfixPoll, FASTFIX.pollMs);
  }
  // After a successful step the run hands back what it took: stage 1 at once instead of waiting for the next healthy
  // tick (which often has reset it already), and its long selfUntil, so a stall that comes back right away is seen
  // and a pause just after is not taken for the guard's own. A selfUntil set later by something else is kept.
  function fastfixRelease() {
    if (ff && stage === 1 && stageAt === ff.stageAt) { stage = 0; stageAt = 0; }
    if (ff && selfUntil === ff.selfUntil) selfUntil = Date.now() + 3000;
  }
  // MusicKit's view next to the element's, to see whether a seek on the element leaves MusicKit out of step.
  function fastfixKitState() {
    const m = kit();
    if (!m) return 'mk=?';
    const t = Number(m.currentPlaybackTime);
    let idx = '?';
    try { idx = m.queue ? m.queue.position : '?'; } catch (e) { /* queue not readable */ }
    return `mk=${Number.isFinite(t) ? t.toFixed(1) : '?'} idx=${idx} state=${m.playbackState}`;
  }
  function fastfixMediaState(a) {
    const b = [];
    try { for (let i = 0; i < a.buffered.length; i++) b.push(`${a.buffered.start(i).toFixed(2)}-${a.buffered.end(i).toFixed(2)}`); } catch (e) { /* no ranges */ }
    return `t=${Number(a.currentTime).toFixed(2)} rs=${a.readyState} buf=[${b.join(',')}]`;
  }
  // The checks before any recovery step; '' when the step may go on. requireIdle: the guard must not be
  // recovering yet (first step of a run); later steps of the same run own stage 1 themselves.
  function fastfixHold(m, requireIdle) {
    if (!ready(m) || restoring || userPaused || (requireIdle && stage !== 0)) return restoring ? 'restoring' : userPaused ? 'paused by the user' : !ready(m) ? 'player not ready' : 'guard recovery stage ' + stage + ' running';
    const cur = readState(m);
    if (!Number.isInteger(cur.pos) || cur.pos < 0 || cur.pos !== ff.pos || cur.trackKey !== ff.key) return 'song changed while waiting';
    return '';
  }
  // Start of a recovery run: one count against the shared limits covers step 0, step 1 and step 2.
  function fastfixBegin() {
    if (sw) { fastfixEnd(); return; }
    const m = kit();
    const hold = fastfixHold(m, true);
    if (hold) { log(`fastfix stand-down (${hold})`); fastfixEnd(); return; }
    const lim = fastfixLimit(ff.key);
    if (lim) { log(`fastfix limit: ${lim}; leaving it to the ${CFG.frozenMs / 1000} s frozen-clock check`); fastfixEnd(); return; }
    const now = Date.now();
    // Step 0 takes at most ~4.5 s; step 1 extends selfUntil for its own calls.
    selfUntil = now + 10000; stage = 1; stageAt = now; ff.selfUntil = selfUntil; ff.stageAt = stageAt;
    fastfixCount(ff.key);
    ff.s0From = Number(ff.a.currentTime); ff.s0Left = FASTFIX.step0Seeks.slice();
    fastfixStep0Next();
  }
  function fastfixStep0Next() {
    if (!ff || sw) { fastfixEnd(); return; }
    const a = ff.a;
    if (a.isConnected === false) { log('fastfix stand-down (audio element detached)'); fastfixEnd(); return; }
    const hold = fastfixHold(kit(), false);
    if (hold) { log(`fastfix stand-down (${hold})`); fastfixEnd(); return; }
    while (ff.s0Left.length) {
      const n = ff.s0Left.shift();
      const t = Number(a.currentTime), target = ff.s0From + n;
      let end = -1;
      try { for (let i = 0; i < a.buffered.length; i++) if (a.buffered.start(i) <= target && target < a.buffered.end(i)) end = a.buffered.end(i); } catch (e) { /* no ranges */ }
      if (!(target > t + 0.05) || end < 0) {
        log(`fastfix step0 skip +${n} s: target ${target.toFixed(2)} ${end < 0 ? 'outside the buffered data' : 'not ahead of the playhead'}; ${fastfixMediaState(a)}`);
        continue;
      }
      log(`fastfix step0 seek +${n} s: ${t.toFixed(2)} -> ${target.toFixed(2)} (buffered to ${end.toFixed(2)}) before ${fastfixMediaState(a)} ${fastfixKitState()}`);
      try { a.currentTime = target; } catch (e) { log(`fastfix step0 seek +${n} s failed: ${e && e.message}`); continue; }
      ff.phase = 'step0'; ff.seekN = n; ff.seekAt = Date.now(); ff.seekBase = target; ff.playing = 0;
      log(`fastfix step0 after seek +${n} s: ${fastfixMediaState(a)} ${fastfixKitState()}`);
      ff.timer = setTimeout(fastfixPoll, FASTFIX.pollMs);
      return;
    }
    ff.phase = 'step1-start';
    fastfixStep1().catch((e) => { log(`fastfix step1 failed: ${e && e.message}`); fastfixEnd(); });
  }
  async function fastfixStep1() {
    if (sw) { fastfixEnd(); return; }
    const m = kit();
    const hold = fastfixHold(m, false);
    if (hold) { log(`fastfix stand-down (${hold})`); fastfixEnd(); return; }
    const now = Date.now();
    ff.phase = 'step1'; ff.playing = 0;
    // changeToMediaAtIndex, an optional seek and play() can take up to 16 s together.
    selfUntil = now + 25000; stage = 1; stageAt = now; ff.selfUntil = selfUntil; ff.stageAt = stageAt;
    log(`fastfix step1 retry-song index ${ff.pos} at ${ff.songT.toFixed(1)}s (${ff.title}) after ${now - ff.at} ms without playing`);
    appendTail('step1');
    mediaDiag('fastfix step1');
    // Same call the guard uses for skips and restores; stage stays 1 on abort (the tick resets it once healthy).
    const aborted = () => {
      if (ff && !userPaused && !restoring) return false;
      log(`fastfix step1 aborted (${!ff ? 'watch ended' : userPaused ? 'paused by the user' : 'restoring'})`);
      fastfixEnd();
      return true;
    };
    const srcHead = (el) => String((el && (el.currentSrc || el.src)) || '').slice(0, 40);
    const elBefore = playerElement(), srcBefore = srcHead(elBefore);
    try {
      await race(m.changeToMediaAtIndex(ff.pos), 8000);
      const elAfter = playerElement();
      log(`fastfix step1 pipeline: element same=${elAfter === elBefore ? 'yes' : 'no'} src changed=${srcHead(elAfter) !== srcBefore ? 'yes' : 'no'}`);
      if (aborted()) return;
      if (ff.songT > 5 && typeof m.seekToTime === 'function') { await race(m.seekToTime(ff.songT), 3000); if (aborted()) return; }
      if (m.playbackState !== 2) { await race(m.play(), 5000); if (aborted()) return; }
    } catch (e) { log(`fastfix step1 call failed: ${e && e.message}`); }
    if (!ff) return;
    const a = playerElement() || ff.a;
    ff.a = a; ff.elT1 = Number(a.currentTime) || 0; ff.songT1 = Number(m.currentPlaybackTime) || 0; ff.step1At = Date.now();
    fastfixPoll();
  }
  async function fastfixStep2() {
    if (sw) { fastfixEnd(); return; }
    const m = kit();
    const elapsed = Date.now() - ff.step1At, pos = ff.pos;
    fastfixEnd();
    if (!ready(m) || restoring || stage === 2 || userPaused) { log(`fastfix step2 not needed (${restoring || stage === 2 ? 'reload already running' : userPaused ? 'paused by the user' : 'player not ready'})`); return; }
    if (!recoveryAllowed()) { log(`fastfix step2 held: circuit breaker allows the next recovery in ${Math.round((nextOk - Date.now()) / 1000)} s; the guard's stage 2 reload follows then`); return; }
    stage = 2; noteRecovery('reload page');
    mediaDiag('before reload');
    await reloadWithRestore(m, pos, `fastfix step2 reload (no progress ${elapsed} ms after step1)`);
  }

  // Start step 1 directly when a server-wait play() did not resume playback within 5 s.
  // 서버 응답 뒤 play()가 5초 안에 재생되지 않으면 기존 fastfix step1(곡 다시 불러오기)로 넘긴다.
  function fastfixStep1FromSrvWait(m, a, pos, songT, title, key) {
    if (ff || sw || !ready(m) || restoring || userPaused) return;
    const now = Date.now();
    ff = { a: a || playerElement() || { currentTime: 0, readyState: 0, paused: false, buffered: { length: 0 } }, at: now, elT0: 0, phase: 'step1-start', playing: 0, timer: null, pos, songT: Number(songT) || 0, title, key, selfUntil: 0, stageAt: 0 };
    fastfixStep1().catch((e) => { log(`fastfix step1 failed: ${e && e.message}`); fastfixEnd(); });
  }

  // ---- server wait on unresponsive Apple license/certificate servers ----------------------------
  // Pause local recovery while Apple playback servers do not answer, probe periodically, and resume once reachable.
  // 애플 재생 서버가 무응답일 때 로컬 복구를 멈추고 주기적으로 재확인한 뒤 응답하면 재생을 복구한다.
  const SRV_WAIT = {
    pendingMs: 5000,
    probeDelaysMs: [5000, 10000, 20000, 30000],
    longWaitMs: 30 * 60000,
    longProbeMs: 60000,
    recoverWatchMs: 5000,
    recoverPollMs: 250,
    recoverProgress: 0.5,
    reconnectedShowMs: 3000,
    probeFallbackMs: 5000,
  };
  const SRV_NET_ERR_RE = /^(?:net::)?(ERR_CONNECTION_TIMED_OUT|ERR_CONNECTION_RESET|ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED)$/;
  const SRV_TARGET_HOST_RE = /^play\.(itunes|music)\.apple\.com$/i;
  const SRV_BANNER_ID = 'dogakey-srvwait';
  const swPending = new Map();
  let sw = null;
  let swProbeSeq = 0;
  let swPendingTimer = null;
  let swReconnectedTimer = null;

  const swWord = (v, n = 60) => String(v == null ? '-' : v).replace(/[^\w.:-]/g, '').slice(0, n) || '-';
  const swHostWord = (v, n = 80) => String(v == null ? '-' : v).replace(/[^\w.,-]/g, '').slice(0, n) || '-';
  function swTargetHost(v) {
    const h = String(v || '').toLowerCase();
    return SRV_TARGET_HOST_RE.test(h) ? h : '';
  }
  function swNormErr(err) {
    const m = SRV_NET_ERR_RE.exec(String(err || ''));
    return m ? m[1] : '';
  }
  function swPrunePending(now) {
    for (const [id, rec] of swPending) {
      if (now - rec.startAt > 300000) swPending.delete(id);
    }
  }
  function srvWaitHasPending() {
    swPrunePending(Date.now());
    return swPending.size > 0;
  }
  function srvWaitOldestPending(now) {
    swPrunePending(now);
    let best = null;
    for (const rec of swPending.values()) {
      const pendingMs = Math.max(0, now - rec.startAt);
      if (!best || pendingMs > best.pendingMs) best = { host: rec.host, ep: rec.ep, pendingMs };
    }
    return best;
  }
  function srvWaitIsStalled(m, forceStalled) {
    if (!started || userPaused || restoring || !ready(m)) return false;
    if (forceStalled) return true;
    const s = readState(m);
    const finished = s.rep === 0 && [0, 4, 5, 9, 10].includes(s.st) && s.len > 0 && Math.max(lastPlayPos, s.pos) >= s.len - 1;
    if (finished || s.len === 0) return false;
    if (s.st !== 2 && s.st !== 3) return true;
    if (ff) return true;
    const a = playerElement();
    if (a && !a.paused && a.readyState <= 2) return true;
    if (s.st === 2 && lastTimeFrozen) return true;
    return false;
  }
  function srvWaitCheckPending(forceStalled) {
    if (sw) return true;
    const m = kit();
    if (!srvWaitIsStalled(m, forceStalled)) return false;
    const oldest = srvWaitOldestPending(Date.now());
    if (!oldest || oldest.pendingMs < SRV_WAIT.pendingMs) return false;
    return srvWaitEnter('pending', oldest);
  }
  function srvWaitSchedulePendingCheck() {
    if (swPendingTimer !== null) { clearTimeout(swPendingTimer); swPendingTimer = null; }
    if (sw || !swPending.size) return;
    const now = Date.now();
    const oldest = srvWaitOldestPending(now);
    if (!oldest) return;
    const wait = Math.max(0, SRV_WAIT.pendingMs - oldest.pendingMs);
    swPendingTimer = setTimeout(() => {
      swPendingTimer = null;
      srvWaitCheckPending(false);
    }, wait);
  }

  // Render the fixed Korean top banner showing probe count, elapsed time, and an immediate retry button.
  // 확인 횟수·경과 시간·즉시 재시도 버튼을 담은 상단 고정 한국어 알림 띠를 표시한다.
  function srvWaitHideBanner() {
    if (swReconnectedTimer !== null) { clearTimeout(swReconnectedTimer); swReconnectedTimer = null; }
    try {
      const b = document && typeof document.getElementById === 'function' ? document.getElementById(SRV_BANNER_ID) : null;
      if (b && typeof b.remove === 'function') b.remove();
    } catch (e) { /* banner removal is best-effort */ }
  }
  function srvWaitEnsureBanner() {
    if (!document || !document.body || typeof document.createElement !== 'function') return null;
    let b = typeof document.getElementById === 'function' ? document.getElementById(SRV_BANNER_ID) : null;
    if (!b) {
      b = document.createElement('div');
      b.id = SRV_BANNER_ID;
      b.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);top:12px;z-index:2147483647;display:inline-flex;align-items:center;gap:12px;white-space:nowrap;max-width:calc(100vw - 24px);padding:10px 16px;border-radius:10px;background:#fa2d48;color:#fff;font:600 14px system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.35)';
      const textEl = document.createElement('span');
      textEl.id = SRV_BANNER_ID + '-text';
      const btn = document.createElement('button');
      btn.id = SRV_BANNER_ID + '-retry';
      btn.textContent = '지금 다시 시도';
      btn.style.cssText = 'padding:5px 10px;border-radius:6px;border:0;background:rgba(255,255,255,.22);color:#fff;font:600 13px system-ui,sans-serif;cursor:pointer;white-space:nowrap;flex-shrink:0';
      btn.onclick = () => { srvWaitProbeNow(); };
      if (typeof b.appendChild === 'function') {
        b.appendChild(textEl);
        b.appendChild(btn);
      }
      b._textEl = textEl;
      b._btn = btn;
      document.body.appendChild(b);
    }
    return b;
  }
  function srvWaitRenderBanner() {
    if (!sw) return;
    if (swReconnectedTimer !== null) { clearTimeout(swReconnectedTimer); swReconnectedTimer = null; }
    const b = srvWaitEnsureBanner();
    if (!b) return;
    const elapsedMs = Math.max(0, Date.now() - sw.enterAt);
    const elapsedSec = Math.floor(elapsedMs / 1000);
    const msg = elapsedMs >= SRV_WAIT.longWaitMs
      ? `애플 서버가 응답하지 않습니다 — 30분째 응답 없음 (${sw.probes}번째 확인, 경과 ${elapsedSec}초)`
      : `애플 서버가 응답하지 않습니다 — 다시 연결되는지 확인 중입니다 (${sw.probes}번째 확인, 경과 ${elapsedSec}초)`;
    if (b.style) b.style.background = '#fa2d48';
    if (b._textEl) b._textEl.textContent = msg;
    else b.textContent = msg;
    if (b._btn && b._btn.style) b._btn.style.display = '';
  }
  function srvWaitShowReconnected() {
    const b = srvWaitEnsureBanner();
    if (!b) return;
    if (b.style) b.style.background = '#1f8b4c';
    if (b._textEl) b._textEl.textContent = '다시 연결되었습니다';
    else b.textContent = '다시 연결되었습니다';
    if (b._btn && b._btn.style) b._btn.style.display = 'none';
    if (swReconnectedTimer !== null) clearTimeout(swReconnectedTimer);
    swReconnectedTimer = setTimeout(() => {
      swReconnectedTimer = null;
      srvWaitHideBanner();
    }, SRV_WAIT.reconnectedShowMs);
  }

  function srvWaitNextDelay(stateObj, now) {
    if (now - stateObj.enterAt >= SRV_WAIT.longWaitMs) return SRV_WAIT.longProbeMs;
    const idx = Math.min(stateObj.probes, SRV_WAIT.probeDelaysMs.length - 1);
    return SRV_WAIT.probeDelaysMs[idx];
  }
  function srvWaitScheduleProbe(delayOverride) {
    if (!sw || sw.phase !== 'waiting') return;
    if (sw.probeTimer !== null) { clearTimeout(sw.probeTimer); sw.probeTimer = null; }
    const delay = typeof delayOverride === 'number' ? delayOverride : srvWaitNextDelay(sw, Date.now());
    sw.probeTimer = setTimeout(() => {
      if (!sw || sw.phase !== 'waiting') return;
      sw.probeTimer = null;
      srvWaitRunProbe();
    }, delay);
  }
  function srvWaitProbeNow() {
    if (!sw || sw.phase !== 'waiting' || sw.probing) return;
    if (sw.probeTimer !== null) { clearTimeout(sw.probeTimer); sw.probeTimer = null; }
    srvWaitRunProbe();
  }
  function srvWaitRunProbe() {
    if (!sw || sw.phase !== 'waiting' || sw.probing) return;
    sw.probes++;
    sw.probing = true;
    const id = ++swProbeSeq;
    sw.probeId = id;
    sw.probeAt = Date.now();
    srvWaitRenderBanner();
    if (sw.fallbackTimer !== null) { clearTimeout(sw.fallbackTimer); sw.fallbackTimer = null; }
    sw.fallbackTimer = setTimeout(() => {
      srvWaitOnProbeResult({ id, ok: false, status: 0, result: 'timeout', ms: Date.now() - sw.probeAt });
    }, SRV_WAIT.probeFallbackMs);
    if (typeof window.__dogakeySrvWaitProbe === 'function') {
      Promise.resolve().then(() => window.__dogakeySrvWaitProbe({ id, n: sw ? sw.probes : 0, host: sw ? sw.host : '' })).then(
        (res) => srvWaitOnProbeResult(Object.assign({ id }, res || { ok: false, result: 'err-empty', ms: 0 })),
        () => srvWaitOnProbeResult({ id, ok: false, result: 'err-probe', ms: 0 })
      );
    } else {
      console.info(`[dogakey] srv-wait probe-req id=${id} host=${sw.host || 'all'}`);
    }
  }
  function srvWaitOnProbeResult(res) {
    if (!sw || !sw.probing) return;
    if (res && res.id != null && res.id !== sw.probeId) return;
    if (sw.fallbackTimer !== null) { clearTimeout(sw.fallbackTimer); sw.fallbackTimer = null; }
    sw.probing = false;
    sw.lastProbeDoneAt = Date.now();
    const host = swHostWord((res && res.host) || sw.host || 'play.itunes.apple.com,play.music.apple.com', 80);
    const result = swWord(res && res.result, 40);
    const ms = Math.max(0, Math.round(Number(res && res.ms) || 0));
    log(`srv-wait probe n=${sw.probes} host=${host} result=${result} ms=${ms}`);
    if (res && res.ok) {
      srvWaitRecover().catch(() => { if (sw) srvWaitExit('recover-error'); });
      return;
    }
    srvWaitRenderBanner();
    srvWaitScheduleProbe();
  }

  // Call play() once after the server answers; close banner on playback or fall back to fastfix step 1 after 5 s.
  // 서버 응답 뒤 play()를 한 번 호출하고 5초 안에 재생되면 띠를 닫으며, 안 되면 fastfix step1로 넘긴다.
  async function srvWaitRecover() {
    if (!sw || sw.phase !== 'waiting') return;
    sw.phase = 'recovering';
    if (sw.probeTimer !== null) { clearTimeout(sw.probeTimer); sw.probeTimer = null; }
    const m = kit();
    if (!ready(m) || userPaused || restoring) { srvWaitExit('not-ready'); return; }
    if (er) { errRelease(); errEnd(); }
    if (ff) { fastfixRelease(); fastfixEnd(); }
    if (ar) { authFastRelease(); ar = null; }
    const a = playerElement();
    const t0 = Number(m.currentPlaybackTime) || 0;
    const elT0 = a ? (Number(a.currentTime) || 0) : 0;
    selfUntil = Date.now() + 10000;
    const runSw = sw;
    await race(m.play(), SRV_WAIT.recoverWatchMs);
    if (sw !== runSw || sw.phase !== 'recovering') return;
    const watchStart = Date.now();
    while (Date.now() - watchStart < SRV_WAIT.recoverWatchMs) {
      await sleep(SRV_WAIT.recoverPollMs);
      if (sw !== runSw || sw.phase !== 'recovering') return;
      if (userPaused || restoring || !ready(m)) { srvWaitExit('aborted'); return; }
      const curT = Number(m.currentPlaybackTime);
      const curElT = a ? Number(a.currentTime) : NaN;
      const moved = m.playbackState === 2 && (
        (Number.isFinite(curT) && Math.abs(curT - t0) >= SRV_WAIT.recoverProgress) ||
        (a && !a.paused && a.readyState >= 3 && Number.isFinite(curElT) && curElT - elT0 >= SRV_WAIT.recoverProgress)
      );
      if (moved) {
        badSince = 0; stage = 0; stageAt = 0; netDown = false;
        srvWaitExit('recovered', { showReconnected: true });
        return;
      }
    }
    if (sw !== runSw || sw.phase !== 'recovering') return;
    const s = readState(m);
    const pos = s.pos, songT = Number(s.t) || 0, title = s.title, key = s.trackKey;
    srvWaitExit('fallback-step1');
    fastfixStep1FromSrvWait(m, a, pos, songT, title, key);
  }

  function srvWaitEnter(reason, info) {
    if (sw) return false;
    const m = kit();
    if (!started || userPaused || restoring || !ready(m)) return false;
    // Release any recovery stage owned by fastfix, license retry, or authFast before pausing local recovery.
    // 로컬 복구를 멈추기 전에 fastfix·license retry·authFast가 잡은 복구 단계를 되돌린다.
    if (ff) { fastfixRelease(); fastfixEnd(); }
    if (er) { errRelease(); errEnd(); }
    if (ar) { authFastRelease(); ar = null; }
    if (swPendingTimer !== null) { clearTimeout(swPendingTimer); swPendingTimer = null; }
    const now = Date.now();
    const s = readState(m);
    const targetHost = swTargetHost(info && info.host);
    sw = {
      enterAt: now,
      phase: 'waiting',
      host: targetHost,
      probes: 0,
      probing: false,
      probeId: 0,
      probeAt: 0,
      lastProbeDoneAt: 0,
      probeTimer: null,
      fallbackTimer: null,
      uiTimer: null,
      pos: s.pos,
      trackKey: s.trackKey,
    };
    const host = swWord(targetHost || (info && info.host), 80);
    const ep = swWord(info && info.ep, 40);
    const pendingMs = Math.max(0, Math.round(Number(info && info.pendingMs) || 0));
    const extra = reason === 'net-err' ? ` err=${swWord(info && info.err, 40)}`
      : reason === 'http-5xx' ? ` status=${Number(info && info.status) || 500}` : '';
    log(`srv-wait enter reason=${reason}${extra} host=${host} ep=${ep} pending=${pendingMs}ms`);
    srvWaitRenderBanner();
    sw.uiTimer = setInterval(() => { if (sw && sw.phase === 'waiting') srvWaitRenderBanner(); }, 1000);
    srvWaitScheduleProbe();
    return true;
  }

  function srvWaitExit(reason, opts) {
    if (!sw) return;
    const now = Date.now();
    const total = Math.max(0, now - sw.enterAt);
    if (sw.probeTimer !== null) clearTimeout(sw.probeTimer);
    if (sw.fallbackTimer !== null) clearTimeout(sw.fallbackTimer);
    if (sw.uiTimer !== null) clearInterval(sw.uiTimer);
    sw = null;
    // Restart stall timing from now when leaving server wait so elapsed wait time does not trigger an immediate reload.
    // 서버 대기 경과 시간이 곧장 새로고침으로 이어지지 않도록 대기 종료 시점부터 멈춤 시간을 다시 잰다.
    badSince = reason === 'recovered' ? 0 : now;
    log(`srv-wait exit reason=${swWord(reason, 40)} total=${total}ms`);
    if (opts && opts.showReconnected) srvWaitShowReconnected();
    else srvWaitHideBanner();
    srvWaitSchedulePendingCheck();
  }

  function srvWaitCleanup() {
    if (swPendingTimer !== null) { clearTimeout(swPendingTimer); swPendingTimer = null; }
    if (swReconnectedTimer !== null) { clearTimeout(swReconnectedTimer); swReconnectedTimer = null; }
    if (sw) srvWaitExit('stopped');
    else srvWaitHideBanner();
  }

  function srvWaitOnKitEvent(ev, m) {
    if (!sw || !m) return;
    if (Date.now() <= selfUntil) return;
    if (ev === 'playbackStateDidChange' && m.playbackState === 3) {
      userPaused = true; store.set('dogakey.userPaused', true);
      log('paused by the user; nothing is played automatically until the user plays again');
      srvWaitExit('user-pause');
      return;
    }
    if (ev === 'nowPlayingItemDidChange' || ev === 'queuePositionDidChange') {
      const s = readState(m);
      if (s.pos !== sw.pos || s.trackKey !== sw.trackKey) srvWaitExit('user-track-change');
    }
  }

  window.__dogakeyOnServerNet = (ev) => {
    try {
      if (!ev || typeof ev !== 'object') return;
      const now = Date.now();
      const id = String(ev.id || '');
      const host = swWord(ev.host, 80);
      const ep = swWord(ev.ep, 40);
      if (ev.type === 'start') {
        if (id) swPending.set(id, { id, host, ep, startAt: now });
        swPrunePending(now);
        srvWaitSchedulePendingCheck();
        return;
      }
      const rec = id ? swPending.get(id) : null;
      if (id) swPending.delete(id);
      const durMs = typeof ev.durMs === 'number' && ev.durMs >= 0 ? ev.durMs : (rec ? Math.max(0, now - rec.startAt) : 0);
      if (ev.type === 'done') {
        const status = Number(ev.status) || 0;
        if (status >= 400 && status < 600) {
          recordDialogNet(status, '', host + (ep ? '/' + ep : ''), now);
        }
        if (status >= 500 && status <= 599) {
          srvWaitEnter('http-5xx', { host, ep, status, pendingMs: durMs });
        } else {
          srvWaitSchedulePendingCheck();
        }
        return;
      }
      if (ev.type === 'error') {
        const errName = swNormErr(ev.error);
        if (!errName) { srvWaitSchedulePendingCheck(); return; }
        if (sw) {
          if (sw.phase === 'waiting' && !sw.probing && sw.lastProbeDoneAt && now - sw.lastProbeDoneAt >= 2000) {
            srvWaitScheduleProbe(1000);
          }
          return;
        }
        srvWaitEnter('net-err', { host, ep, err: errName, pendingMs: durMs });
      }
    } catch (e) { /* network signal is best-effort */ }
  };
  window.__dogakeyOnServerProbe = (res) => {
    try { srvWaitOnProbeResult(res); } catch (e) { /* probe callback is best-effort */ }
  };

  // ---- playback error retry ----------------------------------------------------------------------
  // MEDIA_LICENSE (mk-007) has cleared after a single play() in the field. Instead of waiting 10 s for the
  // not-playing check, it gets play() again 1 s after the error, and once more 1 s after a second failure (the same
  // error again, or no progress within watchMs). After that the usual steps follow: the song is reloaded (counted in
  // the circuit breaker) and the guard's own stage 2 reloads the page if it still does not play.
  // The run shares the guard's state like fastfix: it starts only while no recovery runs (stage 0, no fastfix, not
  // restoring, not paused by the user), holds stage 1 and selfUntil meanwhile, and tick() starts no recovery of its
  // own while it runs.
  // CONTENT_UNAVAILABLE (mk-160) came with a 401 from amp-api and cleared only with a page reload. Before that
  // reload (see authBeforeReload) the guard asks MusicKit for the user token again, but only while MusicKit still
  // reports isAuthorized (then authorize() does not open a sign-in window), once per failure and twice in 60 s;
  // the reload is skipped when playback moves within authWatchMs. Normally the sign-in check below has already
  // asked right after the error; authBeforeReload only asks when that check did not get to call authorize().
  const ERR = { retryDelayMs: 1000, retries: 2, watchMs: 5000, pollMs: 250, progress: 0.5, authTimeoutMs: 5000, authWatchMs: 5000, authPerWindow: 2, authWindowMs: 60000, cuFreshMs: 120000 };
  const AUTH_KEY = 'dogakey.authRetry';
  let er = null; // { tries, errAgain, timer, watchAt, t0, stageAt, selfUntil }
  let cuAt = 0, cuAuthTried = false;
  function errKind(e) {
    const s = `${(e && (e.errorCode || e.name)) || ''} ${(e && e.message) || ''}`;
    if (/MEDIA_LICENSE|mk-007/i.test(s)) return 'MEDIA_LICENSE';
    if (/CONTENT_UNAVAILABLE|mk-160/i.test(s)) return 'CONTENT_UNAVAILABLE';
    return '';
  }
  // First 6 hex digits of the SHA-256 of a token, 'none' without one. The token itself is never logged.
  async function tokHash(t) {
    if (!t) return 'none';
    try {
      const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(t)));
      return Array.from(new Uint8Array(d)).slice(0, 3).map((b) => b.toString(16).padStart(2, '0')).join('');
    } catch (e) { return 'n/a'; }
  }
  function devTokenExp(m) {
    try {
      const p = String(m.developerToken || '').split('.')[1];
      if (!p) return '-';
      const b = p.replace(/-/g, '+').replace(/_/g, '/');
      const exp = JSON.parse(atob(b + '='.repeat((4 - (b.length % 4)) % 4))).exp;
      return typeof exp === 'number' ? new Date(exp * 1000).toISOString() : '-';
    } catch (e) { return '-'; }
  }
  // Read at the moment of the error; only the hash is computed afterwards.
  async function errContext(m, kind) {
    let tok = null;
    try { tok = m.musicUserToken || null; } catch (e) { tok = null; }
    const head = `kind=${kind} authorized=${m.isAuthorized === true} utok=${tok ? 'yes' : 'no'}`, tail = `devexp=${devTokenExp(m)} state=${m.playbackState}`;
    const h = await tokHash(tok);
    log(`auth-trace error-context ${head} utok-h=${h} ${tail}`);
  }
  function errOnPlaybackError(m, e) {
    const kind = errKind(e);
    if (!kind) return;
    errContext(m, kind).catch(() => {});
    if (kind === 'CONTENT_UNAVAILABLE') { cuAt = Date.now(); authFastTrigger('CONTENT_UNAVAILABLE', 'mk-160'); return; }
    if (er) { er.errAgain = true; return; }
    const hold = !ready(m) ? 'player not ready' : !started ? 'playback not started yet' : userPaused ? 'paused by the user' : restoring ? 'restoring' : sw ? 'server wait active' : ff ? 'fastfix running' : ar ? 'sign-in check running' : stage !== 0 ? 'guard recovery stage ' + stage + ' running' : '';
    if (hold) { log(`license retry stand-down (${hold})`); return; }
    const now = Date.now(), s = readState(m);
    stage = 1; stageAt = now; selfUntil = now + 15000;
    er = { tries: 0, errAgain: false, timer: null, watchAt: 0, t0: 0, stageAt, selfUntil };
    log(`license retry armed after MEDIA_LICENSE at index ${s.pos} (${s.title}); play() again in ${ERR.retryDelayMs} ms`);
    er.timer = setTimeout(errRetry, ERR.retryDelayMs);
  }
  function errEnd() {
    if (er && er.timer !== null) clearTimeout(er.timer);
    er = null;
  }
  // Success: hand back stage 1 and the long selfUntil (unless something else has taken them since).
  function errRelease() {
    if (er && stage === 1 && stageAt === er.stageAt) { stage = 0; stageAt = 0; badSince = 0; }
    if (er && selfUntil === er.selfUntil) selfUntil = Date.now() + 3000;
  }
  async function errRetry() {
    if (!er || sw) { errEnd(); return; }
    er.timer = null;
    const m = kit();
    const hold = !ready(m) ? 'player not ready' : restoring ? 'restoring' : userPaused ? 'paused by the user' : '';
    if (hold) { log(`license retry stand-down (${hold})`); errEnd(); return; }
    er.tries++; er.errAgain = false;
    selfUntil = Date.now() + 15000; er.selfUntil = selfUntil;
    log(`license retry ${er.tries}/${ERR.retries}: calling play() (state ${m.playbackState})`);
    await race(m.play(), ERR.watchMs);
    if (!er) return;
    er.watchAt = Date.now(); er.t0 = Number(m.currentPlaybackTime) || 0;
    er.timer = setTimeout(errPoll, ERR.pollMs);
  }
  function errPoll() {
    if (!er || sw) { errEnd(); return; }
    er.timer = null;
    const m = kit();
    if (!ready(m)) { log('license retry stand-down (player not ready)'); errEnd(); return; }
    const now = Date.now(), t = Number(m.currentPlaybackTime);
    if (!er.errAgain && m.playbackState === 2 && Number.isFinite(t) && Math.abs(t - er.t0) >= ERR.progress) {
      log(`license retry ${er.tries} ok: playing ${now - er.watchAt} ms after play()`);
      errRelease(); errEnd(); return;
    }
    if (er.errAgain || now - er.watchAt >= ERR.watchMs) {
      const why = er.errAgain ? 'MEDIA_LICENSE again' : `no progress in ${ERR.watchMs / 1000} s`;
      if (er.tries < ERR.retries) {
        log(`license retry ${er.tries} failed (${why}); play() again in ${ERR.retryDelayMs} ms`);
        er.timer = setTimeout(errRetry, ERR.retryDelayMs);
        return;
      }
      log(`license retry ${er.tries} failed (${why}); handing over to the usual recovery (reload the song, then the page)`);
      errEscalate(m).catch((e) => log(`license retry song reload failed: ${e && e.message}`));
      return;
    }
    er.timer = setTimeout(errPoll, ERR.pollMs);
  }
  async function errEscalate(m) {
    errEnd();
    if (!ready(m) || restoring || userPaused || sw) return;
    const now = Date.now();
    // stage 1 from now: the guard's stage 2 reloads the page after stage2Ms if the song reload does not help.
    stage = 1; stageAt = now; selfUntil = now + 25000;
    if (!recoveryAllowed()) { log(`license retry: circuit breaker allows the next recovery in ${Math.round((nextOk - now) / 1000)} s; the guard's stage 2 follows then`); return; }
    const pos = readState(m).pos;
    noteRecovery('license error: reload song');
    log(`license retry: reloading the song at index ${pos}; the page reload follows in ${CFG.stage2Ms / 1000} s if it does not play`);
    await race(m.changeToMediaAtIndex(pos), 8000);
    if (m.playbackState !== 2) await race(m.play(), 5000);
  }
  // Called right before a page reload. True when authorize() got playback moving again (the reload is skipped).
  async function authBeforeReload(m) {
    const now = Date.now();
    if (!cuAt || now - cuAt > ERR.cuFreshMs || cuAuthTried) return false;
    const h = store.get(AUTH_KEY) || {};
    const runs = (Array.isArray(h.runs) ? h.runs : []).filter((x) => typeof x === 'number' && now - x < ERR.authWindowMs);
    const why = m.isAuthorized !== true ? 'not signed in; authorize() would open the sign-in window'
      : typeof m.authorize !== 'function' ? 'authorize() not offered'
      : runs.length >= ERR.authPerWindow ? `already ran ${runs.length} times in ${ERR.authWindowMs / 1000} s` : '';
    cuAuthTried = true;
    if (why) { log(`auth retry skipped before reload: ${why}`); return false; }
    runs.push(now);
    store.set(AUTH_KEY, { runs });
    let tok = null;
    try { tok = m.musicUserToken || null; } catch (e) { tok = null; }
    const before = await tokHash(tok);
    selfUntil = Date.now() + ERR.authTimeoutMs + ERR.authWatchMs + 5000;
    log(`auth retry: CONTENT_UNAVAILABLE ${Math.round((now - cuAt) / 1000)} s ago; calling authorize() before reloading the page (timeout ${ERR.authTimeoutMs / 1000} s)`);
    const t0 = Date.now();
    // The resolved value is the user token: it is dropped here and never logged.
    const result = await Promise.race([
      Promise.resolve().then(() => m.authorize()).then(() => 'ok', (e) => 'error-' + String((e && (e.errorCode || e.name)) || 'unknown').replace(/[^\w.-]/g, '').slice(0, 40)),
      sleep(ERR.authTimeoutMs).then(() => 'timeout'),
    ]);
    const took = Date.now() - t0;
    try { tok = m.musicUserToken || null; } catch (e) { tok = null; }
    const after = await tokHash(tok);
    log(`auth-trace authorize result=${result} took=${took}ms tok-before=${before} tok-after=${after} changed=${before !== after ? 'yes' : 'no'} authorized=${m.isAuthorized === true}`);
    const w0 = Date.now();
    if (m.playbackState !== 2) await race(m.play(), ERR.authWatchMs);
    const p0 = Number(m.currentPlaybackTime) || 0;
    do {
      await sleep(ERR.pollMs);
      const t = Number(m.currentPlaybackTime);
      if (m.playbackState === 2 && Number.isFinite(t) && Math.abs(t - p0) >= ERR.progress) {
        log(`auth retry ok: playing ${Date.now() - w0} ms after authorize(); page reload skipped`);
        stage = 0; stageAt = 0; badSince = 0; selfUntil = Date.now() + 3000;
        return true;
      }
    } while (Date.now() - w0 < ERR.authWatchMs);
    log(`auth retry: no playback within ${ERR.authWatchMs / 1000} s after authorize(); reloading the page`);
    return false;
  }

  // ---- sign-in check right after a sign-in failure ---------------------------------------------
  // CONTENT_UNAVAILABLE (mk-160), a 401 from an Apple host (signalled by authtrace through
  // window.__dogakeyOnAppleAuthFail) or isAuthorized going true -> false start this at once instead of waiting for
  // the guard's 10 s + 20 s steps: authorize() (only while isAuthorized is true, so no sign-in window opens;
  // timeout authTimeoutMs), then the current song again with changeToMediaAtIndex + play(), and playback has to
  // move within fastBudgetMs of the detection. Otherwise the page is reloaded right away (through the circuit
  // breaker). It shares the authorize() limit (authPerWindow in authWindowMs) with authBeforeReload, and stage /
  // selfUntil with the other recoveries; tick() starts nothing of its own while it runs.
  // Every step is an "auth-trace fast" line; token values never are (first 6 hex digits of a hash only).
  const FAST = { authWaitMs: 1000, preWatchMs: 750, budgetMs: 10000 };
  let ar = null; // { kind, t0, stageAt, selfUntil, errAgain }
  let authSeen = null;
  const clockNow = () => { const d = new Date(), z = (n, w = 2) => String(n).padStart(w, '0'); return `${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}.${z(d.getMilliseconds(), 3)}`; };
  const fastWord = (v, n = 120) => String(v == null ? '-' : v).replace(/[^\w./:>-]/g, '').slice(0, n) || '-';
  window.__dogakeyOnAppleAuthFail = (info) => {
    try {
      const st = Number(info && info.status);
      if (st === 401) authFastTrigger('http-401', fastWord(info && info.where));
    } catch (e) { /* signal only */ }
  };
  function authFastTrigger(kind, detail) {
    if (ar) {
      if (kind === 'CONTENT_UNAVAILABLE') ar.errAgain = true;
      log(`auth-trace fast detected kind=${kind} detail=${detail} at=${clockNow()}; sign-in check already running (${ar.kind}), not started again`);
      return;
    }
    const m = kit();
    log(`auth-trace fast detected kind=${kind} detail=${detail} at=${clockNow()} authorized=${!!(m && m.isAuthorized === true)} state=${m ? m.playbackState : '-'}`);
    const hold = !m ? 'no player' : restoring ? 'restoring' : !started ? 'playback not started yet' : userPaused ? 'paused by the user' : sw ? 'server wait' : ff ? 'fastfix running' : stage >= 2 ? 'page reload running' : '';
    if (hold) { log(`auth-trace fast stand-down (${hold})`); return; }
    // A 401 while the clock moves normally is not a stop: nothing to bring back.
    if (kind === 'http-401' && m.playbackState === 2 && badSince === 0 && stage === 0 && !(cuAt && Date.now() - cuAt < 15000)) {
      log('auth-trace fast stand-down (401 while playing normally)');
      return;
    }
    if (er) { log('auth-trace fast: taking over from the license retry'); errEnd(); }
    const now = Date.now();
    stage = 1; stageAt = now; selfUntil = now + FAST.budgetMs + 5000;
    ar = { kind, t0: now, stageAt, selfUntil, errAgain: false };
    authFast(m, ar).catch((e) => { log(`auth-trace fast failed: ${e && e.message}`); authFastEnd(false); });
  }
  // Release stage 1 and selfUntil only when still owned by this authFast run.
  // 현재 authFast 실행이 잡은 stage 1과 selfUntil일 때만 되돌린다.
  function authFastRelease() {
    if (ar && stage === 1 && stageAt === ar.stageAt) { stage = 0; stageAt = 0; }
    if (ar && selfUntil === ar.selfUntil) selfUntil = Date.now() + 3000;
  }
  function authFastEnd(ok) {
    if (ar && ok) {
      if (stage === 1 && stageAt === ar.stageAt) { stage = 0; stageAt = 0; badSince = 0; }
      if (selfUntil === ar.selfUntil) selfUntil = Date.now() + 3000;
    }
    ar = null;
  }
  // True when the clock moves by ERR.progress while watched (until `until`).
  async function fastMoving(m, until, stopOnErr) {
    const p0 = Number(m.currentPlaybackTime) || 0;
    do {
      await sleep(ERR.pollMs);
      if (sw) return false;
      if (stopOnErr && ar && ar.errAgain) return false;
      const t = Number(m.currentPlaybackTime);
      if (m.playbackState === 2 && Number.isFinite(t) && Math.abs(t - p0) >= ERR.progress) return true;
    } while (Date.now() < until);
    return false;
  }
  async function authFast(m, run) {
    const deadline = run.t0 + FAST.budgetMs;
    const since = () => Date.now() - run.t0;
    // isAuthorized may flicker; give it up to authWaitMs to read true again, never call authorize() while false.
    while (ar === run && m.isAuthorized !== true && since() < FAST.authWaitMs) await sleep(ERR.pollMs);
    if (ar !== run) return;
    let tok = null;
    try { tok = m.musicUserToken || null; } catch (e) { tok = null; }
    const before = await tokHash(tok);
    if (ar !== run) return;
    // Checked right before the call (after the await above), so a sign-out in the meantime is seen.
    const now = Date.now();
    const h = store.get(AUTH_KEY) || {};
    const runs = (Array.isArray(h.runs) ? h.runs : []).filter((x) => typeof x === 'number' && now - x < ERR.authWindowMs);
    const why = m.isAuthorized !== true ? 'not signed in; authorize() would open the sign-in window, left to the signed-out handling'
      : typeof m.authorize !== 'function' ? 'authorize() not offered'
      : runs.length >= ERR.authPerWindow ? `authorize() already ran ${runs.length} times in ${ERR.authWindowMs / 1000} s, left to the usual recovery` : '';
    if (why) {
      log(`auth-trace fast authorize skipped: ${why}`);
      if (stage === 1 && stageAt === run.stageAt) { stage = 0; stageAt = 0; }
      ar = null;
      return;
    }
    runs.push(now);
    store.set(AUTH_KEY, { runs });
    cuAt = cuAt || now; cuAuthTried = true; // authBeforeReload does not ask again for this failure
    log(`auth-trace fast authorize call +${since()}ms (timeout ${ERR.authTimeoutMs} ms)`);
    const a0 = Date.now();
    // The resolved value is the user token: it is dropped here and never logged.
    const result = await Promise.race([
      Promise.resolve().then(() => m.authorize()).then(() => 'ok', (e) => 'error-' + String((e && (e.errorCode || e.name)) || 'unknown').replace(/[^\w.-]/g, '').slice(0, 40)),
      sleep(ERR.authTimeoutMs).then(() => 'timeout'),
    ]);
    const took = Date.now() - a0;
    log(`auth-trace fast authorize result=${result} took=${took}ms authorized=${m.isAuthorized === true}`);
    try { tok = m.musicUserToken || null; } catch (e) { tok = null; }
    const after = await tokHash(tok);
    log(`auth-trace fast tok-before=${before} tok-after=${after} changed=${before !== after ? 'yes' : 'no'}`);
    if (ar !== run) return;
    let ok = false, why2 = '';
    if (result !== 'ok') why2 = `authorize ${result}`;
    else if (m.isAuthorized !== true) why2 = 'signed out after authorize()';
    else if (await fastMoving(m, Math.min(deadline, Date.now() + FAST.preWatchMs), false)) {
      ok = true;
      log(`auth-trace fast playing again elapsed=${since()}ms since detection (no song reload needed)`);
    } else if (!recoveryAllowed()) {
      why2 = `circuit breaker allows the next recovery in ${Math.round((nextOk - Date.now()) / 1000)} s`;
    } else {
      const pos = readState(m).pos;
      noteRecovery('sign-in check: reload song');
      selfUntil = Date.now() + FAST.budgetMs; run.selfUntil = selfUntil;
      run.errAgain = false;
      log(`auth-trace fast reload-song index=${pos} +${since()}ms`);
      await race(m.changeToMediaAtIndex(pos), Math.max(500, deadline - Date.now()));
      if (ar !== run) return;
      if (m.playbackState !== 2 && !run.errAgain) await race(m.play(), Math.max(500, deadline - Date.now()));
      if (ar !== run) return;
      if (await fastMoving(m, deadline, true)) { ok = true; log(`auth-trace fast playing again elapsed=${since()}ms since detection`); }
      else why2 = run.errAgain ? 'CONTENT_UNAVAILABLE again after the song reload' : `no playback within ${FAST.budgetMs / 1000} s of the detection`;
    }
    if (ar !== run) return;
    if (ok) { authFastEnd(true); return; }
    // Failed: no 10 s / 20 s waits, the page reload follows now (signed-out pages are never reloaded).
    ar = null;
    if (m.isAuthorized !== true) { log(`auth-trace fast failed (${why2}) elapsed=${since()}ms; signed out, no page reload`); return; }
    if (restoring || userPaused || sw) return;
    if (!recoveryAllowed()) {
      stage = 1; stageAt = Date.now();
      log(`auth-trace fast failed (${why2}) elapsed=${since()}ms; circuit breaker allows the next recovery in ${Math.round((nextOk - Date.now()) / 1000)} s, the guard's stage 2 follows then`);
      return;
    }
    const s = readState(m);
    log(`auth-trace fast failed (${why2}) elapsed=${since()}ms; reloading the page now`);
    stage = 2; noteRecovery('reload page');
    mediaDiag('before reload');
    await reloadWithRestore(m, s.pos, `sign-in check failed (state ${s.st})`);
  }

  // ---- fast start -----------------------------------------------------------------------------
  // Setting a whole 1000-song playlist as the queue takes ~15 s before the first sound. Fast start sets the queue
  // to up to 10 songs checked against the catalog and starts at once (next/previous work from the first song),
  // then reads the whole playlist, leaves out songs the catalog does not have, orders the rest and appends it.
  // Order: playlist order, or a random order when shuffle is on (the order is shuffled here and the appended songs
  // keep it). Repeat follows the saved setting. Any other setQueue (an album, a song, a restore) cancels the fill.
  const TIMEOUT = Symbol('timeout');
  const strict = async (p, ms) => { const r = await Promise.race([Promise.resolve(p), sleep(ms).then(() => TIMEOUT)]); if (r === TIMEOUT) throw new Error(`timed out after ${ms / 1000} s`); return r; };
  const FAST_FIRST = 1, FAST_BLOCK = 100, FAST_CACHE_TTL_MS = 14 * 86400000, FAST_CACHE_MAX_RETRIES = 2;
  let fastToken = 0;
  let fastPlayingWait = null;
  function noteFastFirstPlaying() {
    try {
      if (!fastPlayingWait) return;
      if (fastPlayingWait.token !== fastToken) { fastPlayingWait = null; return; }
      const w = fastPlayingWait;
      fastPlayingWait = null;
      const ms = Math.max(0, Date.now() - w.queuedAt);
      log(`fast start: first playing ${ms}ms after queued`);
    } catch (e) { /* telemetry only */ }
  }
  const plCacheKey = (pl) => K.plCache + pl;
  function loadPlCache(pl) {
    if (!pl) return null;
    const raw = store.get(plCacheKey(pl));
    if (!raw || typeof raw !== 'object') return null;
    if (!Array.isArray(raw.ids) || !raw.ids.length) return null;
    if (typeof raw.savedAt !== 'number' || !Number.isFinite(raw.savedAt)) return null;
    if (Date.now() - raw.savedAt > FAST_CACHE_TTL_MS) return null;
    const ids = raw.ids.filter((id) => typeof id === 'string' && id.length > 0 && !missing.has(id));
    if (!ids.length) return null;
    const total = typeof raw.total === 'number' && Number.isFinite(raw.total) && raw.total > 0 ? raw.total : ids.length;
    return { ids, total, savedAt: raw.savedAt };
  }
  function savePlCache(pl, ids, total) {
    if (!pl || !Array.isArray(ids) || !ids.length) return;
    const clean = ids.filter((id) => typeof id === 'string' && id.length > 0);
    if (!clean.length) return;
    store.set(plCacheKey(pl), { ids: clean, total: typeof total === 'number' && total > 0 ? total : clean.length, savedAt: Date.now() });
  }
  // Playlist the current queue came from (set by fast start, restore, or playlist setQueue; cleared when playing something else).
  let activePl = '';
  // Original playlist track order (catalog ids) so turning shuffle off restores playlist order rather than fast start's shuffled order.
  let activePlOrder = [];
  // Maps library track ids (i.xxx) from playlist API responses to their catalog ids so song-row clicks
  // with library ids match catalog-only items queued by fast start or restore.
  const libToCat = new Map();
  function rememberTrackMap(x) {
    if (!x || typeof x !== 'object') return;
    const pp = (x.attributes && x.attributes.playParams) || {};
    const cat = pp.catalogId ? String(pp.catalogId) : '';
    if (!cat) return;
    if (x.id && String(x.id) !== cat) libToCat.set(String(x.id), cat);
    if (pp.id && String(pp.id) !== cat) libToCat.set(String(pp.id), cat);
  }
  const trackId = (x) => { rememberTrackMap(x); const pp = (x.attributes && x.attributes.playParams) || {}; return String(pp.catalogId || pp.id || x.id); };
  function shuffled(a) { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
  async function fastQueue(m, orig, pl) {
    const shuf = m.shuffleMode === 1;
    const rep = m.repeatMode;
    const token = ++fastToken, t0 = Date.now();
    fastPlayingWait = null;
    const cancelled = () => token !== fastToken;
    const base = `/v1/me/library/playlists/${pl}/tracks`;
    const unresolved = (e) => new Set((String(e && e.message).split('resolved:')[1] || '').match(/\d{5,}/g) || []);
    // a few requests at a time (Apple's API throttles bursts)
    const pool = async (items, n, fn) => {
      const out = new Array(items.length); let next = 0;
      await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (next < items.length) { const k = next++; out[k] = await fn(items[k]); } }));
      return out;
    };
    // Marks songs as found / missing in the account's catalog; songs that could not be checked stay unknown.
    const check = async (list) => {
      const todo = list.filter((c) => /^\d+$/.test(c) && !found.has(c) && !missing.has(c));
      const chunks = []; for (let k = 0; k < todo.length; k += 100) chunks.push(todo.slice(k, k + 100));
      await pool(chunks, 4, async (part) => {
        const r = await race(m.api.music(`/v1/catalog/${storefront(m)}/songs`, { ids: part.join(',') }), 20000);
        if (!(r && r.data && Array.isArray(r.data.data))) return;
        const ok = new Set(r.data.data.map((d) => String(d.id)));
        part.forEach((c) => (ok.has(c) ? found.add(c) : missing.add(c)));
      });
    };
    // reading a page can fail while the network or the sign-in is flaky: retry before giving up
    const readPage = async (o, limit = 100) => {
      for (let t = 1; t <= 4; t++) {
        if (cancelled()) return null;
        const r = await race(m.api.music(base, { limit, offset: o }), 20000);
        if (r && r.data && Array.isArray(r.data.data)) return r.data;
        log(`fast start: reading songs ${o}+ failed (try ${t}): ${r instanceof Error ? r.message : 'no data'}`);
        await sleep(2000 * t);
      }
      return null;
    };
    const hasQueued = (list) => !!(m.queue && Array.isArray(m.queue.items) && m.queue.items.some((it) => list.includes(catOf(it)) || list.includes(String(it.id))));

    let first = [], total = 0, fastPath = 'read';
    let headMs = 0, pageMs = 0, checkMs = 0, queueMs = 0, retries = 0;

    // 1a. Fast cache path: pick 1 song from cached playlist order and queue directly without network reads/checks.
    const cached = loadPlCache(pl);
    if (cached) {
      let poolIds = cached.ids.slice();
      for (let attempt = 0; attempt <= FAST_CACHE_MAX_RETRIES && poolIds.length; attempt++) {
        if (cancelled()) return m.queue;
        const pickIdx = shuf ? Math.floor(Math.random() * poolIds.length) : 0;
        const pick = poolIds[pickIdx];
        const q0 = Date.now();
        let queued = false;
        try {
          await strict(orig({ songs: [pick] }), 30000);
          queueMs += Math.max(0, Date.now() - q0);
          if (cancelled()) return m.queue;
          if (hasQueued([pick])) {
            first = [pick];
            total = cached.total;
            fastPath = 'cache';
            queued = true;
          }
        } catch (e) {
          queueMs += Math.max(0, Date.now() - q0);
          if (cancelled()) return m.queue;
          const bad = unresolved(e);
          bad.forEach((c) => missing.add(c));
          log(`fast start: cached song failed (attempt ${attempt + 1}/${FAST_CACHE_MAX_RETRIES + 1}): ${e && e.message}`);
        }
        if (queued) break;
        poolIds = poolIds.filter((id) => id !== pick && !missing.has(id));
        if (poolIds.length) store.set(plCacheKey(pl), { ids: poolIds, total: cached.total, savedAt: cached.savedAt });
        else store.del(plCacheKey(pl));
        retries++;
      }
    }

    // 1b. Read path (no valid cache, storage blocked, or cache retries exhausted):
    //     start at once with 1 song (from a random place when shuffle is on), checked against the catalog.
    if (!first.length) {
      fastPath = 'read';
      const h0 = Date.now();
      const head = await readPage(0, 1);
      headMs = Math.max(0, Date.now() - h0);
      if (cancelled()) return m.queue;
      if (!head) throw new Error('the playlist could not be read');
      total = (head.meta && head.meta.total) || 0;
      const triedOffs = new Set();
      for (let pickTry = 0; pickTry < 3 && total > 0 && !first.length; pickTry++) {
        if (cancelled()) return m.queue;
        let off = 0;
        if (shuf && total > FAST_FIRST) {
          const maxOff = total - FAST_FIRST + 1;
          off = Math.floor(Math.random() * maxOff);
          for (let g = 0; g < 8 && triedOffs.has(off); g++) off = Math.floor(Math.random() * maxOff);
          if (triedOffs.has(off)) {
            for (let k = 0; k < maxOff; k++) { if (!triedOffs.has(k)) { off = k; break; } }
          }
        } else {
          off = pickTry;
          if (off >= total) break;
        }
        triedOffs.add(off);
        let firstPage;
        const pageLim = pickTry === 0 ? FAST_FIRST : Math.min(10, total - off);
        if (off === 0 && pageLim === FAST_FIRST && head.data && head.data.length >= FAST_FIRST) {
          firstPage = { data: head.data.slice(0, FAST_FIRST), meta: head.meta };
        } else {
          const p0 = Date.now();
          firstPage = await readPage(off, pageLim);
          pageMs += Math.max(0, Date.now() - p0);
          if (cancelled()) return m.queue;
          if (!firstPage) throw new Error('the playlist could not be read');
        }
        let cand = firstPage.data.map(trackId);
        const c0 = Date.now();
        await check(cand);
        checkMs += Math.max(0, Date.now() - c0);
        if (cancelled()) return m.queue;
        cand = cand.filter((c) => !missing.has(c));
        if (shuf) cand = shuffled(cand);
        if (cand.length > FAST_FIRST) cand = cand.slice(0, FAST_FIRST);
        if (!cand.length) { retries++; continue; }
        for (let attempt = 1; attempt <= 3 && cand.length; attempt++) {
          if (cancelled()) return m.queue;
          const q0 = Date.now();
          try {
            await strict(orig({ songs: cand }), 30000);
            queueMs += Math.max(0, Date.now() - q0);
            if (cancelled()) return m.queue;
            if (hasQueued(cand)) { first = cand; break; }
            retries++;
            break;
          } catch (e) {
            queueMs += Math.max(0, Date.now() - q0);
            const bad = unresolved(e);
            retries++;
            if (!bad.size) { log(`fast start: queueing the first ${cand.length} songs failed (try ${attempt}): ${e && e.message}`); await sleep(1000 * attempt); continue; }
            bad.forEach((c) => missing.add(c)); cand = cand.filter((c) => !bad.has(c));
          }
        }
      }
    }
    if (cancelled()) return m.queue;
    if (!first.length || !hasQueued(first)) throw new Error('the first songs could not be queued');
    const queuedAt = Date.now();
    try {
      fastPlayingWait = { token, queuedAt };
      try { watchMedia(m); } catch (e) { /* ignore if DOM unavailable */ }
      if (m.playbackState === 2) noteFastFirstPlaying();
    } catch (e) { /* telemetry only */ }
    let stepSuffix = '';
    try {
      stepSuffix = ` | path=${fastPath} steps head=${headMs} page=${pageMs} check=${checkMs} queue=${queueMs} retries=${retries}`;
    } catch (e) { /* telemetry only */ }
    log(`fast start: ${m.queue.items.length} songs queued after ${((queuedAt - t0) / 1000).toFixed(1)} s (of ${total}, shuffle ${shuf ? 'on' : 'off'}, repeat ${rep}); reading and ordering the rest${stepSuffix}`);
    // 2. In the background: read the whole playlist, leave out songs the catalog does not have, order the rest
    //    (playlist order after the first songs, or shuffled) and append it in blocks.
    fillState = { done: false, complete: false, total, token };
    (async () => {
      let complete = false;
      try {
        const offs = []; for (let o = 0; o < total; o += 100) offs.push(o);
        const pages = await pool(offs, 4, (o) => readPage(o));
        if (cancelled()) return;
        const actualTotal = pages[0] && pages[0].meta && typeof pages[0].meta.total === 'number' ? pages[0].meta.total : total;
        if (actualTotal > total) {
          const extraOffs = [];
          for (let o = offs.length * 100; o < actualTotal; o += 100) extraOffs.push(o);
          if (extraOffs.length) {
            const extraPages = await pool(extraOffs, 4, (o) => readPage(o));
            if (cancelled()) return;
            pages.push(...extraPages);
          }
          total = actualTotal;
          if (fillState && fillState.token === token) fillState.total = total;
        } else if (actualTotal > 0 && actualTotal < total) {
          total = actualTotal;
          if (fillState && fillState.token === token) fillState.total = total;
        }
        const readFailed = pages.some((pg) => !pg);
        const have = new Set(first), all = [];
        const orderedSeen = new Set(), orderedAll = [];
        pages.forEach((pg) => pg && pg.data.forEach((x) => {
          const id = trackId(x);
          if (!orderedSeen.has(id)) { orderedSeen.add(id); orderedAll.push(id); }
          if (!have.has(id)) { have.add(id); all.push(id); }
        }));
        await check(all);
        if (cancelled()) return;
        const good = all.filter((c) => !missing.has(c));
        activePlOrder = orderedAll.filter((c) => !missing.has(c));
        syncUnshuffledOrder(m, activePlOrder);
        let leftOut = all.length - good.length;
        // not shuffled: continue after the first songs in playlist order, then wrap around to the start
        let rest = good;
        if (shuf) rest = shuffled(good);
        else { const lastFirst = first[first.length - 1]; const ids = pages.flatMap((pg) => (pg ? pg.data.map(trackId) : [])); const at = ids.indexOf(lastFirst); if (at >= 0) { const after = new Set(ids.slice(at + 1)); rest = good.filter((c) => after.has(c)).concat(good.filter((c) => !after.has(c))); } }
        let added = 0, skipped = leftOut, failedBlocks = 0, recovered = 0;
        // "could not be resolved: id, id" also comes back when the catalog lookup fails for a moment (a 5xx from
        // the catalog API), so a song is only dropped when it fails again in a second pass at the end.
        const suspect = [];
        for (let i = 0; i < rest.length; i += FAST_BLOCK) {
          if (cancelled()) return;
          let part = rest.slice(i, i + FAST_BLOCK), done = false;
          for (let attempt = 0; attempt < 5 && part.length && !done; attempt++) {
            if (cancelled()) return;
            try {
              const before = m.queue.items.length;
              await strict(m.playLater({ songs: part }), 30000);
              if (m.queue.items.length < before + part.length) throw new Error('queue did not grow');
              added += m.queue.items.length - before; done = true;
            } catch (e) {
              const bad = unresolved(e);
              bad.forEach((c) => suspect.push(c));
              part = part.filter((c) => !bad.has(c));
              if (!bad.size) { log(`fast start: adding songs ${i}+ failed (try ${attempt + 1}): ${e && e.message}`); await sleep(3000 * (attempt + 1)); }
            }
          }
          if (!done && part.length) failedBlocks++;
        }
        if (suspect.length) {
          await sleep(5000);
          for (let i = 0; i < suspect.length; i += 20) {
            if (cancelled()) return;
            let part = suspect.slice(i, i + 20);
            for (let attempt = 0; attempt < 3 && part.length; attempt++) {
              if (cancelled()) return;
              try {
                const before = m.queue.items.length;
                await strict(m.playLater({ songs: part }), 30000);
                if (m.queue.items.length < before + part.length) throw new Error('queue did not grow');
                added += m.queue.items.length - before; recovered += part.length; part = [];
              } catch (e) {
                const bad = unresolved(e);
                bad.forEach((c) => missing.add(c));
                skipped += bad.size; part = part.filter((c) => !bad.has(c));
                if (!bad.size) await sleep(3000 * (attempt + 1));
              }
            }
          }
        }
        if (!cancelled()) {
          activePlOrder = orderedAll.filter((c) => !missing.has(c));
          syncUnshuffledOrder(m, activePlOrder);
        }
        complete = !readFailed && failedBlocks === 0;
        if (complete && !cancelled() && activePlOrder.length) {
          savePlCache(pl, activePlOrder, total);
        }
        log(`fast start: queue ${complete ? 'completed' : 'INCOMPLETE'}, ${m.queue.items.length} songs after ${((Date.now() - t0) / 1000).toFixed(1)} s (${added} of ${rest.length} appended, ${skipped} unavailable left out${recovered ? ', ' + recovered + ' added on the second pass' : ''}${readFailed ? ', reading stopped early' : ''}${failedBlocks ? ', ' + failedBlocks + ' block(s) failed' : ''})`);
      } catch (e) { log('fast start: background fill failed: ' + (e && e.message)); }
      finally { if (token === fastToken) fillState = { done: true, complete, total, token }; }
    })();
    return m.queue;
  }
  function idPrefix(v) {
    if (v == null || v === '') return '-';
    const s = String(v);
    if (/^p\./.test(s)) return 'p.';
    if (/^pl\./.test(s)) return 'pl.';
    if (/^i\./.test(s)) return 'i.';
    if (/^\d+$/.test(s)) return 'num';
    return 'other';
  }
  function safeTag(v) {
    const s = String(v || '');
    return /^[A-Za-z0-9_.-]{1,32}$/.test(s) ? s : (s ? 'other' : '-');
  }
  function extractPlId(v) {
    if (typeof v === 'string') return v;
    if (v && typeof v === 'object' && v.id != null) return String(v.id);
    return '';
  }
  function collectSongIds(v, out) {
    if (typeof v === 'string' && v) { out.add(v); return; }
    if (!v || typeof v !== 'object') return;
    const add = (x) => { if (x != null && String(x)) out.add(String(x)); };
    add(v.id);
    add(v.catalogId);
    const pp = v.playParams || (v.attributes && v.attributes.playParams);
    if (pp && typeof pp === 'object') {
      add(pp.id);
      add(pp.catalogId);
    }
  }
  function findQueueIndex(m, ids) {
    if (!m || !m.queue || !Array.isArray(m.queue.items) || !ids.size) return -1;
    const want = new Set(ids);
    for (const id of ids) {
      const mapped = libToCat.get(id);
      if (mapped) want.add(mapped);
    }
    for (let i = 0; i < m.queue.items.length; i++) {
      const it = m.queue.items[i];
      if (!it) continue;
      const pp = it.playParams || (it.attributes && it.attributes.playParams) || {};
      if (
        (it.id != null && want.has(String(it.id))) ||
        (it.catalogId != null && want.has(String(it.catalogId))) ||
        (pp.id != null && want.has(String(pp.id))) ||
        (pp.catalogId != null && want.has(String(pp.catalogId)))
      ) return i;
    }
    return -1;
  }
  function describeStart(d) {
    const sw = d.startWith;
    let swDesc = '-';
    if (sw !== undefined) {
      if (sw === null) swDesc = 'null';
      else if (typeof sw === 'number') swDesc = `number(${sw})`;
      else if (typeof sw === 'string') swDesc = `string(${idPrefix(sw)})`;
      else if (typeof sw === 'object') {
        const pp = sw.playParams || (sw.attributes && sw.attributes.playParams);
        const sid = sw.id != null ? sw.id : (pp && (pp.id || pp.catalogId));
        swDesc = `object(type=${safeTag(sw.type)},id=${idPrefix(sid)})`;
      } else swDesc = typeof sw;
    }
    const sp = d.startPosition;
    let spDesc = '-';
    if (sp !== undefined) {
      if (sp === null) spDesc = 'null';
      else if (typeof sp === 'number') spDesc = `number(${sp})`;
      else spDesc = typeof sp;
    }
    return `startWith=${swDesc} startPosition=${spDesc}`;
  }
  function classifySetQueue(m, d) {
    if (!d || typeof d !== 'object') {
      return { route: 'pass', reason: 'not-object', keys: d === null ? 'null' : typeof d, start: 'startWith=- startPosition=-', plDesc: '-(-)', songDesc: '-(-)', reqPl: '', isPl: false, idx: -1 };
    }
    const keys = '[' + Object.keys(d).join(',') + ']';
    const start = describeStart(d);
    const hasOther = !!(d.items || d.songs || d.album || d.albums || d.station || d.stations || d.url);

    let reqPl = '';
    let plAmbiguous = false;
    if (d.playlist != null) reqPl = extractPlId(d.playlist);
    if (d.playlists != null) {
      if (Array.isArray(d.playlists) && d.playlists.length === 1) {
        const p0 = extractPlId(d.playlists[0]);
        if (reqPl && p0 && reqPl !== p0) plAmbiguous = true;
        else if (!reqPl) reqPl = p0;
      } else {
        plAmbiguous = true;
      }
    }
    if (plAmbiguous) reqPl = '';

    const plMatch = !reqPl ? '-' : (!activePl ? 'no-active' : (reqPl === activePl ? 'match' : 'diff'));
    const plDesc = `${idPrefix(reqPl)}(${plMatch})`;

    if (hasOther) {
      return { route: 'pass', reason: restoring ? 'restoring' : 'other-kind', keys, start, plDesc, songDesc: '-(-)', reqPl: '', isPl: false, idx: -1 };
    }
    if (!reqPl) {
      return { route: 'pass', reason: plAmbiguous ? 'ambiguous-pl' : 'no-playlist', keys, start, plDesc, songDesc: '-(-)', reqPl: '', isPl: false, idx: -1 };
    }

    // Whole-playlist Play / Shuffle button forms keep fast start when the playlist is a library playlist.
    const isWholePlButton = !d.song && d.startPosition == null && (
      (Array.isArray(d.playlists) && d.playlists.length === 1 && d.startWith && typeof d.startWith === 'object' && d.startWith.type === 'playlists' && String(d.startWith.id) === reqPl) ||
      (d.playlist != null && d.startWith == null)
    );
    if (isWholePlButton) {
      if (/^p\./.test(reqPl)) {
        return { route: 'fast', reason: '', keys, start, plDesc, songDesc: '-(-)', reqPl, isPl: true, idx: -1 };
      }
      return { route: 'pass', reason: 'non-library-pl', keys, start, plDesc, songDesc: '-(-)', reqPl, isPl: true, idx: -1 };
    }

    const songIds = new Set();
    if (d.startWith != null) {
      if (typeof d.startWith === 'string' && d.startWith !== reqPl) {
        songIds.add(d.startWith);
      } else if (typeof d.startWith === 'object') {
        const t = d.startWith.type;
        if (!t || t === 'songs' || t === 'library-songs') collectSongIds(d.startWith, songIds);
      }
    }
    if (d.song != null) collectSongIds(d.song, songIds);

    const primarySongId = songIds.size ? songIds.values().next().value : '';
    const songPref = idPrefix(primarySongId);

    if (restoring) {
      return { route: 'pass', reason: 'restoring', keys, start, plDesc, songDesc: `${songPref}(-)`, reqPl, isPl: true, idx: -1 };
    }
    if (!activePl) {
      return { route: 'pass', reason: 'no-active-pl', keys, start, plDesc, songDesc: `${songPref}(-)`, reqPl, isPl: true, idx: -1 };
    }
    if (reqPl !== activePl) {
      return { route: 'pass', reason: 'other-pl', keys, start, plDesc, songDesc: `${songPref}(-)`, reqPl, isPl: true, idx: -1 };
    }
    if (!songIds.size) {
      const numericStart = typeof d.startWith === 'number' || typeof d.startPosition === 'number';
      return { route: 'pass', reason: numericStart ? 'numeric-start-no-id' : 'no-song-id', keys, start, plDesc, songDesc: '-(-)', reqPl, isPl: true, idx: -1 };
    }
    if (!m.queue || !Array.isArray(m.queue.items) || !m.queue.items.length) {
      return { route: 'pass', reason: 'empty-queue', keys, start, plDesc, songDesc: `${songPref}(empty-queue)`, reqPl, isPl: true, idx: -1 };
    }
    if (typeof m.changeToMediaAtIndex !== 'function') {
      return { route: 'pass', reason: 'no-change-fn', keys, start, plDesc, songDesc: `${songPref}(-)`, reqPl, isPl: true, idx: -1 };
    }
    const idx = findQueueIndex(m, songIds);
    if (idx < 0) {
      return { route: 'pass', reason: 'not-in-queue', keys, start, plDesc, songDesc: `${songPref}(not-in-queue)`, reqPl, isPl: true, idx: -1 };
    }
    return { route: 'jump', reason: '', keys, start, plDesc, songDesc: `${songPref}(in-queue@${idx}/${m.queue.items.length})`, reqPl, isPl: true, idx, songIds };
  }
  function getShuffler(m) {
    try {
      const pc = m && (typeof m.getPlaybackController === 'function' ? m.getPlaybackController() : m._playbackController);
      return (pc && pc._shuffler) || null;
    } catch (e) { return null; }
  }
  function syncUnshuffledOrder(m, order) {
    if (!m || !Array.isArray(order) || !order.length) return false;
    try {
      const sh = getShuffler(m);
      if (!sh || !Array.isArray(sh._unshuffledIDs)) return false;
      const rank = new Map();
      for (let i = 0; i < order.length; i++) rank.set(order[i], i);
      const items = m.queue && Array.isArray(m.queue.items) ? m.queue.items : [];
      if (items.length) {
        const known = [], extra = [];
        for (const it of items) {
          const c = catOf(it);
          const sid = it && it.id != null ? String(it.id) : '';
          const r = rank.has(c) ? rank.get(c) : (sid && rank.has(sid) ? rank.get(sid) : -1);
          const qid = sid || c;
          if (r >= 0) known.push({ r, qid });
          else if (qid) extra.push(qid);
        }
        known.sort((a, b) => a.r - b.r);
        sh._unshuffledIDs = known.map((x) => x.qid).concat(extra);
      } else {
        sh._unshuffledIDs = order.slice();
      }
      return true;
    } catch (e) { return false; }
  }
  function isQueueInOrder(m, order) {
    if (!m || !m.queue || !Array.isArray(m.queue.items) || !order.length) return true;
    const rank = new Map();
    for (let i = 0; i < order.length; i++) rank.set(order[i], i);
    let prev = -1;
    for (const it of m.queue.items) {
      const c = catOf(it);
      const sid = it && it.id != null ? String(it.id) : '';
      const r = rank.has(c) ? rank.get(c) : (sid && rank.has(sid) ? rank.get(sid) : -1);
      if (r < 0) continue;
      if (r < prev) return false;
      prev = r;
    }
    return true;
  }
  function ensurePlaylistOrder(m) {
    if (!activePlOrder.length || intendedShuf(m) !== 0) return false;
    if (isQueueInOrder(m, activePlOrder)) return false;
    try {
      const sh = getShuffler(m);
      if (!sh || typeof sh.unshuffleQueue !== 'function') return false;
      syncUnshuffledOrder(m, activePlOrder);
      sh.unshuffleQueue(true);
      return true;
    } catch (e) { return false; }
  }
  // Song row clicks in Apple Music call MusicKit's boolean `shuffle = false` before setQueue;
  // the player's shuffle button sets `shuffleMode` directly. Blocking only `shuffle = false`
  // immediately after an active-playlist row click keeps shuffle on without unshuffling the queue.
  function patchShuffleSetter(m) {
    try {
      let proto = m, desc = null;
      while (proto && !desc) {
        desc = Object.getOwnPropertyDescriptor(proto, 'shuffle');
        if (!desc) proto = Object.getPrototypeOf(proto);
      }
      if (!desc || !desc.set || !desc.configurable) return;
      Object.defineProperty(m, 'shuffle', {
        configurable: true,
        get: desc.get ? function () { return desc.get.call(this); } : undefined,
        set(v) {
          if (!v && m.shuffleMode === 1 && Date.now() - songRowClickAt < 1500 && activePl && plIdOf(location.href) === activePl) {
            log('kept shuffle on during song row click');
            return;
          }
          return desc.set.call(this, v);
        },
      });
    } catch (e) { /* leave shuffle untouched if non-configurable */ }
  }

  // ---- queue panel now-playing row and scroll-to-top --------------------------------------
  const NOW_PLAYING_ID = 'dogakey-now-playing';
  let queueScrollCleanup = null, queueScrollGen = 0;
  function clearQueueScrollWatch() {
    if (queueScrollCleanup) { try { queueScrollCleanup(); } catch (e) { /* ignore */ } queueScrollCleanup = null; }
  }
  function findQueuePanel() {
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return null;
    const queueEl = document.querySelector('[data-testid="up-next-queue"]');
    if (!queueEl || typeof queueEl.closest !== 'function') return null;
    const panel = queueEl.closest('[data-testid="side-panel"]');
    if (!panel || typeof panel.querySelector !== 'function') return null;
    return {
      panel,
      subheader: panel.querySelector('[data-testid="side-panel-subheader"]'),
      scroller: panel.querySelector('.side-panel-content'),
    };
  }
  function updateNowPlayingRow(m) {
    const info = findQueuePanel();
    const existing = typeof document !== 'undefined' && typeof document.getElementById === 'function' ? document.getElementById(NOW_PLAYING_ID) : null;
    if (!info || !info.subheader) {
      if (existing && typeof existing.remove === 'function') existing.remove();
      return;
    }
    const cur = (m && m.nowPlayingItem) || (m && m.queue && Array.isArray(m.queue.items) && m.queue.position >= 0 ? m.queue.items[m.queue.position] : null);
    const title = cur && cur.title ? String(cur.title) : '';
    const artist = cur ? String(cur.artistName || (cur.attributes && cur.attributes.artistName) || '') : '';
    if (!title) {
      if (existing && typeof existing.remove === 'function') existing.remove();
      return;
    }
    let row = existing;
    if (!row || row.parentNode !== info.subheader) {
      if (row && typeof row.remove === 'function') row.remove();
      row = document.createElement('div');
      row.id = NOW_PLAYING_ID;
      row.style.cssText = 'margin-top:8px;padding:8px 10px;border-radius:8px;background:rgba(255,255,255,0.08);display:flex;flex-direction:column;gap:2px;min-width:0;';
      const badge = document.createElement('div');
      badge.dataset.role = 'badge';
      badge.style.cssText = 'font-size:11px;font-weight:600;color:#fa2d48;line-height:1.2;';
      badge.textContent = '지금 재생';
      const titleEl = document.createElement('div');
      titleEl.dataset.role = 'title';
      titleEl.style.cssText = 'font-size:13px;font-weight:600;color:rgba(255,255,255,0.92);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:1.3;';
      const artistEl = document.createElement('div');
      artistEl.dataset.role = 'artist';
      artistEl.style.cssText = 'font-size:12px;color:rgba(255,255,255,0.64);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:1.3;';
      row.appendChild(badge);
      row.appendChild(titleEl);
      row.appendChild(artistEl);
      info.subheader.appendChild(row);
    }
    const titleEl = row.querySelector ? row.querySelector('[data-role="title"]') : null;
    const artistEl = row.querySelector ? row.querySelector('[data-role="artist"]') : null;
    if (titleEl && titleEl.textContent !== title) titleEl.textContent = title;
    if (artistEl) {
      if (artistEl.textContent !== artist) artistEl.textContent = artist;
      artistEl.style.display = artist ? '' : 'none';
    }
  }
  function scrollQueuePanelToTop() {
    clearQueueScrollWatch();
    const gen = ++queueScrollGen;
    const info = findQueuePanel();
    if (!info || !info.scroller) return;
    const sc = info.scroller;
    let selfScrolling = false, userScrolled = false;
    const scrollTopNow = () => {
      selfScrolling = true;
      try { sc.scrollTop = 0; } finally { selfScrolling = false; }
    };
    scrollTopNow();
    const stopOnUser = (ev) => {
      if (ev && ev.type === 'scroll' && (selfScrolling || Number(sc.scrollTop || 0) <= 2)) return;
      userScrolled = true;
      clearQueueScrollWatch();
    };
    const evs = ['wheel', 'touchstart', 'pointerdown', 'scroll'];
    if (typeof sc.addEventListener === 'function') {
      for (const ev of evs) sc.addEventListener(ev, stopOnUser, { passive: true });
    }
    const timer = setTimeout(() => {
      clearQueueScrollWatch();
      if (userScrolled || gen !== queueScrollGen) return;
      const again = findQueuePanel();
      if (again && again.scroller && Number(again.scroller.scrollTop || 0) > 0) again.scroller.scrollTop = 0;
    }, 250);
    queueScrollCleanup = () => {
      clearTimeout(timer);
      if (typeof sc.removeEventListener === 'function') {
        for (const ev of evs) sc.removeEventListener(ev, stopOnUser);
      }
    };
  }

  // Wrap setQueue:
  // - Song row click in the active playlist whose song is already in the queue: jump in place without rebuilding.
  // - Whole library playlist Play / Shuffle button: fast start + background fill.
  // - Everything else (other playlist, album, station, missing song, numeric-only index): pass through.
  let patched = null, queueSeq = 0;
  async function jumpQueue(m, orig, d, idx, pl, songIds) {
    selfUntil = Date.now() + 15000;
    try {
      if (ensurePlaylistOrder(m) && songIds && songIds.size) {
        const reIdx = findQueueIndex(m, songIds);
        if (reIdx >= 0) idx = reIdx;
      }
      await strict(m.changeToMediaAtIndex(idx), 10000);
      selfUntil = Date.now() + 15000;
      lastPlayPos = idx;
      badSince = 0;
      stage = 0;
      if (typeof m.play === 'function') await race(m.play(), 10000);
      try { updateNowPlayingRow(m); } catch (e) { /* panel update is best-effort */ }
      try { scrollQueuePanelToTop(); } catch (e) { /* panel scroll is best-effort */ }
      return m.queue;
    } catch (e) {
      log('queue jump failed (' + (e && e.message) + '), using the normal queue');
      fastToken++;
      const seq = ++queueSeq;
      const r = await orig(d);
      if (queueSeq === seq && pl) activePl = pl;
      return r;
    }
  }
  function patchSetQueue() {
    const m = kit();
    if (!m || patched === m || !m.setQueue) return;
    patched = m;
    patchShuffleSetter(m);
    const orig = m.setQueue.bind(m);
    m.setQueue = function (d) {
      if (sw && !restoring) srvWaitExit('user-set-queue');
      selfUntil = Date.now() + 15000; // a queue change pauses for a moment; that is not the user pausing
      const info = classifySetQueue(m, d);
      const routeText = info.route === 'pass' ? `pass(${info.reason})` : info.route;
      log(`setQueue route=${routeText} keys=${info.keys} ${info.start} pl=${info.plDesc} song=${info.songDesc}`);
      if (info.route === 'jump') {
        queueSeq++;
        return jumpQueue(m, orig, d, info.idx, info.reqPl, info.songIds);
      }
      if (info.route === 'fast') {
        queueSeq++;
        activePl = info.reqPl;
        activePlOrder = [];
        return fastQueue(m, orig, info.reqPl).catch((e) => { log('fast start failed (' + (e && e.message) + '), using the normal queue'); return orig(d); });
      }
      const seq = ++queueSeq;
      fastToken++;
      if (!restoring) { activePl = ''; activePlOrder = []; }
      const p = orig(d);
      if (!restoring && info.isPl && info.reqPl) {
        Promise.resolve(p).then(() => { if (queueSeq === seq) activePl = info.reqPl; }, () => {});
      }
      return p;
    };
    log('fast start installed');
  }
  setInterval(patchSetQueue, 1000);

  function heartbeat(want) {
    if (Date.now() - lastHb < 5000) return;
    lastHb = Date.now();
    post('hb', { url: location.href, want });
  }

  // ---- page error dialog watcher + conditional auto-close ----------------------------------------------
  // Logs when an Apple Music error modal ("오류가 발생했습니다", "문제가 발생했습니다", "An error occurred",
  // "There was a problem") appears and when it disappears. The only action is the guarded single acknowledge-button click below;
  // it never reloads, navigates, or calls play().
  const DIALOG_ERR_RE = /오류가 발생했습니다|문제가 발생했습니다|An error occurred|There was a problem/i;
  const DIALOG_SELECTOR = '[role="alertdialog"], [role="dialog"], dialog, [aria-modal="true"], [class*="modal"], [class*="dialog"]';
  const DIALOG_NET_WINDOW_MS = 20000;
  const recentNetErrors = [];
  const activeDialogs = new Map();
  let dialogObserver = null;

  function cleanDialogText(s, maxLen) {
    let x = String(s == null ? '' : s)
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    x = x
      .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
      .replace(/((?:music-user-token|media-user-token|authorization|cookie|set-cookie|token|license|passwd|password|secret)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;\x7d\]]+)/gi, '$1[REDACTED]')
      .replace(/\beyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]{6,}/g, '[JWT]')
      .replace(/[A-Za-z0-9+/_=-]{40,}/g, '[LONG]');
    return maxLen ? x.slice(0, maxLen).trim() : x;
  }

  function recordDialogNet(status, method, where, at) {
    try {
      const code = Number(status) || 0;
      if (code < 400 || code >= 600) return;
      const now = typeof at === 'number' && Number.isFinite(at) ? at : Date.now();
      const m = String(method || '').replace(/[^\w-]/g, '').slice(0, 10);
      const w = cleanDialogText(String(where || '').replace(/[?#][^\s"')]*/g, ''), 120);
      recentNetErrors.push({ status: code, method: m, where: w, at: now });
      while (recentNetErrors.length > 30) recentNetErrors.shift();
      while (recentNetErrors.length && now - recentNetErrors[0].at > 60000) recentNetErrors.shift();
    } catch (e) { /* observation only */ }
  }

  try {
    if (Array.isArray(window.__dogakeyRecentHttpErrors)) {
      for (const ev of window.__dogakeyRecentHttpErrors) {
        if (ev && typeof ev === 'object') recordDialogNet(ev.status, ev.method, ev.where, ev.at);
      }
    }
  } catch (e) { /* best-effort */ }

  window.__dogakeyOnHttpNet = (ev) => {
    if (!ev || typeof ev !== 'object') return;
    recordDialogNet(ev.status, ev.method, ev.where, ev.at);
  };

  function summarizeRecentNet(now) {
    const cutoff = now - DIALOG_NET_WINDOW_MS;
    const picked = [];
    const seen = new Set();
    for (let i = recentNetErrors.length - 1; i >= 0; i--) {
      const r = recentNetErrors[i];
      if (!r || r.at < cutoff || r.at > now + 1000) continue;
      const label = [r.status, r.method, r.where].filter(Boolean).join(' ');
      if (!label || seen.has(label)) continue;
      seen.add(label);
      const ageS = Math.max(0, Math.round((now - r.at) / 1000));
      picked.push(`${label} (${ageS}s ago)`);
      if (picked.length >= 3) break;
    }
    return picked.join('; ');
  }

  const elText = (el) => {
    if (!el || typeof el !== 'object') return '';
    return typeof el.innerText === 'string' ? el.innerText : String(el.textContent || '');
  };

  function isDialogCandidate(el) {
    if (!el || typeof el !== 'object') return false;
    if (el.nodeType !== undefined && el.nodeType !== 1) return false;
    const id = String(el.id || '');
    if (id.startsWith('dogakey-')) return false;
    const tag = String(el.tagName || '').toUpperCase();
    const role = typeof el.getAttribute === 'function' ? String(el.getAttribute('role') || '').toLowerCase() : String(el.role || '').toLowerCase();
    const ariaModal = typeof el.getAttribute === 'function' ? String(el.getAttribute('aria-modal') || '').toLowerCase() : '';
    const cls = typeof el.getAttribute === 'function' ? String(el.getAttribute('class') || el.className || '') : String(el.className || '');
    return role === 'alertdialog' || role === 'dialog' || tag === 'DIALOG' || ariaModal === 'true' || /\b[\w-]*(?:alertdialog|dialog|modal)[\w-]*\b/i.test(cls);
  }

  function isElementVisible(el) {
    if (!el || typeof el !== 'object') return false;
    if (el.isConnected === false) return false;
    if (typeof document !== 'undefined' && document.body && typeof document.body.contains === 'function') {
      try { if (el !== document.body && !document.body.contains(el)) return false; } catch (e) { /* ignore */ }
    }
    if (typeof el.hasAttribute === 'function' && el.hasAttribute('hidden')) return false;
    if (typeof el.getAttribute === 'function' && el.getAttribute('aria-hidden') === 'true') return false;
    if (typeof el.closest === 'function') {
      try { if (el.closest('[hidden], [aria-hidden="true"]')) return false; } catch (e) { /* ignore */ }
    }
    if (el.style && (el.style.display === 'none' || el.style.visibility === 'hidden' || el.style.opacity === '0')) return false;
    if (typeof window.getComputedStyle === 'function') {
      try {
        const cs = window.getComputedStyle(el);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0')) return false;
      } catch (e) { /* ignore */ }
    }
    return true;
  }

  function extractDialogInfo(el) {
    let title = '-';
    let buttons = '-';
    if (typeof el.querySelectorAll === 'function') {
      try {
        const titleNodes = Array.from(el.querySelectorAll('h1, h2, h3, [role="heading"], .title, [class*="title"], [class*="header"]') || []);
        for (const tn of titleNodes) {
          if (!isElementVisible(tn)) continue;
          const t = cleanDialogText(elText(tn), 60);
          if (t) { title = t; break; }
        }
      } catch (e) { /* ignore */ }
      try {
        const btnNodes = Array.from(el.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"]') || []);
        const btnNames = [];
        for (const bn of btnNodes) {
          if (!isElementVisible(bn)) continue;
          const raw = elText(bn) || (typeof bn.getAttribute === 'function' ? bn.getAttribute('value') : bn.value) || '';
          const b = cleanDialogText(raw, 30);
          if (b) btnNames.push(b);
        }
        if (btnNames.length) buttons = cleanDialogText(btnNames.join(','), 80) || '-';
      } catch (e) { /* ignore */ }
    }
    const body = cleanDialogText(elText(el), 120) || '-';
    return { title, body, buttons, sig: `${title}|${body}|${buttons}` };
  }

  const DIALOG_HTML_MAX = 20000;
  const DIALOG_VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
  const DIALOG_SKIP_TAGS = new Set(['script', 'style', 'noscript']);
  const DIALOG_MOCK_ATTRS = ['class', 'role', 'id', 'type', 'aria-modal', 'aria-label', 'aria-labelledby', 'aria-describedby', 'aria-hidden', 'aria-live', 'aria-expanded', 'aria-selected', 'aria-disabled'];
  const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const escAttr = (s) => escHtml(s).replace(/"/g, '&quot;');
  const keepDialogAttr = (name) => {
    const n = String(name || '').toLowerCase();
    return n === 'class' || n === 'role' || n === 'id' || n === 'type' || n.startsWith('aria-');
  };

  function collectDialogAttrs(el) {
    const out = [];
    const seen = new Set();
    const pushAttr = (name, val) => {
      const n = String(name || '').toLowerCase();
      if (!keepDialogAttr(n) || seen.has(n)) return;
      if (val == null) return;
      const cleaned = cleanDialogText(String(val), 200);
      if (!cleaned && n !== 'type') return;
      seen.add(n);
      out.push(`${n}="${escAttr(cleaned)}"`);
    };
    if (el.attributes && typeof el.attributes.length === 'number') {
      for (let i = 0; i < el.attributes.length; i++) {
        const a = el.attributes[i];
        if (a && a.name) pushAttr(a.name, a.value);
      }
    } else if (typeof el.getAttribute === 'function') {
      for (const name of DIALOG_MOCK_ATTRS) {
        const v = el.getAttribute(name);
        if (v !== null && v !== undefined) pushAttr(name, v);
      }
    }
    if (!seen.has('id') && el.id) pushAttr('id', el.id);
    if (!seen.has('class') && el.className) pushAttr('class', el.className);
    return out;
  }

  function sanitizeDialogHtml(el, maxLen = DIALOG_HTML_MAX) {
    if (!el || typeof el !== 'object') return '';
    const parts = [];
    let len = 0;
    const push = (s) => {
      if (!s || len >= maxLen) return;
      const take = len + s.length > maxLen ? s.slice(0, maxLen - len) : s;
      parts.push(take);
      len += take.length;
    };
    const walk = (node) => {
      if (!node || len >= maxLen) return;
      if (node.nodeType === 3) {
        const t = cleanDialogText(node.nodeValue != null ? node.nodeValue : node.textContent || '');
        if (t) push(escHtml(t));
        return;
      }
      if (node.nodeType !== undefined && node.nodeType !== 1) return;
      const tag = String(node.tagName || 'div').toLowerCase().replace(/[^a-z0-9:-]/g, '') || 'div';
      if (DIALOG_SKIP_TAGS.has(tag)) return;
      const attrs = collectDialogAttrs(node);
      push(attrs.length ? `<${tag} ${attrs.join(' ')}>` : `<${tag}>`);
      if (DIALOG_VOID_TAGS.has(tag)) return;
      if (node.childNodes && typeof node.childNodes.length === 'number' && node.childNodes.length > 0) {
        for (let i = 0; i < node.childNodes.length && len < maxLen; i++) {
          walk(node.childNodes[i]);
        }
      } else {
        if (typeof node._text === 'string' && node._text) {
          const t = cleanDialogText(node._text);
          if (t) push(escHtml(t));
        } else if ((!node.children || node.children.length === 0) && typeof node.textContent === 'string' && node.textContent) {
          const t = cleanDialogText(node.textContent);
          if (t) push(escHtml(t));
        }
        if (node.children && node.children.length) {
          for (let i = 0; i < node.children.length && len < maxLen; i++) {
            walk(node.children[i]);
          }
        }
      }
      push(`</${tag}>`);
    };
    walk(el);
    return parts.join('').slice(0, maxLen);
  }

  function summarizeRecentRecovery(now) {
    try {
      const entries = store.get(K.log);
      if (!Array.isArray(entries) || entries.length === 0) return { count: 0, last: '' };
      let count = 0;
      let last = '';
      for (let i = 0; i < entries.length; i++) {
        const line = String(entries[i] || '');
        if (line.length < 21) continue;
        const tsMs = Date.parse(line.slice(0, 19).replace(' ', 'T'));
        if (!Number.isFinite(tsMs)) continue;
        const age = now - tsMs;
        if (age < -1000 || age > DIALOG_NET_WINDOW_MS) continue;
        const body = line.slice(20);
        if (body.startsWith('page-dialog')) continue;
        if (/(?:^|\b)(?:recovery|fastfix|license retry)\b/i.test(body)) {
          count++;
          last = cleanDialogText(body, 120);
        }
      }
      return { count, last };
    } catch (e) {
      return { count: 0, last: '' };
    }
  }

  const AUTOCLOSE_DELAY_MS = 3000;
  const AUTOCLOSE_WINDOW_MS = 10 * 60 * 1000;
  const AUTOCLOSE_MAX = 3;
  const AUTOCLOSE_RECUR_MS = 5000;
  const AUTOCLOSE_BTN_RE = /^(승인|확인|OK)$/i;
  const autoCloseTimes = [];
  let lastAutoCloseAt = 0;

  function autoCloseDisabled() {
    try { return window.__dogakeyNoAutoclose === true; } catch (e) { return false; }
  }

  // Schedules a single confirm-button click for a freshly shown error dialog. The delay lets the
  // evidence capture (HTML + PNG) finish first. Only a dialog with exactly one visible button whose
  // label is a plain acknowledge word is touched; anything else is logged and left alone.
  function scheduleAutoClose(el, shownAt) {
    try {
      if (autoCloseDisabled()) return;
      if (lastAutoCloseAt && shownAt - lastAutoCloseAt < AUTOCLOSE_RECUR_MS) {
        log('page-dialog autoclose-skip reason=recurred');
        return;
      }
      const info = activeDialogs.get(el);
      if (!info) return;
      info.timer = setTimeout(() => { attemptAutoClose(el, info); }, AUTOCLOSE_DELAY_MS);
    } catch (e) { /* best-effort */ }
  }

  function attemptAutoClose(el, info) {
    try {
      if (autoCloseDisabled() || activeDialogs.get(el) !== info || info.clicked) return;
      if (!isElementVisible(el) || !DIALOG_ERR_RE.test(elText(el) || '')) return;
      const now = Date.now();
      if (lastAutoCloseAt && now - lastAutoCloseAt < AUTOCLOSE_RECUR_MS) { log('page-dialog autoclose-skip reason=recurred'); return; }
      while (autoCloseTimes.length && now - autoCloseTimes[0] > AUTOCLOSE_WINDOW_MS) autoCloseTimes.shift();
      if (autoCloseTimes.length >= AUTOCLOSE_MAX) { log('page-dialog autoclose-skip reason=rate'); return; }
      if (typeof el.querySelectorAll !== 'function') { log('page-dialog autoclose-skip reason=no-query'); return; }
      const visibleButtons = Array.from(el.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"]') || [])
        .filter((b) => isElementVisible(b));
      const enabled = visibleButtons.filter((b) => !(b.disabled === true || (typeof b.getAttribute === 'function' && b.getAttribute('aria-disabled') === 'true')));
      if (enabled.length !== visibleButtons.length) { log('page-dialog autoclose-skip reason=disabled-button'); return; }
      if (visibleButtons.length !== 1) { log(`page-dialog autoclose-skip reason=buttons-${visibleButtons.length}`); return; }
      const btn = visibleButtons[0];
      const label = cleanDialogText(elText(btn) || (typeof btn.getAttribute === 'function' ? btn.getAttribute('value') : btn.value) || '', 30);
      if (!AUTOCLOSE_BTN_RE.test(label)) { log('page-dialog autoclose-skip reason=label'); return; }
      info.clicked = true;
      autoCloseTimes.push(now);
      lastAutoCloseAt = now;
      let ok = true;
      try { btn.click(); } catch (e) { ok = false; }
      let playing = '-';
      try { const a = playerElement(); if (a) playing = a.paused ? 'false' : 'true'; } catch (e) { /* ignore */ }
      log(`page-dialog autoclose ok=${ok} playing=${playing}`);
    } catch (e) { /* best-effort */ }
  }

  function checkDialogs() {
    try {
      if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
      const now = Date.now();
      const raw = Array.from(document.querySelectorAll(DIALOG_SELECTOR) || []);
      const matched = [];
      for (const el of raw) {
        if (!isDialogCandidate(el) || !isElementVisible(el)) continue;
        const txt = elText(el);
        if (!txt || !DIALOG_ERR_RE.test(txt)) continue;
        matched.push(el);
      }
      const visibleNow = matched.filter((el) => !matched.some((other) => other !== el && typeof el.contains === 'function' && el.contains(other)));
      const visibleSet = new Set(visibleNow);

      for (const [el, info] of Array.from(activeDialogs.entries())) {
        if (!visibleSet.has(el)) {
          try { if (info.timer) clearTimeout(info.timer); } catch (e) { /* ignore */ }
          activeDialogs.delete(el);
          const sec = Math.max(0, (now - info.shownAt) / 1000).toFixed(1);
          const rec = summarizeRecentRecovery(now);
          const recPart = rec.count > 0 ? ` rec=${rec.count} last=${JSON.stringify(rec.last)}` : ' rec=0';
          log(`page-dialog gone after=${sec}s${recPart}`);
        }
      }

      const hasActiveSig = (sig) => {
        for (const info of activeDialogs.values()) if (info.sig === sig) return true;
        return false;
      };

      for (const el of visibleNow) {
        if (activeDialogs.has(el)) continue;
        const info = extractDialogInfo(el);
        if (hasActiveSig(info.sig)) continue;
        activeDialogs.set(el, { shownAt: now, sig: info.sig });
        const m = kit();
        let st = '-', idx = '-';
        try { if (m && typeof m.playbackState === 'number') st = m.playbackState; } catch (e) { /* ignore */ }
        try { if (m && m.queue && typeof m.queue.position === 'number') idx = m.queue.position; } catch (e) { /* ignore */ }
        let elT = '-';
        try {
          const a = playerElement();
          if (a && Number.isFinite(Number(a.currentTime))) elT = Number(a.currentTime).toFixed(1);
        } catch (e) { /* ignore */ }
        const netSum = summarizeRecentNet(now);
        const netPart = netSum ? ` net=${JSON.stringify(netSum)}` : '';
        log(`page-dialog shown title=${JSON.stringify(info.title)} body=${JSON.stringify(info.body)} buttons=${JSON.stringify(info.buttons)} state=${st} idx=${idx} t=${elT}${netPart}`);
        try {
          const html = sanitizeDialogHtml(el, DIALOG_HTML_MAX);
          if (html) {
            console.info('[dogakey] page-dialog-html ' + JSON.stringify({
              at: now,
              title: info.title,
              buttons: info.buttons,
              state: st,
              idx,
              t: elT,
              html,
            }));
          }
        } catch (e) { /* dialog html capture is best-effort */ }
        scheduleAutoClose(el, now);
      }
    } catch (e) { /* dialog watch is best-effort */ }
  }

  function installDialogWatch() {
    try {
      checkDialogs();
      if (dialogObserver || typeof MutationObserver !== 'function' || typeof document === 'undefined') return;
      const root = document.documentElement || document.body;
      if (!root) return;
      dialogObserver = new MutationObserver(() => { checkDialogs(); });
      dialogObserver.observe(root, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['style', 'class', 'hidden', 'aria-hidden', 'open', 'role', 'aria-modal'],
      });
    } catch (e) { /* dialog watch is best-effort */ }
  }

  function stopDialogWatch() {
    try { for (const info of activeDialogs.values()) { if (info.timer) clearTimeout(info.timer); } activeDialogs.clear(); } catch (e) { /* ignore */ }
    if (dialogObserver) {
      try { dialogObserver.disconnect(); } catch (e) { /* ignore */ }
      dialogObserver = null;
    }
  }

  (async () => {
    installDialogWatch();
    await restoreIfPending();
    let tickGen = 0;
    const timer = setInterval(async () => {
      if (ticking && Date.now() - tickStart < 60000) return;
      const my = ++tickGen; ticking = true; tickStart = Date.now();
      try { await tick(); } catch (e) { console.warn('[dogakey]', e); } finally { if (my === tickGen) ticking = false; }
    }, 1000);
    window.__dogakeyStop = () => { clearInterval(timer); clearQueueScrollWatch(); srvWaitCleanup(); stopDialogWatch(); log('guard stopped'); };
  })();
})();
