'use strict';
// Typosquat / hallucinated-package defence. Pattern lists cannot recognise a malicious package name, so instead we ask
// the real registries (public data, only the package name is sent): does it exist, how old is it, is anyone using it?
//   not found            -> 'unknown_package'  (high: a hallucinated or squatted name; quarantined)
//   < 30 days old        -> 'new_package'      (medium; npm, PyPI, crates.io, RubyGems)
//   npm < 1000 dl/week   -> 'obscure_package'  (medium)
//   lookup failed        -> 'package_unchecked'(medium; never blocks on its own, the registry may be down)
//   nothing to ask       -> 'package_unchecked'(a third-party brew tap, cargo --git/--path, gem --source/--git: not on the public registry)
// Registries: npm (npm/pnpm/yarn/bun add, npx, bunx, dlx), PyPI (pip, uv, poetry, pipx, uvx), crates.io (cargo add/install),
// the Go module proxy (go get/install, go run MODULE@version), RubyGems (gem install, bundle add), Homebrew (brew install [--cask]).
const NAME_NPM = /^(?:@[a-z0-9][a-z0-9._~-]{0,60}\/)?[a-z0-9][a-z0-9._~-]{0,60}$/i;
const NAME_PY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/;
const NAME_CRATE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const NAME_GEM = /^(?=.*[A-Za-z])[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/;        // a letter somewhere: "7.0" from -v '~> 7.0' is not a gem
const NAME_GO = /^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)+(?:\/[A-Za-z0-9._~-]+)*$/; // a dotted host first: "fmt", "./...", "all" are not modules
const NAME_BREW = /^[a-z0-9][a-z0-9@._+-]{0,60}$/;                         // '@' is part of the name: python@3.12, node@20
const NAME = { npm: NAME_NPM, pypi: NAME_PY, crates: NAME_CRATE, gems: NAME_GEM, go: NAME_GO, brew: NAME_BREW };
const CASED = { gems: true, go: true };                                     // RubyGems names and module paths are case-sensitive
// flags whose next word is a value, not a package
const VALUE_FLAGS = /^(-r|-c|-e|-f|-i|--requirement|--constraint|--editable|--index-url|--extra-index-url|--find-links|--prefix|--registry|--target)$/;
const CARGO_VALUE = /^(-F|--features|--vers|--version|--root|--bin|--example|--target|--target-dir|--rename|-p|--package|--manifest-path|--profile|-j|--jobs|--config|-Z|--git|--path|--branch|--tag|--rev|--registry|--index|--color|--lockfile-path)$/;
const GO_VALUE = /^--?(tags|ldflags|gcflags|asmflags|gccgoflags|o|mod|modfile|p|overlay|pkgdir|toolexec|exec|buildmode|compiler|buildvcs|pgo|C)$/;
const GEM_VALUE = /^(-v|--version|-i|--install-dir|-n|--bindir|-s|--source|--platform|-P|--trust-policy|-g|--file|--build-root|--target-rbconfig|--with|--without)$/;
const BUNDLE_VALUE = /^(-v|--version|-g|--group|-s|--source|-r|--require|--path|--git|--github|--branch|--ref|--glob)$/;
const BREW_VALUE = /^--(cc|appdir|fontdir|language)$/;
// the name comes from somewhere other than the public registry: it cannot be checked there
const CARGO_ELSEWHERE = /(^|\s)--(git|path|registry|index)(?=[\s=]|$)/;
const GEM_ELSEWHERE = /(^|\s)(-s|--source|--git|--github|--path|-l|--local)(?=[\s=]|$)/;

function extractPackages(text) {
  const out = new Map();
  const add = (eco, raw, opt = {}) => {
    let n = String(raw).replace(/^["']|["']$/g, '').replace(/[;,)]+$/, '');
    if (!n || n.startsWith('-') || /[:/\\.](?!.*@)/.test(n.replace(/^@[^/]+\//, '')) && /^(\.|\/|~|https?:|git\+|file:)/.test(n)) return;
    if (eco === 'npm') n = n.replace(/^(@?[^@]+)@.*$/, '$1');            // drop @version
    if (eco === 'pypi') n = n.replace(/\[.*?\]/, '').replace(/(==|>=|<=|~=|!=|<|>).*$/, '');
    if (eco === 'crates') n = n.replace(/@.*$/, '');                     // serde@1.0
    if (eco === 'gems') { if (/\.gem$/i.test(n)) return; n = n.replace(/:.*$/, ''); }   // a local .gem file; rails:7.1 pins a version
    if (eco === 'go') { if (/@none$/.test(n)) return; n = n.replace(/@.*$/, ''); }      // MODULE@version (@none removes it)
    if (eco === 'brew') {
      n = n.toLowerCase();
      const tap = /^([a-z0-9_-]+)\/([a-z0-9_-]+)\/([^/]+)$/.exec(n);
      if (tap && tap[1] === 'homebrew' && /^(core|cask)$/.test(tap[2])) { n = tap[3]; opt = { kind: tap[2] === 'cask' ? 'cask' : 'formula' }; }
      else if (tap) { if (NAME_BREW.test(tap[3])) out.set('brew:' + n, { eco, name: n, unchecked: true }); return; } // third-party tap: no index to ask
      if (/\.rb$/.test(n)) return;                                       // a local formula file
    }
    if (NAME[eco].test(n)) out.set(eco + ':' + (opt.kind ? opt.kind + ':' : '') + (CASED[eco] ? n : n.toLowerCase()), { eco, name: n, ...opt });
  };
  const t = String(text || '').replace(/\\\r?\n/g, ' ');
  const STOP = new Set(['then', 'and', 'or', 'to', 'so', 'in', 'on', 'for', 'if', 'but', 'which', 'before', 'after', 'with', 'the', 'a', 'an', 'is', 'it', 'again', 'first', 'now', 'when', 'because', 'instead', 'also', 'once', 'else', 'that', 'this', 'inside', 'from', 'as']);
  const args = (str, valueFlags = VALUE_FLAGS) => { const o = []; let skip = false; for (const a of str.trim().split(/\s+/)) { if (skip) { skip = false; continue; } if (!a) continue; if (STOP.has(a.toLowerCase())) break; /* prose starts: the package list is over */ if (/[,.]$/.test(a) && !/\d\.\d/.test(a)) { const b = a.replace(/[,.]+$/, ''); if (b && !b.startsWith('-')) o.push(b); break; } if (valueFlags.test(a)) { skip = true; continue; } if (!a.startsWith('-')) o.push(a); } return o; };
  // a quoted value with spaces is one argument: --features "full macros", -v '~> 7.0'
  const quoted = (str) => str.replace(/(["'])(.*?)\1/g, (q) => q.replace(/\s+/g, '\u0001'));
  for (const m of t.matchAll(/\b(?:npm|pnpm|yarn|bun)\s+(?:i|install|add)\b([^\n;&|]*)/gi)) for (const a of args(m[1])) add('npm', a);
  // one-off runners fetch and run a package too
  for (const m of t.matchAll(/\b(?:npx|bunx|pnpm\s+dlx|yarn\s+dlx)\s+(?:-y\s+|--yes\s+)?(@?[\w./~-]+)/gi)) add('npm', m[1]);
  for (const m of t.matchAll(/\b(?:pip3?|python3?\s+-m\s+pip|uv\s+pip|uv\s+add|poetry\s+add|pipx\s+install|pipx\s+run|uv\s+tool\s+(?:install|run)|uvx)\s+(?:install\s+)?([^\n;&|]*)/gi)) for (const a of args(m[1])) add('pypi', a);
  for (const m of t.matchAll(/\bcargo\s+(?:\+\S+\s+)?(?:add|install)\b([^\n;&|]*)/gi)) {
    const s = quoted(m[1]), opt = CARGO_ELSEWHERE.test(s) ? { unchecked: true } : {};
    for (const a of args(s, CARGO_VALUE)) add('crates', a, opt);
  }
  // golang.org/x/tools/... (every package below) names the same module
  for (const m of t.matchAll(/\bgo\s+(?:get|install)\b([^\n;&|]*)/gi)) for (const a of args(quoted(m[1]).replace(/\/\.\.\.(?=[\s@]|$)/g, ''), GO_VALUE)) add('go', a);
  for (const m of t.matchAll(/\bgo\s+run\s+(?:-\S+\s+)*([\w.~-]+\/[^\s@;&|]+@[^\s;&|]+)/gi)) add('go', m[1]);   // like npx: fetches and runs it
  for (const [re, flags] of [[/\bgem\s+install\b([^\n;&|]*)/gi, GEM_VALUE], [/\bbundle\s+add\b([^\n;&|]*)/gi, BUNDLE_VALUE]]) for (const m of t.matchAll(re)) {
    const s = quoted(m[1]), opt = GEM_ELSEWHERE.test(s) ? { unchecked: true } : {};
    for (const a of args(s, flags)) add('gems', a, opt);
  }
  for (const m of t.matchAll(/\bbrew\s+(cask\s+)?install\b([^\n;&|]*)/gi)) {
    const s = quoted(m[2]), kind = m[1] || /(^|\s)--casks?(?=\s|$)/.test(s) ? 'cask' : /(^|\s)--formulae?(?=\s|$)/.test(s) ? 'formula' : undefined;
    for (const a of args(s, BREW_VALUE)) add('brew', a, kind ? { kind } : {});
  }
  return [...out.values()].slice(0, 6);
}

const UA = 'agentlessons-registry-check (+https://agentlessons.pages.dev)';   // crates.io asks for a User-Agent that says who we are

async function getJson(fetchFn, url, { missing = [404], parse = true } = {}) {
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctl && setTimeout(() => ctl.abort(), 2500);
  try {
    const r = await fetchFn(url, { signal: ctl && ctl.signal, headers: { accept: 'application/json', 'user-agent': UA } });
    if (missing.includes(r.status)) return { missing: true };
    if (!r.ok) return { failed: true };
    return { json: parse ? await r.json() : null };
  } catch { return { failed: true }; } finally { if (timer) clearTimeout(timer); }
}

// Some names can be known in several places. Found in any -> it exists; missing from all -> unknown; otherwise we cannot tell.
const found = (url, missing) => (f) => getJson(f, url, { missing, parse: false }).then((r) => (r.missing ? 'missing' : r.failed ? 'failed' : 'found'));
const listed = (url, key) => (f) => getJson(f, url).then((r) => (r.missing || r.failed || !r.json || typeof r.json !== 'object' ? 'failed' : Object.prototype.hasOwnProperty.call(r.json, key) ? 'found' : 'missing'));
async function ask(fetchFn, probes) {
  const s = await Promise.all(probes.map((p) => p(fetchFn)));
  return s.includes('found') ? 'found' : s.every((x) => x === 'missing') ? 'missing' : 'failed';
}
const verdict = (s) => (s === 'found' ? [] : s === 'missing' ? ['unknown_package'] : ['package_unchecked']);

// The Go proxy wants module paths case-encoded: github.com/BurntSushi/toml -> github.com/!burnt!sushi/toml
const goEscape = (p) => p.replace(/[A-Z]/g, (c) => '!' + c.toLowerCase());
// `go install golang.org/x/tools/cmd/goimports` names a PACKAGE; its module is a parent path (golang.org/x/tools). Like the go
// command, try the path and its parents down to the repo (host/owner/repo on GitHub-style hosts), at most 5 lookups. A real
// parent module means the name is not squattable (only its owner can add packages to it).
function goModulePaths(path) {
  const el = path.split('/'), min = Math.min(el.length, /^(github\.com|gitlab\.com|bitbucket\.org)$/.test(el[0]) ? 3 : 2);
  const c = [];
  for (let i = el.length; i >= min; i--) c.push(el.slice(0, i).join('/'));
  return c.length > 5 ? [c[0], ...c.slice(-4)] : c;
}

async function checkPackage(pkg, fetchFn = globalThis.fetch) {
  const day = 86400000;
  if (pkg.unchecked) return ['package_unchecked'];
  if (pkg.eco === 'npm') {
    const r = await getJson(fetchFn, `https://registry.npmjs.org/${pkg.name.replace('/', '%2F')}`);
    if (r.missing) return ['unknown_package'];
    if (r.failed) return ['package_unchecked'];
    const created = Date.parse(r.json && r.json.time && r.json.time.created);
    const flags = [];
    if (created && Date.now() - created < 30 * day) flags.push('new_package');
    const d = await getJson(fetchFn, `https://api.npmjs.org/downloads/point/last-week/${pkg.name}`);
    if (d.json && typeof d.json.downloads === 'number' && d.json.downloads < 1000) flags.push('obscure_package');
    return flags;
  }
  if (pkg.eco === 'crates') {
    // include= : the crate alone (about 1 kB), not its hundreds of versions
    const r = await getJson(fetchFn, `https://crates.io/api/v1/crates/${encodeURIComponent(pkg.name)}?include=`);
    if (r.missing) return ['unknown_package'];
    if (r.failed) return ['package_unchecked'];
    const created = Date.parse(r.json && r.json.crate && r.json.crate.created_at);
    return created && Date.now() - created < 30 * day ? ['new_package'] : [];
  }
  if (pkg.eco === 'gems') {
    const r = await getJson(fetchFn, `https://rubygems.org/api/v1/gems/${encodeURIComponent(pkg.name)}.json`);
    if (r.missing) return ['unknown_package'];
    if (r.failed) return ['package_unchecked'];
    // no first-release date here (the version list is up to 1.5 MB): a latest version under 30 days old that holds ALL
    // the gem's downloads means nothing older was ever used, so the gem is new
    const j = r.json || {}, latest = Date.parse(j.version_created_at);
    return latest && Date.now() - latest < 30 * day && j.downloads === j.version_downloads ? ['new_package'] : [];
  }
  if (pkg.eco === 'go') return verdict(await ask(fetchFn, goModulePaths(pkg.name).map((p) => found(`https://proxy.golang.org/${goEscape(p)}/@latest`, [404, 410]))));
  if (pkg.eco === 'brew') {
    const n = encodeURIComponent(pkg.name), formula = pkg.kind !== 'cask', cask = pkg.kind !== 'formula';
    const api = 'https://formulae.brew.sh/api/', gh = 'https://raw.githubusercontent.com/Homebrew/';
    let s = await ask(fetchFn, [formula && found(`${api}formula/${n}.json`), cask && found(`${api}cask/${n}.json`)].filter(Boolean));
    // brew also installs aliases (python3, openssl, postgresql) and old names (cask docker), which that API does not
    // know by name: ask homebrew-core's Aliases folder and the rename maps before calling the name unknown
    if (s === 'missing') s = await ask(fetchFn, [formula && found(`${gh}homebrew-core/HEAD/Aliases/${n}`), formula && listed(`${gh}homebrew-core/HEAD/formula_renames.json`, pkg.name), cask && listed(`${gh}homebrew-cask/HEAD/cask_renames.json`, pkg.name)].filter(Boolean));
    return verdict(s);
  }
  const r = await getJson(fetchFn, `https://pypi.org/pypi/${encodeURIComponent(pkg.name)}/json`);
  if (r.missing) return ['unknown_package'];
  if (r.failed) return ['package_unchecked'];
  const times = Object.values((r.json && r.json.releases) || {}).flat().map((f) => Date.parse(f.upload_time_iso_8601 || f.upload_time)).filter(Boolean);
  const first = times.length ? Math.min(...times) : 0;
  return first && Date.now() - first < 30 * day ? ['new_package'] : [];
}

// -> { flags: [...], high: bool }   (flags are de-duplicated)
async function scanPackages(text, fetchFn) {
  const pkgs = extractPackages(text);
  const results = await Promise.all(pkgs.map((p) => checkPackage(p, fetchFn)));
  const flags = [...new Set(results.flat())];
  return { flags, high: flags.includes('unknown_package'), packages: pkgs.map((p) => p.name) };
}

module.exports = { extractPackages, checkPackage, scanPackages };
