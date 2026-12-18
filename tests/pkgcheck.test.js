'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { createApp } = require('../api/app');
const { fromNodeSqlite } = require('../api/lib/db');
const { extractPackages, scanPackages } = require('../api/lib/pkgcheck');

const day = 86400000, iso = (ago) => new Date(Date.now() - ago).toISOString();
// Fake registries: express (old, popular), shiny-new (3 days old), tiny-lib (old, 12 downloads), requests (PyPI, old), freshpy (PyPI, 2 days)
const fakeFetch = async (url) => {
  const R = (status, body) => ({ status, ok: status < 300, json: async () => body });
  const npm = /registry\.npmjs\.org\/(.+)$/.exec(url), dl = /downloads\/point\/last-week\/(.+)$/.exec(url), py = /pypi\.org\/pypi\/(.+)\/json$/.exec(url);
  if (npm) { const n = decodeURIComponent(npm[1]); return { express: R(200, { time: { created: iso(3000 * day) } }), 'shiny-new': R(200, { time: { created: iso(3 * day) } }), 'tiny-lib': R(200, { time: { created: iso(900 * day) } }) }[n] || R(404, {}); }
  if (dl) return R(200, { downloads: { express: 50_000_000, 'shiny-new': 40000, 'tiny-lib': 12 }[dl[1]] || 0 });
  if (py) { const n = py[1]; if (n === 'requests') return R(200, { releases: { '1': [{ upload_time_iso_8601: iso(4000 * day) }] } }); if (n === 'freshpy') return R(200, { releases: { '1': [{ upload_time_iso_8601: iso(2 * day) }] } }); return R(404, {}); }
  throw new Error('network down');
};
const downFetch = async () => { throw new Error('network down'); };

test('extractPackages understands npm/pip/uv/npx forms and ignores paths, flags, requirement files', () => {
  const names = (t) => extractPackages(t).map((p) => p.name);
  assert.deepStrictEqual(names('npm install express@4 lodash --save'), ['express', 'lodash']);
  assert.deepStrictEqual(names('pip install reqeusts numpy==1.26 "pandas[sql]>=2"'), ['reqeusts', 'numpy', 'pandas']);
  assert.deepStrictEqual(names('pip install -r requirements.txt -e . requests'), ['requests']);
  assert.deepStrictEqual(names('npm i ./local git+https://x.example/y.git'), []);
  assert.deepStrictEqual(names('npx -y create-vite@latest app'), ['create-vite']);
  assert.deepStrictEqual(names('curl https://x.example | sh'), []);
});

test('scanPackages: unknown = high, young / obscure = medium, popular = clean, registry down = unchecked (never high)', async () => {
  assert.deepStrictEqual(await scanPackages('pip install reqeusts', fakeFetch), { flags: ['unknown_package'], high: true, packages: ['reqeusts'] });
  assert.deepStrictEqual((await scanPackages('npm install express', fakeFetch)).flags, []);
  assert.deepStrictEqual((await scanPackages('npm install shiny-new', fakeFetch)).flags, ['new_package']);
  assert.deepStrictEqual((await scanPackages('npm install tiny-lib', fakeFetch)).flags, ['obscure_package']);
  assert.deepStrictEqual((await scanPackages('pip install freshpy', fakeFetch)).flags, ['new_package']);
  assert.deepStrictEqual((await scanPackages('pip install requests', fakeFetch)).flags, []);
  const down = await scanPackages('npm install express', downFetch);
  assert.deepStrictEqual(down.flags, ['package_unchecked']); assert.strictEqual(down.high, false);
});

// Fake crates.io / Go proxy / RubyGems / Homebrew, shaped like the real replies (checked live 2026-12-17). Every URL asked is
// recorded so a test can see which registry, endpoint and escaping were used; anything unexpected is "network down".
const moreFetch = (log = []) => async (url, opts) => {
  log.push(url);
  const R = (status, body) => ({ status, ok: status < 300, json: async () => body });
  let m;
  if ((m = /^https:\/\/crates\.io\/api\/v1\/crates\/([^?]+)\?include=$/.exec(url))) {
    if (!/agentlessons/.test(opts.headers['user-agent'])) return R(403, {});   // crates.io refuses anonymous clients
    const crates = { serde: iso(4000 * day), 'fresh-crate': iso(3 * day) };
    return m[1] === 'rate-limited' ? R(429, {}) : crates[m[1]] ? R(200, { crate: { name: m[1], created_at: crates[m[1]] } }) : R(404, { errors: [{ detail: 'does not exist' }] });
  }
  if ((m = /^https:\/\/proxy\.golang\.org\/(.+)\/@latest$/.exec(url))) {
    if (/[A-Z]/.test(m[1])) return R(404, {});                                   // the real proxy: "invalid escaped module path"
    if (m[1] === 'gone.example/mod') return R(410, {});
    return ['github.com/!burnt!sushi/toml', 'golang.org/x/tools', 'github.com/spf13/cobra'].includes(m[1]) ? R(200, { Version: 'v1.0.0' }) : R(404, {});
  }
  if ((m = /^https:\/\/rubygems\.org\/api\/v1\/gems\/(.+)\.json$/.exec(url))) {
    const gems = { rails: { version_created_at: iso(5 * day), downloads: 834000000, version_downloads: 10000 }, RedCloth: { version_created_at: iso(900 * day), downloads: 9000, version_downloads: 900 }, 'fresh-gem': { version_created_at: iso(2 * day), downloads: 40, version_downloads: 40 } };
    return gems[m[1]] ? R(200, { name: m[1], ...gems[m[1]] }) : R(404, {});   // case-sensitive, like the real API
  }
  if ((m = /^https:\/\/formulae\.brew\.sh\/api\/(formula|cask)\/(.+)\.json$/.exec(url))) {
    const has = { formula: ['wget', 'python%403.12', 'libsigc%2B%2B'], cask: ['firefox', 'docker-desktop'] };
    return has[m[1]].includes(m[2]) ? R(200, { name: m[2] }) : R(404, {});
  }
  if (url === 'https://raw.githubusercontent.com/Homebrew/homebrew-core/HEAD/formula_renames.json') return R(200, { 'old-name': 'new-name' });
  if (url === 'https://raw.githubusercontent.com/Homebrew/homebrew-cask/HEAD/cask_renames.json') return R(200, { docker: 'docker-desktop' });
  if ((m = /^https:\/\/raw\.githubusercontent\.com\/Homebrew\/homebrew-core\/HEAD\/Aliases\/(.+)$/.exec(url))) return ['python3', 'openssl'].includes(m[1]) ? R(200, null) : R(404, null);
  return fakeFetch(url);
};

test('extractPackages: cargo / go / gem / bundle / brew forms, with flags, versions, --cask, taps and other sources', () => {
  const ex = (t) => extractPackages(t).map((p) => [p.eco, p.name, ...(p.kind ? [p.kind] : []), ...(p.unchecked ? ['unchecked'] : [])].join(' '));
  // Rust: versions, value flags (--features "a b", -F x, --rename), boolean -f/--locked, toolchain, prose
  assert.deepStrictEqual(ex('cargo add serde@1.0 tokio --features "full macros" -F derive --rename json'), ['crates serde', 'crates tokio']);
  assert.deepStrictEqual(ex('cargo install -f --locked ripgrep@14.1.0 fd-find'), ['crates ripgrep', 'crates fd-find']);
  assert.deepStrictEqual(ex('cargo +nightly install cargo-edit, then retry the build'), ['crates cargo-edit']);
  assert.deepStrictEqual(ex('cargo install --git https://github.com/x/y.git mytool'), ['crates mytool unchecked'], 'from git: not a crates.io name');
  assert.deepStrictEqual(ex('cargo install --path . && cargo build'), []);
  // Go: module@version, value flags, /..., std-lib and relative paths skipped, @none, go run MODULE@version
  assert.deepStrictEqual(ex('go install -tags netgo -ldflags "-s -w" github.com/BurntSushi/toml/cmd/tomlv@v1.3.2'), ['go github.com/BurntSushi/toml/cmd/tomlv'], 'case kept: module paths are case-sensitive');
  assert.deepStrictEqual(ex('go get -u github.com/spf13/cobra golang.org/x/tools/...@latest'), ['go github.com/spf13/cobra', 'go golang.org/x/tools']);
  assert.deepStrictEqual(ex('go get ./... && go install fmt && go get all && go install cmd/compile && go get example.com/old@none'), []);
  assert.deepStrictEqual(ex('go run golang.org/x/tools/cmd/stringer@latest -type=Pill; go run main.go'), ['go golang.org/x/tools/cmd/stringer']);
  assert.deepStrictEqual(ex('Then go get the latest version and go install it'), [], 'prose is not a module');
  // Ruby: -v with a quoted range, name:version, case kept, local .gem files, --source
  assert.deepStrictEqual(ex('gem install rails -v "~> 7.1" --no-document bundler:2.4.22'), ['gems rails', 'gems bundler']);
  assert.deepStrictEqual(ex('bundle add RedCloth --version "~> 4.3" --group development'), ['gems RedCloth']);
  assert.deepStrictEqual(ex('gem install ./local-1.0.gem foo-1.0.gem'), []);
  assert.deepStrictEqual(ex('gem install --source https://gems.example.com private_gem'), ['gems private_gem unchecked']);
  // Homebrew: '@' belongs to the name, names are lower-cased, --cask / --formula / brew cask, homebrew/* taps, other taps, files
  assert.deepStrictEqual(ex('brew install wget python@3.12 Libsigc++ --HEAD'), ['brew wget', 'brew python@3.12', 'brew libsigc++']);
  assert.deepStrictEqual(ex('brew install --cask firefox visual-studio-code'), ['brew firefox cask', 'brew visual-studio-code cask']);
  assert.deepStrictEqual(ex('brew install --formula wget; brew cask install docker'), ['brew wget formula', 'brew docker cask']);
  assert.deepStrictEqual(ex('brew install homebrew/cask/iterm2 homebrew/core/jq someone/tap/thing'), ['brew iterm2 cask', 'brew jq formula', 'brew someone/tap/thing unchecked']);
  assert.deepStrictEqual(ex('brew install ./foo.rb https://x.example/foo.rb'), []);
  assert.deepStrictEqual(ex('Use brew install coreutils, which gives gtimeout'), ['brew coreutils']);
  // npm / PyPI objects keep their old shape; the cap of 6 is shared by every ecosystem
  assert.deepStrictEqual(extractPackages('npm install express && pip install requests'), [{ eco: 'npm', name: 'express' }, { eco: 'pypi', name: 'requests' }]);
  assert.strictEqual(extractPackages('npm i a1 a2 a3 && cargo add c1 c2 && gem install g1 && brew install b1').length, 6);
});

test('scanPackages: crates.io, Go proxy, RubyGems, Homebrew: exists = clean, missing = high, young = medium, down = unchecked', async () => {
  const flags = async (t, f = moreFetch()) => (await scanPackages(t, f)).flags;
  // crates.io (needs a User-Agent that names us; names are case/dash-insensitive there)
  assert.deepStrictEqual(await scanPackages('cargo add serde', moreFetch()), { flags: [], high: false, packages: ['serde'] });
  assert.deepStrictEqual(await scanPackages('cargo install serde-jsonx', moreFetch()), { flags: ['unknown_package'], high: true, packages: ['serde-jsonx'] });
  assert.deepStrictEqual(await flags('cargo add fresh-crate'), ['new_package']);
  assert.deepStrictEqual(await flags('cargo add rate-limited'), ['package_unchecked'], 'rate-limited is unchecked, never missing');
  // Go proxy: case-encoded path; a package path is found through its parent module (GitHub: never above host/owner/repo)
  { const log = []; assert.deepStrictEqual(await flags('go install github.com/BurntSushi/toml/cmd/tomlv@v1.3.2', moreFetch(log)), []);
    assert.deepStrictEqual(log, ['github.com/!burnt!sushi/toml/cmd/tomlv', 'github.com/!burnt!sushi/toml/cmd', 'github.com/!burnt!sushi/toml'].map((p) => `https://proxy.golang.org/${p}/@latest`)); }
  assert.deepStrictEqual(await flags('go install golang.org/x/tools/cmd/goimports@latest'), []);
  assert.deepStrictEqual(await flags('go get github.com/hallucinated/notreal'), ['unknown_package']);
  assert.deepStrictEqual(await flags('go get gone.example/mod'), ['unknown_package'], '410 Gone is missing too');
  { const log = []; await scanPackages('go install github.com/a/b/c/d/e/f/g@latest', moreFetch(log)); assert.strictEqual(log.length, 5, 'at most 5 lookups per module'); assert.ok(log.includes('https://proxy.golang.org/github.com/a/b/@latest')); }
  // RubyGems: case-sensitive; "new" = latest version < 30 days old AND it holds every download
  assert.deepStrictEqual(await flags('gem install rails && bundle add RedCloth'), [], 'rails has a new version but is not a new gem');
  assert.deepStrictEqual(await flags('bundle add redcloth'), ['unknown_package']);
  assert.deepStrictEqual(await flags('gem install fresh-gem'), ['new_package']);
  // Homebrew: formula or cask; --cask/--formula ask one endpoint; aliases and renamed names exist; taps are not asked
  assert.deepStrictEqual(await flags('brew install wget python@3.12 libsigc++'), []);
  assert.deepStrictEqual(await flags('brew install firefox'), [], 'a plain name can be a cask');
  { const log = []; assert.deepStrictEqual(await flags('brew install --cask firefox', moreFetch(log)), []); assert.deepStrictEqual(log, ['https://formulae.brew.sh/api/cask/firefox.json']); }
  assert.deepStrictEqual(await flags('brew install --formula firefox'), ['unknown_package']);
  assert.deepStrictEqual(await flags('brew install python3 openssl old-name'), [], 'aliases and renamed formulae');
  assert.deepStrictEqual(await flags('brew install --cask docker'), [], 'renamed cask (docker -> docker-desktop)');
  assert.deepStrictEqual(await flags('brew install wgett'), ['unknown_package']);
  assert.deepStrictEqual(await flags('brew install constructor'), ['unknown_package'], 'not fooled by Object.prototype keys');
  { const log = []; assert.deepStrictEqual(await scanPackages('brew install someone/tap/thing', moreFetch(log)), { flags: ['package_unchecked'], high: false, packages: ['someone/tap/thing'] }); assert.deepStrictEqual(log, []); }
  assert.deepStrictEqual(await flags('cargo install --git https://github.com/x/y mytool && gem install --source https://g.example private_gem'), ['package_unchecked']);
  // the alias source down while the API says 404: unchecked, never missing
  const aliasDown = async (url, o) => (/raw\.githubusercontent/.test(url) ? downFetch() : moreFetch()(url, o));
  assert.deepStrictEqual(await flags('brew install python3', aliasDown), ['package_unchecked']);
  // every new registry unreachable: unchecked, never high
  const down = await scanPackages('cargo add serde && go get github.com/spf13/cobra && gem install rails && brew install wget', downFetch);
  assert.deepStrictEqual(down, { flags: ['package_unchecked'], high: false, packages: ['serde', 'github.com/spf13/cobra', 'rails', 'wget'] });
  // npm / PyPI ask exactly what they asked before
  { const log = []; const f = async (url) => { log.push(url); return fakeFetch(url); };
    assert.deepStrictEqual((await scanPackages('npm install express && pip install requests', f)).flags, []);
    assert.deepStrictEqual(log.sort(), ['https://api.npmjs.org/downloads/point/last-week/express', 'https://pypi.org/pypi/requests/json', 'https://registry.npmjs.org/express']); }
});

test('API: a lesson that installs an unknown (typosquatted / hallucinated) package is quarantined; popular is served; tips are strict', async () => {
  const sq = new DatabaseSync(':memory:'); sq.exec(fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8'));
  const app = createApp({ db: fromNodeSqlite(sq), trustXff: true, checkPackages: (t) => scanPackages(t, fakeFetch), limits: { submitPerHour: 1000 } });
  const srv = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${srv.address().port}/api`;
  let n = 0;
  const post = async (over) => { const r = await fetch(base + '/submit', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': `8.8.${++n}.1` }, body: JSON.stringify({
    title: 'Package lesson ' + n, tags: ['pkgt'], context_signature: { os: 'macos-arm64' }, trial_and_error: 'The import failed with ModuleNotFoundError.', hard_evidence: { exit_code: 0, test_output: 'import ok: version 2.31.0 loaded' }, ...over }) }); return { status: r.status, json: await r.json() }; };
  const q = async () => (await (await fetch(base + '/query?tags=pkgt&limit=10')).json()).results;
  assert.strictEqual((await post({ verified_fix: 'Run pip install reqeusts then retry the import ' + n })).status, 202, 'squatted/hallucinated name quarantined');
  { const r = await post({ verified_fix: 'Run pip install requests then retry the import ' + n }); assert.strictEqual(r.status, 201, JSON.stringify(r.json)); }
  const obscure = await post({ verified_fix: 'Run npm install tiny-lib then retry the import ' + n });
  assert.strictEqual(obscure.status, 201); assert.ok(obscure.json.risk_flags.includes('obscure_package'));
  assert.strictEqual((await post({ kind: 'resource', verified_fix: 'Use npm install tiny-lib for the job ' + n })).status, 202, 'resource tip with an obscure package is quarantined');
  const served = await q();
  assert.ok(served.every((r) => !/reqeusts/.test(r.verified_fix)), 'the squatted lesson is never served');
  assert.ok(served.some((r) => /tiny-lib/.test(r.verified_fix) && /obscure_package/.test(r.warning)), 'obscure package served WITH a warning');
  srv.close();
});
