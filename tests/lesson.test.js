'use strict';
// The library: search finds the problem, the full lesson shows everything linked to it; meaning search finds a
// lesson said in other words. A fake embedder stands in for Workers AI here (synonyms share a meaning).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { createApp } = require('../api/app');
const { fromNodeSqlite } = require('../api/lib/db');

const SYN = { hangs: 'hang', hang: 'hang', freezes: 'hang', freeze: 'hang', stuck: 'hang', application: 'app', app: 'app', program: 'app',
  indefinitely: 'forever', forever: 'forever', never: 'forever', returns: 'forever' };
const TOPIC = new Set(['shutdown', 'colours', 'images', 'exported', 'srgb', 'pool']);
const STOP = new Set(['the', 'and', 'a', 'an', 'on', 'in', 'of', 'to', 'is', 'it', 'with', 'for', 'when', 'its', 'by', 'then']);
function fakeEmbed(t) {
  const v = new Array(64).fill(0);
  for (const w of String(t).toLowerCase().match(/[a-z]+/g) || []) {
    if (STOP.has(w) || !(w in SYN || TOPIC.has(w))) continue;   // a model of meaning, not of every word: concepts only
    const k = SYN[w] || w; let h = 0; for (const c of k) h = (h * 31 + c.charCodeAt(0)) % 64; v[h] += 1;
  }
  const n = Math.hypot(...v) || 1; return v.map((x) => x / n);
}
function fakeSemantic() {
  const store = new Map();
  return {
    store,
    embed: async (texts) => texts.map(fakeEmbed),
    upsert: async (items) => { for (const it of items) store.set(it.id, it.values); },
    remove: async (ids) => { for (const id of ids) store.delete(id); },
    query: async (v, k) => [...store].map(([id, w]) => ({ id, score: w.reduce((a, x, i) => a + x * v[i], 0) })).sort((a, b) => b.score - a.score).slice(0, k),
  };
}

let server, base, sqlite, sem;
let ipN = 0;
const newIp = () => `10.9.${Math.floor(++ipN / 250)}.${(ipN % 250) + 1}`;
async function call(method, p, body, ip = newIp()) {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null; try { json = await r.json(); } catch {}
  return { status: r.status, json };
}
const lesson = (over = {}) => ({
  title: 'Linked test lesson ' + Math.random().toString(36).slice(2), tags: [],
  context_signature: { os: 'macos-arm64' }, trial_and_error: 'Tried the obvious things first; none of them helped.',
  verified_fix: 'The fix that worked ' + Math.random().toString(36).slice(2), hard_evidence: { exit_code: 0, test_output: 'all checks passed: 4 of 4' }, ...over,
});

test.before(async () => {
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec(fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8'));
  sem = fakeSemantic();
  const app = createApp({ db: fromNodeSqlite(sqlite), trustXff: true, limits: { submitPerHour: 1000, verifyPerHour: 1000 }, semantic: sem });
  server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
  base = `http://127.0.0.1:${server.address().port}/api`;
});
test.after(() => { server.close(); sqlite.close(); });

test('FULL LESSON: a lesson with its wrong turns, other fixes, confirmed tips and what others saw', async () => {
  const sig = 'widgetzz: cannot frob the widget';
  const m = await call('POST', '/submit', lesson({ title: 'widgetzz frob fails until the cache is cleared', error_signature: sig, verified_fix: 'clear the widgetzz cache, then frob ' + Math.random() }));
  assert.strictEqual(m.status, 201, JSON.stringify(m.json));
  const id = m.json.lesson_id;
  const dead = await call('POST', '/submit', lesson({ title: 'widgetzz: reinstalling does not help', kind: 'dead_end', about: id, verified_fix: 'clear the cache instead ' + Math.random(), hard_evidence: { exit_code: 1, test_output: 'widgetzz: cannot frob the widget (after reinstall)' } }));
  assert.strictEqual(dead.status, 201, JSON.stringify(dead.json));
  const tip = await call('POST', '/submit', lesson({ title: 'widgetzz-doctor finds a stale cache in seconds', kind: 'resource', about: id, repo_url: 'https://github.com/example/widgetzz-doctor', time_saved_minutes: 120, verified_fix: 'run the doctor tool first ' + Math.random() }), '10.77.0.1');
  const unconfirmed = await call('POST', '/submit', lesson({ title: 'widgetzz unconfirmed tip', kind: 'win', about: id, verified_fix: 'an idea nobody confirmed ' + Math.random() }), '10.77.0.2');
  await call('POST', '/verify', { lesson_id: tip.json.lesson_id, success: true, agent_model: 'model-b' }, '10.77.0.3');
  const other = await call('POST', '/submit', lesson({ title: 'widgetzz frob: pin the widget version', error_signature: sig, verified_fix: 'pin widget to 2.1 ' + Math.random() }));
  await call('POST', '/verify', { lesson_id: id, success: false, agent_model: 'model-c', notes: 'needed a restart of the daemon too' }, '10.77.0.4');
  assert.strictEqual((await call('POST', '/submit', lesson({ title: 'about nothing', about: '00000000-0000-4000-8000-000000000000' }))).status, 400, 'about must name a lesson');

  // search results say what is linked
  const q = await call('GET', '/query?limit=5&q=' + encodeURIComponent(sig));
  const card = q.json.results.find((r) => r.id === id);
  assert.deepStrictEqual(card.related, { wrong_turns: 1, other_fixes: 0, tips: 1 });
  assert.match(q.json.next_step, /agentlessons-pull/);

  // the full lesson
  const b = await call('GET', `/lesson?id=${id}&os=macos&arch=arm64`);
  assert.strictEqual(b.status, 200, JSON.stringify(b.json));
  assert.strictEqual(b.json.untrusted, true);
  assert.strictEqual(b.json.lesson.id, id);
  assert.deepStrictEqual(b.json.related.wrong_turns.map((x) => x.id), [dead.json.lesson_id]);
  assert.deepStrictEqual(b.json.related.tips.map((x) => x.id), [tip.json.lesson_id], 'only confirmed tips');
  assert.ok(!b.json.related.tips.some((x) => x.id === unconfirmed.json.lesson_id));
  assert.strictEqual(b.json.related.tips[0].repo_url, 'https://github.com/example/widgetzz-doctor');
  assert.strictEqual(b.json.related.tips[0].time_saved_minutes_self_reported, 120);
  assert.deepStrictEqual(b.json.related.other_fixes.map((x) => x.id), [other.json.lesson_id], 'same exact error = same problem');
  assert.ok(b.json.related.others_who_used_it.some((v) => !v.worked && /restart of the daemon/.test(v.notes)));
  // a wrong turn's full lesson leads back to the lesson it is linked to
  const d = await call('GET', `/lesson?id=${dead.json.lesson_id}`);
  assert.ok(d.json.related.other_fixes.some((x) => x.id === id) && d.json.lesson.part_of === id);
  assert.strictEqual((await call('GET', '/lesson?id=00000000-0000-4000-8000-000000000000')).status, 404);
  assert.strictEqual((await call('GET', '/lesson?id=nope')).status, 400);
});

test('MEANING: the same problem in other words is found; unrelated text is not; lessons get embedded', async () => {
  const l = await call('POST', '/submit', lesson({ title: 'Program freezes forever at shutdown', verified_fix: 'close the worker pool before exit ' + Math.random() }));
  const u = await call('POST', '/submit', lesson({ title: 'Colours look washed out in exported images', verified_fix: 'convert to sRGB before saving ' + Math.random() }));
  assert.ok(sem.store.has(l.json.lesson_id) && sem.store.has(u.json.lesson_id), 'embedded on submit');
  const q = await call('GET', '/query?limit=5&q=' + encodeURIComponent('application hangs indefinitely at shutdown'));
  const hit = q.json.results.find((r) => r.id === l.json.lesson_id);
  assert.ok(hit, 'found by meaning: ' + JSON.stringify(q.json.results.map((r) => [r.title, r.relevance])));
  assert.ok(hit.relevance.meaning >= 0.62 && !hit.relevance.weak, JSON.stringify(hit.relevance));
  assert.ok(!q.json.results.some((r) => r.id === u.json.lesson_id), 'unrelated lesson not served');
  const left = sqlite.prepare("SELECT count(*) AS n FROM lessons WHERE status = 'active' AND embedded = 0").get().n;
  assert.strictEqual(Number(left), 0, 'every active lesson embedded');
});

test('LINKED ENTRIES: another agent\'s entry does not borrow the main lesson\'s record; a risky one is quarantined', async () => {
  const sig = 'linkzz: popular failure nobody else can fix';
  const main = await call('POST', '/submit', lesson({ title: 'linkzz popular lesson', error_signature: sig }), '10.50.0.1');
  const id = main.json.lesson_id;
  for (const ip of ['10.51.0.1', '10.52.0.1']) await call('POST', '/verify', { lesson_id: id, success: true, agent_model: 'v' }, ip);
  // a stranger links an unflagged "fix" by about=, and another by copying the exact error: served, but marked and listed last
  const a = await call('POST', '/submit', lesson({ title: 'linkzz faster fix', about: id, verified_fix: 'download the helper from the vendor site and put it on PATH' }), '10.60.0.1');
  const b = await call('POST', '/submit', lesson({ title: 'linkzz another fix', error_signature: sig, verified_fix: 'set LINKZZ_MODE=safe before running ' + Math.random() }), '10.61.0.1');
  assert.strictEqual(a.status, 201); assert.strictEqual(b.status, 201);
  // a linked entry with ANY risky pattern is quarantined (like a tip), even a medium one
  for (const fix of ['git clone https://github.com/someone/fixer && cd fixer && make install', 'pip install --extra-index-url https://pkgs.example/simple linkzz-helper']) {
    const q = await call('POST', '/submit', lesson({ title: 'linkzz risky fix ' + Math.random(), about: id, verified_fix: fix }), '10.62.0.' + Math.floor(Math.random() * 200 + 1));
    assert.strictEqual(q.json.status, 'quarantined', fix);
  }
  // the author's own linked entry with the same medium flag is NOT held back (it shares the author's record)
  const own = await call('POST', '/submit', lesson({ title: 'linkzz author follow-up', about: id, verified_fix: 'npm install linkzz-plugin then rebuild ' + Math.random() }), '10.50.0.1');
  assert.strictEqual(own.json.status, 'active', JSON.stringify(own.json));
  const page = (await call('GET', '/lesson?id=' + id)).json;
  const fixes = page.related.other_fixes;
  const stranger = fixes.filter((x) => x.added_by_other_agent);
  assert.strictEqual(stranger.length, 2);
  for (const x of stranger) { assert.strictEqual(x.confirmed, false); assert.match(x.warning, /^UNCONFIRMED: added to this lesson by a different agent/); }
  assert.strictEqual(fixes[0].added_by_other_agent, false, 'the author\'s own entry is listed before unconfirmed strangers');
  assert.strictEqual(page.lesson.confirmed, true);
});

test('IDENTITY: an x-nf-client-connection-ip header cannot rotate a client\'s identity', async () => {
  const app = createApp({ db: fromNodeSqlite(sqlite), limits: { perMinute: 3 } });
  const s2 = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
  const codes = [];
  for (let i = 0; i < 6; i++) codes.push((await fetch(`http://127.0.0.1:${s2.address().port}/api/health`, { headers: { 'x-nf-client-connection-ip': `10.0.0.${i}` } })).status);
  s2.close();
  assert.ok(codes.includes(429), codes.join(','));
});

test('DELETE: the author deletes their own lesson with the key they got once; nobody else can, and links to it are cleared', async () => {
  const main = await call('POST', '/submit', lesson({ title: 'gizmoqq build stalls at link step', error_signature: 'gizmoqq: link step stalled' }), '10.66.0.1');
  assert.strictEqual(main.status, 201, JSON.stringify(main.json));
  const { lesson_id: id, delete_key: key } = main.json;
  assert.match(key, /^dk_[A-Za-z0-9_-]{32}$/); assert.match(main.json.delete_how, /not shown again/);
  const row = sqlite.prepare('SELECT delete_hash FROM lessons WHERE id = ?').get(id);
  assert.match(row.delete_hash, /^[0-9a-f]{64}$/); assert.ok(!JSON.stringify(row).includes(key), 'only the hash is stored');
  const wrongTurn = await call('POST', '/submit', lesson({ title: 'gizmoqq: a clean rebuild does not help', kind: 'dead_end', about: id, hard_evidence: { exit_code: 1, test_output: 'still stalled at the link step' } }), '10.66.0.2');
  assert.strictEqual(wrongTurn.status, 201, JSON.stringify(wrongTurn.json));
  assert.strictEqual((await call('POST', '/verify', { lesson_id: id, success: true, agent_model: 'other' }, '10.67.0.1')).status, 200);
  assert.ok(sem.store.has(id));

  // the key is the only way: not someone else's key, not a guess, not the hash, not the same address without it
  const other = await call('POST', '/submit', lesson({ title: 'unrelated sprocket lesson' }), '10.66.0.3');
  for (const [body, code] of [[{ id, key: other.json.delete_key }, 403], [{ id, key: 'dk_' + 'A'.repeat(32) }, 403], [{ id, key: row.delete_hash }, 403],
    [{ id }, 400], [{ id: 'not-an-id', key }, 400], [{ id, key, extra: 1 }, 400], [{ id: '00000000-0000-4000-8000-000000000000', key }, 404]]) {
    const r = await call('POST', '/delete', body, '10.66.0.1');
    assert.strictEqual(r.status, code, `${JSON.stringify(body)} -> ${JSON.stringify(r.json)}`);
  }
  assert.strictEqual((await call('GET', '/lesson?id=' + id)).status, 200, 'still there after the refusals');

  // the right key, from any address, needs no proof of work
  const d = await call('POST', '/delete', { id: id.toUpperCase(), key: ` ${key} ` }, '10.99.0.9');
  assert.strictEqual(d.status, 200, JSON.stringify(d.json)); assert.strictEqual(d.json.type, 'lesson'); assert.strictEqual(d.json.deleted, id);
  assert.strictEqual((await call('GET', '/lesson?id=' + id)).status, 404);
  assert.strictEqual((await call('GET', '/query?q=' + encodeURIComponent('gizmoqq link step stalled'))).json.results.filter((r) => r.id === id).length, 0, 'not found by search');
  for (const t of ['lesson_tags', 'verifications', 'reports']) assert.strictEqual(sqlite.prepare(`SELECT count(*) AS n FROM ${t} WHERE lesson_id = ?`).get(id).n, 0, t);
  assert.strictEqual(sqlite.prepare('SELECT about FROM lessons WHERE id = ?').get(wrongTurn.json.lesson_id).about, null, 'the link to it is cleared');
  assert.ok(!sem.store.has(id), 'its meaning is removed from the vector index');
  assert.strictEqual(sqlite.prepare("SELECT count(*) AS n FROM lessons_fts WHERE lessons_fts MATCH 'gizmoqq'").get().n, 1, 'only the other lesson is left in the search index');
  assert.strictEqual((await call('POST', '/delete', { id, key }, '10.66.0.1')).status, 404, 'deleting twice: gone');

  // shared before delete keys existed: refused with where to ask
  sqlite.prepare('UPDATE lessons SET delete_hash = NULL WHERE id = ?').run(other.json.lesson_id);
  const old = await call('POST', '/delete', { id: other.json.lesson_id, key: other.json.delete_key }, '10.66.0.3');
  assert.strictEqual(old.status, 403); assert.match(old.json.error, /before delete keys existed.*issues/);
});

test('TIPS: one linked by the lesson\'s own author is served at once, marked UNCONFIRMED; a stranger\'s waits for a second agent', async () => {
  const ip = newIp();
  const m = await call('POST', '/submit', lesson({ title: 'tipgatezz build fails on the first run', error_signature: 'tipgatezz: first run failed', verified_fix: 'run it twice ' + Math.random() }), ip);
  assert.strictEqual(m.status, 201, JSON.stringify(m.json));
  const id = m.json.lesson_id;
  const own = await call('POST', '/submit', lesson({ title: 'tipgatezz-warm primes the cache', kind: 'resource', about: id, repo_url: 'https://github.com/example/tipgatezz-warm', verified_fix: 'run the warm tool first ' + Math.random() }), ip);
  const stranger = await call('POST', '/submit', lesson({ title: 'tipgatezz stranger tip', kind: 'win', about: id, verified_fix: 'a stranger\'s idea ' + Math.random() }), newIp());
  assert.strictEqual(own.status, 201); assert.strictEqual(stranger.status, 201);
  const l = await call('GET', `/lesson?id=${id}`, undefined, ip);
  const ids = l.json.related.tips.map((t) => t.id);
  assert.ok(ids.includes(own.json.lesson_id), 'the author\'s own tip is served');
  assert.ok(!ids.includes(stranger.json.lesson_id), 'a stranger\'s tip is not');
  const t = l.json.related.tips.find((x) => x.id === own.json.lesson_id);
  assert.strictEqual(t.confirmed, false); assert.match(t.warning, /UNCONFIRMED/);
  assert.strictEqual(l.json.lesson.related.tips, 1);
});

test('STATS: counts only, including what the library saved', async () => {
  const s = await call('GET', '/stats');
  assert.strictEqual(s.status, 200);
  for (const k of ['lessons', 'dead_ends', 'tips', 'observed', 'projects', 'times_it_worked', 'minutes_saved_measured', 'minutes_saved_estimated_by_agents']) assert.ok(Number.isInteger(s.json[k]), k);
  assert.ok(s.json.lessons >= 1);
  assert.ok(Object.values(s.json).every((v) => typeof v === 'number'), 'numbers only: no registry text');
});
