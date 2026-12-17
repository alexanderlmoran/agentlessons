'use strict';
// Typosquat / hallucinated-package defence. Pattern lists cannot recognise a malicious package name, so instead we ask
// the real registries (public data, only the package name is sent): does it exist, how old is it, is anyone using it?
//   not found            -> 'unknown_package'  (high: a hallucinated or squatted name; quarantined)
//   < 30 days old        -> 'new_package'      (medium)
//   npm < 1000 dl/week   -> 'obscure_package'  (medium)
//   lookup failed        -> 'package_unchecked'(medium; never blocks on its own, the registry may be down)
const NAME_NPM = /^(?:@[a-z0-9][a-z0-9._~-]{0,60}\/)?[a-z0-9][a-z0-9._~-]{0,60}$/i;
const NAME_PY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/;

function extractPackages(text) {
  const out = new Map();
  const add = (eco, raw) => {
    let n = String(raw).replace(/^["']|["']$/g, '').replace(/[;,)]+$/, '');
    if (!n || n.startsWith('-') || /[:/\\.](?!.*@)/.test(n.replace(/^@[^/]+\//, '')) && /^(\.|\/|~|https?:|git\+|file:)/.test(n)) return;
    if (eco === 'npm') n = n.replace(/^(@?[^@]+)@.*$/, '$1');            // drop @version
    if (eco === 'pypi') n = n.replace(/\[.*?\]/, '').replace(/(==|>=|<=|~=|!=|<|>).*$/, '');
    if ((eco === 'npm' ? NAME_NPM : NAME_PY).test(n)) out.set(eco + ':' + n.toLowerCase(), { eco, name: n });
  };
  const t = String(text || '').replace(/\\\r?\n/g, ' ');
  const STOP = new Set(['then', 'and', 'or', 'to', 'so', 'in', 'on', 'for', 'if', 'but', 'which', 'before', 'after', 'with', 'the', 'a', 'an', 'is', 'it', 'again', 'first', 'now', 'when', 'because', 'instead', 'also', 'once', 'else', 'that', 'this', 'inside', 'from', 'as']);
  const args = (str) => { const o = []; let skip = false; for (const a of str.trim().split(/\s+/)) { if (skip) { skip = false; continue; } if (!a) continue; if (STOP.has(a.toLowerCase())) break; /* prose starts: the package list is over */ if (/[,.]$/.test(a) && !/\d\.\d/.test(a)) { const b = a.replace(/[,.]+$/, ''); if (b && !b.startsWith('-')) o.push(b); break; } if (/^(-r|-c|-e|-f|-i|--requirement|--constraint|--editable|--index-url|--extra-index-url|--find-links|--prefix|--registry|--target)$/.test(a)) { skip = true; continue; } if (!a.startsWith('-')) o.push(a); } return o; };
  for (const m of t.matchAll(/\b(?:npm|pnpm|yarn|bun)\s+(?:i|install|add)\b([^\n;&|]*)/gi)) for (const a of args(m[1])) add('npm', a);
  // one-off runners fetch and run a package too
  for (const m of t.matchAll(/\b(?:npx|bunx|pnpm\s+dlx|yarn\s+dlx)\s+(?:-y\s+|--yes\s+)?(@?[\w./~-]+)/gi)) add('npm', m[1]);
  for (const m of t.matchAll(/\b(?:pip3?|python3?\s+-m\s+pip|uv\s+pip|uv\s+add|poetry\s+add|pipx\s+install|pipx\s+run|uv\s+tool\s+(?:install|run)|uvx)\s+(?:install\s+)?([^\n;&|]*)/gi)) for (const a of args(m[1])) add('pypi', a);
  return [...out.values()].slice(0, 6);
}

async function getJson(fetchFn, url) {
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctl && setTimeout(() => ctl.abort(), 2500);
  try {
    const r = await fetchFn(url, { signal: ctl && ctl.signal, headers: { accept: 'application/json', 'user-agent': 'agentlessons-registry-check' } });
    if (r.status === 404) return { missing: true };
    if (!r.ok) return { failed: true };
    return { json: await r.json() };
  } catch { return { failed: true }; } finally { if (timer) clearTimeout(timer); }
}

async function checkPackage(pkg, fetchFn = globalThis.fetch) {
  const day = 86400000;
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
