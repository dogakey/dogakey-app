// Back navigation for the Apple Music page: the app window has no browser toolbar, so a detail view has no way out.
// Only history entries of the current document are used. Going back across a full page load would stop playback.
(() => {
  if (window.__dogakeyNav || !window.navigation) return;
  const nav = window.navigation;
  const canBack = () => {
    const cur = nav.currentEntry;
    if (!cur || cur.index < 1) return false;
    const prev = nav.entries()[cur.index - 1];
    return !!prev && prev.sameDocument;
  };
  const canForward = () => {
    const cur = nav.currentEntry;
    if (!cur) return false;
    const next = nav.entries()[cur.index + 1];
    return !!next && next.sameDocument;
  };
  // A cancelled traversal rejects both promises.
  const settle = (r) => { r.committed.catch(() => {}); r.finished.catch(() => {}); };
  const back = () => { if (canBack()) settle(nav.back()); };
  const forward = () => { if (canForward()) settle(nav.forward()); };

  // Same size and glass material as the round buttons of Apple's detail views.
  const btn = document.createElement('button');
  btn.id = 'dogakey-back';
  btn.type = 'button';
  btn.title = 'Back (Alt+Left)';
  btn.setAttribute('aria-label', 'Back');
  btn.style.cssText = 'position:fixed;z-index:2147483646;width:42px;height:36px;padding:0;border:0;border-radius:1000px;' +
    'background:transparent;cursor:pointer;display:none;transition:transform .12s ease';
  const BASE = 'position:absolute;inset:0;border-radius:inherit;pointer-events:none;';
  const layer = () => {
    const el = document.createElement('span');
    el.setAttribute('aria-hidden', 'true');
    el.style.cssText = BASE;
    btn.appendChild(el);
    return el;
  };
  const glass = layer(), rim = layer();
  glass.style.backdropFilter = 'saturate(2.2) blur(16px)';
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 28 28');
  svg.setAttribute('aria-hidden', 'true');
  svg.style.cssText = 'position:absolute;left:7px;top:4px;width:28px;height:28px;pointer-events:none';
  const arrow = document.createElementNS(NS, 'path');
  arrow.setAttribute('d', 'M16.25 8.25 10.5 14l5.75 5.75');
  for (const [k, v] of [['fill', 'none'], ['stroke-width', '2.2'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round']]) arrow.setAttribute(k, v);
  svg.appendChild(arrow);
  btn.appendChild(svg);
  const press = (on) => { btn.style.transform = on ? 'scale(.92)' : ''; };
  btn.addEventListener('pointerdown', () => press(true));
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) btn.addEventListener(ev, () => press(false));
  btn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); press(false); back(); });

  const logoOf = (side) => side && (side.querySelector('.logo svg') || side.querySelector('.logo'));
  // The logo is white on a dark sidebar and black on a light one (some detail views darken it even with a light
  // system theme).
  const isDark = (side) => {
    const logo = logoOf(side);
    const part = logo && (logo.querySelector('path') || logo);
    const cs = part && getComputedStyle(part);
    // Every HTML element reports a black "fill", so only an SVG part's fill means anything.
    const paintColor = cs && (part instanceof SVGElement && cs.fill.startsWith('rgb') ? cs.fill : cs.color);
    const m = paintColor && paintColor.match(/^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)/);
    if (!m) return window.matchMedia('(prefers-color-scheme: dark)').matches;
    return 0.299 * m[1] + 0.587 * m[2] + 0.114 * m[3] > 140;
  };
  const paint = (side) => {
    const dark = isDark(side);
    glass.style.backgroundColor = dark ? 'rgba(38,38,40,.6)' : 'rgba(245,245,247,.55)';
    glass.style.boxShadow = '0 10px 40px rgba(0,0,0,' + (dark ? '.2' : '.1') + ')';
    rim.style.boxShadow = 'inset 0 0 0 1px ' + (dark ? '#fff' : '#000');
    rim.style.opacity = dark ? '.2' : '.05';
    arrow.setAttribute('stroke', dark ? 'rgba(255,255,255,.92)' : 'rgba(0,0,0,.88)');
  };

  // In the sidebar, level with the Apple Music logo, so no content is ever covered. Where the sidebar becomes a
  // top bar (narrow window) the button sits in that bar, right of the menu icon.
  const update = () => {
    if (!document.body) return;
    if (!btn.isConnected) document.body.appendChild(btn);
    if (!canBack()) { btn.style.display = 'none'; return; }
    const side = document.querySelector('nav[data-testid="navigation"]') || document.querySelector('nav.navigation') ||
      document.querySelector('nav');
    const r = side && side.getBoundingClientRect();
    let left = 8, top = 8;
    if (r && r.width > 0 && r.height > 0 && r.right > 0) {
      const logo = logoOf(side);
      const l = logo && logo.getBoundingClientRect();
      const level = l && l.height > 0 ? Math.max(0, l.top + l.height / 2 - 18) : null;
      if (r.width < window.innerWidth / 2) {
        left = Math.max(8, r.right - 20 - 42);
        top = level === null ? 24 : level;
      } else if (r.height < window.innerHeight / 2) {
        left = 60;
        top = level === null ? 8 : level;
      } else {
        btn.style.display = 'none'; // the narrow window's menu is open over the page
        return;
      }
    }
    btn.style.left = left + 'px';
    btn.style.top = top + 'px';
    paint(side);
    btn.style.display = 'block';
  };
  nav.addEventListener('currententrychange', () => setTimeout(update, 0));
  window.addEventListener('resize', update);
  document.addEventListener('click', () => setTimeout(update, 50), true); // the narrow menu opens and closes by click
  setInterval(update, 1000); // the page re-renders and moves its columns without any event to hook
  window.__dogakeyNav = { back, forward };
  update();
})();
