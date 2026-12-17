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
