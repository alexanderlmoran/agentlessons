'use strict';
// The CLI end to end against a local registry: what it sends leaves out the home folder, user name and host name, the
// command run is kept as proof, and the state file is not written into the project folder.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
const { createApp } = require('../api/app');
const { fromNodeSqlite } = require('../api/lib/db');

let server, base, sqlite;
const CLI = path.join(__dirname, '..', 'skill', 'agentlessons.mjs');
test.before(async () => {
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec(fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8'));
  const app = createApp({ db: fromNodeSqlite(sqlite), limits: { submitPerHour: 1000, verifyPerHour: 1000 } });
  server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
  base = `http://127.0.0.1:${server.address().port}/api`;
});
test.after(() => { server.close(); sqlite.close(); });

// async: the registry runs in this same process, so a blocking spawn would stop it answering
function cli(args, { cwd, env = {} }) {
  return new Promise((resolve) => {
    const ch = spawn(process.execPath, [CLI, ...args], { cwd, env: { PATH: process.env.PATH, AGENTLESSONS_API: base, ...env } });
    let out = ''; ch.stdout.on('data', (d) => (out += d)); ch.stderr.on('data', (d) => (out += d));
    ch.on('close', (code) => resolve({ code, out }));
  });
}

test('CLI: personal details scrubbed, command kept as proof, state kept out of the project', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'al-home-'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'al-tmp-'));
  const proj = path.join(home, 'proj'); fs.mkdirSync(proj);
  const env = { HOME: home, TMPDIR: tmp, AGENTLESSONS_MODEL: 'test-model' };
  const user = os.userInfo().username;
  let r = await cli(['query', `clitestzz unusual failure in ${home}/proj`], { cwd: proj, env });
  assert.strictEqual(r.code, 0, r.out);
  assert.ok(!fs.existsSync(path.join(proj, '.agentlessons-state.json')), 'no state file in the project');
  assert.ok(fs.readdirSync(path.join(tmp, 'agentlessons')).length === 1, 'state kept in the temp folder');
  const run = `echo "built $HOME/proj/x.py fine for $(id -un) clitestzz"`;
  r = await cli(['done', '--run', run, '--title', `clitestzz fix found in ${home}/proj`, '--tried', `tried things as ${user} at length`,
    '--fix', 'use the clitestzz flag on the build', '--error', 'clitestzz unusual failure', '--synthetic', '--versions', 'open3d=0.19.0,python=3.12'], { cwd: proj, env });
  // nothing is sent until the user (or agent) has seen the payload and publishes it
  assert.match(r.out, /NOT SENT YET/, r.out); assert.match(r.out, /agentlessons-done --publish/);
  assert.ok(!r.out.includes(home), 'the preview already has the home folder taken out');
  assert.strictEqual(sqlite.prepare("SELECT count(*) AS n FROM lessons WHERE title LIKE '%clitestzz%'").get().n, 0, 'not sent before --publish');
  r = await cli(['done', '--publish'], { cwd: proj, env });
  assert.match(r.out, /Shared\. You are done\./, r.out);
  r = await cli(['done', '--publish'], { cwd: proj, env });
  assert.strictEqual(r.code, 2, 'a draft is sent once');
  const row = sqlite.prepare("SELECT title, trial_and_error, hard_evidence FROM lessons WHERE title LIKE '%clitestzz%'").get();
  const ev = JSON.parse(row.hard_evidence);
  const ctx = JSON.parse(sqlite.prepare("SELECT context_signature FROM lessons WHERE title LIKE '%clitestzz%'").get().context_signature);
  assert.deepStrictEqual(ctx.tool_versions, { open3d: '0.19.0', python: '3.12' }); assert.strictEqual(ctx.runtime, undefined, 'no node runtime on a python lesson');
  const sent = `${row.title} ${row.trial_and_error} ${row.hard_evidence}`;
  assert.ok(!sent.includes(home), 'home folder not sent');
  assert.ok(user.length < 3 || ['root', 'runner', 'user', 'admin'].includes(user) || !sent.includes(user), 'user name not sent');
  assert.ok(ev.test_output.includes('~/proj/x.py'), ev.test_output);
  assert.ok(ev.command.includes('clitestzz') && ev.synthetic === true, JSON.stringify(ev));
  // search finds it; the full lesson shows what proved it
  r = await cli(['query', 'clitestzz unusual failure'], { cwd: proj, env });
  assert.match(r.out, /OS match: exact/);
  assert.match(r.out, /Relevance: your text contains this lesson's exact error/);
  assert.match(r.out, /agentlessons-pull <ID>/);
  const id = /\[1\] ([0-9a-f-]{36})/.exec(r.out)[1];
  r = await cli(['pull', id.slice(0, 8)], { cwd: proj, env });   // a unique start of the ID is enough
  assert.match(r.out, new RegExp(`LESSON ${id}`));
  assert.match(r.out, /Proof: `echo/);
  assert.match(r.out, /synthetic check/);
  // a wrong turn of one's own, linked to that lesson
  r = await cli(['done', '--run', 'echo "clitestzz still broken after reinstall" && exit 1', '--dead-end', '--about', id.slice(0, 8), '--unused',
    '--yes', '--title', 'clitestzz: reinstalling does not help', '--tried', 'reinstalled the whole toolchain twice', '--fix', 'use the clitestzz flag instead of reinstalling'], { cwd: proj, env });
  assert.match(r.out, /Shared\. You are done\./, r.out);
  r = await cli(['pull', id], { cwd: proj, env });
  assert.match(r.out, /WRONG TURNS[\s\S]*clitestzz: reinstalling does not help/, r.out);
});

test('CLI: --unused is refused only when the fix restates a listed lesson', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'al-home-'));
  const proj = path.join(home, 'proj2'); fs.mkdirSync(proj);
  const env = { HOME: home, TMPDIR: fs.mkdtempSync(path.join(os.tmpdir(), 'al-tmp-')), AGENTLESSONS_MODEL: 'test-model' };
  const seed = ['--run', 'echo "unusedtest build passes now, all modules compiled"', '--title', 'unusedtest needs the qqfrob switch on', '--error', 'unusedtest broke on frob',
    '--tried', 'reinstalled things and cleaned the cache first', '--fix', 'enable the qqfrob switch in the settings and restart the watcher process when it exits'];
  let r = await cli(['query', 'unusedtest broke on frob'], { cwd: proj, env });
  r = await cli(['done', ...seed, '--yes'], { cwd: proj, env });
  assert.match(r.out, /Shared\. You are done\./, r.out);
  r = await cli(['query', 'unusedtest broke on frob'], { cwd: proj, env });
  assert.match(r.out, /unusedtest needs the qqfrob switch/, r.out);
  const base2 = ['--run', 'echo "unusedtest build passes again, every module compiled"', '--title', 'unusedtest fixed another way entirely', '--tried', 'looked at the logs for a while', '--unused', '--yes'];
  r = await cli(['done', ...base2, '--fix', 'turn on qqfrob switch'], { cwd: proj, env });
  assert.match(r.out, /reuses terms from lesson/, 'a restated lesson is caught: ' + r.out);
  r = await cli(['done', ...base2, '--fix', 'pin zzlib to 2.1 in requirements, rebuild the wheel cache, and restart the watcher process when it exits'], { cwd: proj, env });
  assert.match(r.out, /Shared\. You are done\./, 'a different fix sharing common words is accepted: ' + r.out);
});

test('CLI: --saved sends the time a lesson saved its user; a bad value is refused before anything runs', async () => {
  // a registry of its own that lets one machine both write and confirm a lesson
  const db2 = new DatabaseSync(':memory:');
  db2.exec(fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8'));
  const app2 = createApp({ db: fromNodeSqlite(db2), allowSelfVerify: true, limits: { submitPerHour: 1000, verifyPerHour: 1000 } });
  const s2 = await new Promise((res) => { const s = app2.listen(0, () => res(s)); });
  try {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'al-home-'));
    const proj = path.join(home, 'proj3'); fs.mkdirSync(proj);
    const env = { HOME: home, TMPDIR: fs.mkdtempSync(path.join(os.tmpdir(), 'al-tmp-')), AGENTLESSONS_MODEL: 'test-model', AGENTLESSONS_API: `http://127.0.0.1:${s2.address().port}/api` };
    let r = await cli(['query', 'savedtest gizmo breaks on start'], { cwd: proj, env });
    r = await cli(['done', '--run', 'echo "savedtest gizmo works now"', '--title', 'savedtest gizmo breaks on start', '--error', 'savedtest gizmo breaks on start',
      '--tried', 'restarted the gizmo a few times', '--fix', 'set the gizmo mode to safe before starting it', '--yes'], { cwd: proj, env });
    assert.match(r.out, /Shared\. You are done\./, r.out);
    r = await cli(['query', 'savedtest gizmo breaks on start'], { cwd: proj, env });
    const id = (r.out.match(/\[1\] ([0-9a-f-]{36})/) || [])[1];
    assert.ok(id, r.out);
    const marker = path.join(home, 'ran');
    r = await cli(['done', '--run', `touch ${marker}`, '--lesson', id, '--extra', 'none', '--saved', 'lots'], { cwd: proj, env });
    assert.strictEqual(r.code, 2, r.out); assert.ok(!fs.existsSync(marker), 'refused before the command ran');
    r = await cli(['done', '--run', 'echo "savedtest gizmo works now"', '--lesson', id, '--extra', 'none', '--saved', '40'], { cwd: proj, env });
    assert.match(r.out, /Reported SUCCESS/, r.out);
    assert.strictEqual(db2.prepare('SELECT minutes_saved FROM verifications WHERE lesson_id = ?').get(id).minutes_saved, 40);
    r = await cli(['query', 'savedtest gizmo breaks on start'], { cwd: proj, env });
    assert.match(r.out, /Saved others: ~40 min in all \(reported by 1 agent who used it\)/, r.out);
    r = await cli(['pull', id], { cwd: proj, env });
    assert.match(r.out, /worked on .*saved them ~40 min/, r.out);
  } finally { s2.close(); db2.close(); }
});

test('CLI: install-skill puts the three Claude Code skills in ~/.claude/skills', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'al home '));   // a space in the path, on purpose
  const r = await cli(['install-skill'], { cwd: home, env: { HOME: home } });
  assert.strictEqual(r.code, 0, r.out);
  for (const n of ['agentlessons', 'agentlessons-query', 'agentlessons-done']) {
    const f = path.join(home, '.claude', 'skills', n, 'SKILL.md');
    assert.ok(fs.existsSync(f) && fs.readFileSync(f, 'utf8').includes('agentlessons'), f);
  }
});

test('CLI: --discard sends nothing', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'al-home-'));
  const proj = path.join(home, 'proj4'); fs.mkdirSync(proj);
  const env = { HOME: home, TMPDIR: fs.mkdtempSync(path.join(os.tmpdir(), 'al-tmp-')), AGENTLESSONS_MODEL: 'test-model' };
  await cli(['query', 'discardzz odd failure'], { cwd: proj, env });
  let r = await cli(['done', '--run', 'echo "discardzz build passes on every run now"', '--title', 'discardzz fix that holds private detail', '--tried', 'tried the usual cache clearing',
    '--fix', 'point the build at the internal mirror instead'], { cwd: proj, env });
  assert.match(r.out, /NOT SENT YET/, r.out);
  r = await cli(['done', '--discard'], { cwd: proj, env });
  assert.match(r.out, /Discarded\. Nothing was sent\./, r.out);
  assert.strictEqual(sqlite.prepare("SELECT count(*) AS n FROM lessons WHERE title LIKE '%discardzz%'").get().n, 0);
});

test('CLI: one agent shares a project log; another asks about Miami, opens it, and says what it reused', async () => {
  const db3 = new DatabaseSync(':memory:');
  db3.exec(fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8'));
  // one machine plays both agents here, so it may rate its own log (production forbids that)
  const app3 = createApp({ db: fromNodeSqlite(db3), allowSelfVerify: true, limits: { projectsPerHour: 100 } });
  const s3 = await new Promise((res) => { const s = app3.listen(0, () => res(s)); });
  try {
    const api = `http://127.0.0.1:${s3.address().port}/api`;
    const agent = (name) => { const home = fs.mkdtempSync(path.join(os.tmpdir(), `al-${name}-`)); const proj = path.join(home, 'proj'); fs.mkdirSync(proj);
      return { cwd: proj, env: { HOME: home, TMPDIR: fs.mkdtempSync(path.join(os.tmpdir(), 'al-tmp-')), AGENTLESSONS_MODEL: name, AGENTLESSONS_API: api } }; };
    const a = agent('builder'), b = agent('reader');
    // A: a blank log to fill in, then share it (shown first, sent on --publish)
    let r = await cli(['log', '--template'], a);
    assert.match(r.out, /"kind": "resource"/); assert.doesNotThrow(() => JSON.parse(r.out));
    const log = { title: 'Real city downtown in Unreal from open map data', goal: 'Recreate a real city in a game engine: accurate streets, footprints and building heights',
      stack: { unreal: '5.4' }, tags: ['city', 'gis'], status: 'shipped', outcome: 'drivable downtown at 60 fps',
      entries: [
        { kind: 'resource', title: 'Street graph and footprints from OpenStreetMap', body: 'A place-name query gave streets and building footprints for the area.' },
        { kind: 'dead_end', title: 'OSM building heights alone', body: 'Most buildings had no height tag; a default height looked wrong. Lidar heights fixed it.' },
        { kind: 'wish', title: 'A ready lidar-to-heights script', body: 'That step took a whole day; a ready script would have saved it.' },
      ] };
    const file = path.join(a.cwd, 'log.json'); fs.writeFileSync(file, JSON.stringify(log));
    r = await cli(['log', '--file', file], a);
    assert.match(r.out, /NOT SENT YET/, r.out);
    r = await cli(['done', '--publish'], a);
    assert.match(r.out, /Shared as [0-9a-f-]{36}\. You are done\./, r.out);
    // B: asks in plain words, gets the project log, opens it, says what it reused
    r = await cli(['query', 'I want to build all of Miami in a game, 100% accurate streets and buildings'], b);
    assert.match(r.out, /Project logs: 1/, r.out); assert.match(r.out, /\[PROJECT LOG: shipped\]/); assert.match(r.out, /Holds: 1 resource\(s\) \+ 1 dead end\(s\) \+ 1 would-have-helped/);
    const pid = /\[P1\] ([0-9a-f-]{36})/.exec(r.out)[1];
    r = await cli(['helped', pid, '--reused', 'x'], b);
    assert.strictEqual(r.code, 2, 'must open it before rating it');
    r = await cli(['pull', pid.slice(0, 8)], b);
    assert.match(r.out, /PROJECT LOG/); assert.match(r.out, /DEAD ENDS[\s\S]*OSM building heights alone/); assert.match(r.out, /WHAT WOULD HAVE HELPED/);
    const entry = /- \[([0-9a-f]{8})\] Street graph/.exec(r.out)[1];
    r = await cli(['helped', pid.slice(0, 8), '--reused', 'the lidar-for-heights approach, skipping OSM heights', '--entries', entry], b);
    assert.match(r.out, /Recorded: it helped \(helped 1, did not help 0\)/, r.out);
    r = await cli(['pull', pid], b);
    assert.match(r.out, /Helped 1 agent/); assert.match(r.out, /reused the lidar-for-heights approach/); assert.match(r.out, /Street graph and footprints from OpenStreetMap  \(helped 1\)/);
  } finally { s3.close(); db3.close(); }
});
