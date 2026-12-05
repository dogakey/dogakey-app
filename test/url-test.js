// Checks canonicalUrl and reloadTarget of the guard, taken out of the file and run with a fake location.
// Usage: node test/url-test.js [src/guard/player-guard.js]
const fs = require('fs');
const src = fs.readFileSync(process.argv[2] || require('path').join(__dirname, '..', 'src', 'guard', 'player-guard.js'), 'utf8');
const pick = (name) => {
  const i = src.indexOf(`function ${name}(`);
  if (i < 0) throw new Error('missing ' + name);
  let depth = 0, j = src.indexOf('{', i);
  for (let k = j; k < src.length; k++) { if (src[k] === '{') depth++; else if (src[k] === '}' && --depth === 0) return src.slice(i, k + 1); }
  throw new Error('unbalanced ' + name);
};
const plLine = src.split('\n').find((l) => /plIdOf\s*=|function plIdOf/.test(l));
if (!plLine) throw new Error('missing plIdOf');
let fails = 0;
function check(label, got, want) { const ok = got === want; if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'} ${label}: ${got}${ok ? '' : ' (want ' + want + ')'}`); }
function run(href, activePl, acct) {
  const u = new URL(href);
  const location = { href, origin: u.origin, pathname: u.pathname };
  const accountSf = () => acct;
  const body = `${plLine.trim().startsWith('function') ? pick('plIdOf') : plLine}\n${pick('canonicalUrl')}\n${pick('reloadTarget')}\nreturn { canonicalUrl, reloadTarget };`;
  return new Function('location', 'accountSf', 'activePl', body)(location, accountSf, activePl);
}
const P = 'https://music.apple.com';
let f = run(`${P}/library/playlist/p.X`, '', 'kr');
check('no country -> kr', f.canonicalUrl(`${P}/library/playlist/p.X`, 'kr'), `${P}/kr/library/playlist/p.X`);
check('us -> kr', f.canonicalUrl(`${P}/us/library/playlist/p.X`, 'kr'), `${P}/kr/library/playlist/p.X`);
check('kr unchanged', f.canonicalUrl(`${P}/kr/library/playlist/p.X`, 'kr'), `${P}/kr/library/playlist/p.X`);
check('home no country', f.canonicalUrl(`${P}/home`, 'kr'), `${P}/kr/home`);
check('unknown path unchanged', f.canonicalUrl(`${P}/account/settings`, 'kr'), `${P}/account/settings`);
check('no account unchanged', f.canonicalUrl(`${P}/library/playlist/p.X`, ''), `${P}/library/playlist/p.X`);
check('query kept', f.canonicalUrl(`${P}/us/album/x/1?i=2`, 'kr'), `${P}/kr/album/x/1?i=2`);
check('reload from /library', f.reloadTarget({}), `${P}/kr/library/playlist/p.X`);
f = run(`${P}/kr/home`, 'p.Example123', 'kr');
check('reload from home with active playlist', f.reloadTarget({}), `${P}/kr/library/playlist/p.Example123`);
f = run(`${P}/kr/home`, '', 'kr');
check('reload from home without playlist', f.reloadTarget({}), `${P}/kr/home`);
f = run(`${P}/kr/library/playlist/p.A`, 'p.B', 'kr');
check('playlist page wins over active', f.reloadTarget({}), `${P}/kr/library/playlist/p.A`);
console.log(fails ? `FAILED ${fails}` : 'ALL PASS');
process.exit(fails ? 1 : 0);
