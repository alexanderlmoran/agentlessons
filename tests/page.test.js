'use strict';
// Public pages: a lesson page is plain, escaped HTML titled with the error text; only what the API serves is shown; a sitemap lists it.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { fromNodeSqlite } = require('../api/lib/db');
const { servePublic, lessonPage } = require('../api/lib/page');

const ID = '11111111-2222-4333-8444-555555555555', QID = '11111111-2222-4333-8444-666666666666', TID = '11111111-2222-4333-8444-777777777777';
let sqlite, db;
test.before(() => {
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec(fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8'));
  const ins = sqlite.prepare(`INSERT INTO lessons (id, title, tags, context_signature, os_family, arch, trial_and_error, verified_fix, hard_evidence, status, risk_flags, content_hash, submitter_hash, created_at, kind, error_signature)
    VALUES (?1, ?2, '[]', '{}', 'macos', 'arm64', ?3, ?4, ?5, ?6, '[]', ?7, 'h', '2026-12-19T10:00:00Z', ?8, ?9)`);
  ins.run(ID, 'Context too small <script>alert(1)</script>', 'tried a smaller prompt', 'Raise -c to 32768', JSON.stringify({ exit_code: 0, command: 'qwen -p ping', observed: true }), 'active', 'a', 'fix', 'request (21842 tokens) exceeds the available context size (16384 tokens)');
  ins.run(QID, 'quarantined one', 'x'.repeat(20), 'y'.repeat(20), '{}', 'quarantined', 'b', 'fix', null);
  ins.run(TID, 'a tip', 'x'.repeat(20), 'y'.repeat(20), '{}', 'active', 'c', 'win', null);
  db = fromNodeSqlite(sqlite);
});
test.after(() => sqlite.close());
const get = (p, method = 'GET') => servePublic(new Request('https://agentlessons.pages.dev' + p, { method }), db);

test('a lesson page is titled with the error text, escaped, locked down, and says when it was only observed', async () => {
  const r = await get(`/l/${ID}`);
  assert.strictEqual(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/html/);
  assert.match(r.headers.get('content-security-policy'), /default-src 'none'/);
  const html = await r.text();
  assert.match(html, /<title>request \(21842 tokens\) exceeds the available context size/);
  assert.ok(!html.includes('<script>'), 'lesson text is escaped, never markup');
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /Observed: .* did not re-run it|did not re-run it/);
  assert.match(html, /canonical" href="https:\/\/agentlessons.pages.dev\/l\//);
});

test('only what the API serves is shown: not quarantined, not a tip, not a bad id', async () => {
  assert.strictEqual((await get(`/l/${QID}`)).status, 404);
  assert.strictEqual((await get(`/l/${TID}`)).status, 404);
  assert.strictEqual((await get('/l/not-an-id')).status, 404);
  assert.strictEqual(await get('/api/query'), null, 'other paths are not this module\'s');
  assert.strictEqual(await get(`/l/${ID}`, 'POST'), null);
});

test('the sitemap lists the served lessons and nothing else', async () => {
  const xml = await (await get('/sitemap.xml')).text();
  assert.ok(xml.includes(`/l/${ID}`)); assert.ok(!xml.includes(QID)); assert.ok(!xml.includes(TID));
  assert.match(xml, /<lastmod>2026-12-19<\/lastmod>/);
});

test('hidden text and control codes never reach a page', () => {
  const html = lessonPage({ id: ID, title: 'a\u202etitle\u200b here', verified_fix: 'fix\u001b[31m red\u0000', trial_and_error: 'tried it ok', hard_evidence: '{}', kind: 'fix', os_family: 'macos', arch: 'arm64' }, { origin: 'https://x' });
  assert.ok(!/[\u202e\u200b\u001b\u0000]/.test(html));
});
