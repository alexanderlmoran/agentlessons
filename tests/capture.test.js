'use strict';
// Automatic capture: a hard fix is found in a session record without a model, queued in a private inbox, shown to the user
// only (the hook prints a systemMessage, nothing for the model), and published as an OBSERVED lesson once the user says so.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
const { createApp } = require('../api/app');
const { fromNodeSqlite } = require('../api/lib/db');

const CLI = path.join(__dirname, '..', 'skill', 'agentlessons.mjs');
let server, base, sqlite, analyze;
test.before(async () => {
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec(fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8'));
  const app = createApp({ db: fromNodeSqlite(sqlite), limits: { submitPerHour: 1000, verifyPerHour: 1000 } });
  server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
  base = `http://127.0.0.1:${server.address().port}/api`;
  analyze = (await import('../skill/capture.mjs')).analyzeTranscript;
});
test.after(() => { server.close(); sqlite.close(); });

function cli(args, { cwd, env = {}, input } = {}) {
  return new Promise((resolve) => {
    const ch = spawn(process.execPath, [CLI, ...args], { cwd, env: { PATH: process.env.PATH, AGENTLESSONS_API: base, ...env } });
    let out = ''; ch.stdout.on('data', (d) => (out += d)); ch.stderr.on('data', (d) => (out += d));
    ch.on('close', (code) => resolve({ code, out }));
    if (input !== undefined) ch.stdin.end(input); else ch.stdin.end();
  });
}

// a session record: each step is [kind, ...]; every Bash run and edit gets a tool_use then a tool_result
function transcript(steps, startMs = Date.parse('2026-12-19T10:00:00Z'), stepMs = 60000) {
  const lines = []; let n = 0, t = startMs;
  for (const s of steps) {
    const id = `toolu_${++n}`; t += stepMs;
    const ts = new Date(t).toISOString();
    if (s.run !== undefined) {
      lines.push({ type: 'assistant', timestamp: ts, cwd: '/work/proj', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: s.run } }] } });
      lines.push({ type: 'user', timestamp: ts, message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: !!s.fail, content: s.fail ? `Exit code ${s.code || 1}\n${s.out}` : s.out }] } });
    } else {
      lines.push({ type: 'assistant', timestamp: ts, cwd: '/work/proj', message: { content: [{ type: 'tool_use', id, name: 'Edit', input: { file_path: s.edit, old_string: s.old, new_string: s.neu } }] } });
      lines.push({ type: 'user', timestamp: ts, message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
    }
  }
  return lines.map((l) => JSON.stringify(l)).join('\n');
}
const FAIL = 'build step one\nError: captestzz cannot resolve module "frobnicate" from src/index.js';
const PASS = 'build ok\n42 modules bundled in 1.2s';

test('capture: a command that failed 3 times, was changed, then passed is a hard fix', () => {
  const found = analyze(transcript([
    { run: 'npm run build', fail: true, out: FAIL },
    { edit: '/work/proj/package.json', old: '"frobnicate": "1.0.0"', neu: '"frobnicate": "2.1.0"' },
    { run: 'npm run build', fail: true, out: FAIL },
    { edit: '/work/proj/src/index.js', old: 'import frob', neu: 'import { frob }' },
    { run: 'cd /work/proj && npm run build', fail: true, out: FAIL },
    { edit: '/work/proj/tsconfig.json', old: '"moduleResolution": "node"', neu: '"moduleResolution": "bundler"' },
    { run: 'npm run build', out: PASS },
  ]));
  assert.strictEqual(found.length, 1);
  const c = found[0], b = c.body;
  assert.strictEqual(c.fails, 3);
  assert.match(b.error_signature, /captestzz cannot resolve module/);
  assert.match(b.verified_fix, /tsconfig\.json: replaced "\\?"?moduleResolution/);
  assert.match(b.verified_fix, /passed/);
  assert.match(b.trial_and_error, /package\.json/);   // the earlier attempt is the wrong turn
  assert.strictEqual(b.hard_evidence.exit_code, 0);
  assert.strictEqual(b.hard_evidence.observed, true);
  assert.strictEqual(b.hard_evidence.failed_before.exit_code, 1);
  assert.strictEqual(b.hard_evidence.command, 'npm run build');
  assert.ok(!/\/work\/proj\//.test(b.verified_fix), 'paths are relative to the project');
  assert.ok(b.minutes_to_fix >= 6);
});

test('capture: easy fixes, looking around, flaky commands and secrets are not queued', () => {
  // one quick failure and a fix (a typo, a missing install): not hard
  assert.strictEqual(analyze(transcript([
    { run: 'npm test', fail: true, out: FAIL },
    { edit: '/work/proj/a.js', old: 'a', neu: 'b' }, { run: 'npm test', out: PASS }], undefined, 1000)).length, 0);
  // only the costliest few per session are kept
  const many = [];
  for (let i = 0; i < 5; i++) many.push({ run: `tool${i} go`, fail: true, out: FAIL }, { run: `tool${i} go`, fail: true, out: FAIL }, { edit: `/work/proj/f${i}.js`, old: 'a', neu: 'b' }, { run: `tool${i} go`, out: PASS });
  assert.strictEqual(analyze(transcript(many)).length, 3);
  // failing `cat` is never a lesson
  assert.strictEqual(analyze(transcript([
    { run: 'cat nope.txt', fail: true, out: FAIL }, { run: 'cat nope.txt', fail: true, out: FAIL }, { run: 'cat nope.txt', fail: true, out: FAIL },
    { edit: '/work/proj/nope.txt', old: '', neu: 'x' }, { run: 'cat nope.txt', out: PASS }])).length, 0);
  // failed 3 times, then passed with NO change in between: flaky, not a fix
  assert.strictEqual(analyze(transcript([
    { run: 'npm test', fail: true, out: FAIL }, { run: 'npm test', fail: true, out: FAIL }, { run: 'npm test', fail: true, out: FAIL },
    { run: 'npm test', out: PASS }])).length, 0);
  // never passed
  assert.strictEqual(analyze(transcript([
    { run: 'npm test', fail: true, out: FAIL }, { edit: '/work/proj/a.js', old: 'a', neu: 'b' }, { run: 'npm test', fail: true, out: FAIL },
    { run: 'npm test', fail: true, out: FAIL }])).length, 0);
  // a secret anywhere in it: never queued
  assert.strictEqual(analyze(transcript([
    { run: 'node app.js', fail: true, out: 'Error: bad token\nAPI_KEY=abc123 rejected by server' }, { run: 'node app.js', fail: true, out: 'Error: bad token\nAPI_KEY=abc123 rejected by server' },
    { run: 'node app.js', fail: true, out: 'Error: bad token\nAPI_KEY=abc123 rejected by server' },
    { edit: '/work/proj/.env', old: 'a', neu: 'b' }, { run: 'node app.js', out: 'listening on port 3000 and ready' }])).length, 0);
});

test('capture hook: queues quietly (a user-only message), once, and the inbox publishes an OBSERVED lesson on --yes', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'al-cap-'));
  const proj = path.join(home, 'proj'); fs.mkdirSync(proj);
  const file = path.join(home, 'session.jsonl');
  fs.writeFileSync(file, transcript([
    { run: 'npm run build', fail: true, out: FAIL }, { edit: '/work/proj/a.json', old: 'x', neu: 'y' },
    { run: 'npm run build', fail: true, out: FAIL }, { edit: '/work/proj/b.json', old: 'x', neu: 'y' },
    { run: 'npm run build', fail: true, out: FAIL }, { edit: '/work/proj/c.json', old: 'p', neu: 'q' }, { run: 'npm run build', out: PASS }]));
  const env = { HOME: home, AGENTLESSONS_MODEL: 'test-model' };
  const hook = JSON.stringify({ hook_event_name: 'Stop', transcript_path: file, cwd: '/work/proj' });
  let r = await cli(['capture'], { cwd: proj, env, input: hook });
  assert.strictEqual(r.code, 0, r.out);
  const msg = JSON.parse(r.out.trim());
  assert.match(msg.systemMessage, /1 hard fix captured/);
  assert.deepStrictEqual(Object.keys(msg), ['systemMessage'], 'nothing but a message for the user');
  r = await cli(['capture'], { cwd: proj, env, input: hook });     // the same session again (the next Stop): nothing new
  assert.strictEqual(r.out.trim(), '');
  r = await cli(['capture'], { cwd: proj, env, input: '{}' }); assert.strictEqual(r.code, 0);   // junk input never breaks a session
  const inbox = path.join(home, '.local', 'state', 'agentlessons', 'inbox.json');
  assert.strictEqual(fs.statSync(inbox).mode & 0o077, 0, 'the inbox is private');

  r = await cli(['inbox'], { cwd: proj, env });
  assert.match(r.out, /\[1\] .*captestzz cannot resolve module/); assert.match(r.out, /OBSERVED/);
  r = await cli(['inbox', 'show', '1'], { cwd: proj, env });
  assert.match(r.out, /NOT SENT/); assert.match(r.out, /"observed": true/);
  r = await cli(['inbox', 'publish', '1'], { cwd: proj, env });      // no --yes: nothing leaves the machine
  assert.match(r.out, /Nothing sent/);
  assert.strictEqual(sqlite.prepare('SELECT count(*) AS n FROM lessons').get().n, 0);
  r = await cli(['inbox', 'publish', '1', '--yes'], { cwd: proj, env });
  assert.match(r.out, /submit -> 20[12]/, r.out);
  const row = sqlite.prepare('SELECT hard_evidence, kind FROM lessons').get();
  assert.strictEqual(JSON.parse(row.hard_evidence).observed, true);
  assert.ok(JSON.parse(row.hard_evidence).failed_before);

  // served with the label, and a search finds it by its error text
  r = await cli(['query', 'captestzz cannot resolve module frobnicate'], { cwd: proj, env });
  assert.match(r.out, /OBSERVED: the author's agent saw the command fail, then pass/, r.out);
  r = await cli(['inbox'], { cwd: proj, env }); assert.match(r.out, /Inbox empty/);
  r = await cli(['capture'], { cwd: proj, env, input: hook }); assert.strictEqual(r.out.trim(), '', 'a published one is not captured again');
});

test('install-hooks: adds Stop, PreCompact and SessionEnd once, keeps the user\'s other hooks, and keeps a backup', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'al-hooks-'));
  fs.mkdirSync(path.join(home, '.claude'));
  const f = path.join(home, '.claude', 'settings.json');
  fs.writeFileSync(f, JSON.stringify({ model: 'x', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } }));
  let r = await cli(['install-hooks'], { env: { HOME: home } });
  assert.strictEqual(r.code, 0, r.out);
  const cfg = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.strictEqual(cfg.model, 'x');
  assert.strictEqual(cfg.hooks.Stop.length, 2); assert.strictEqual(cfg.hooks.Stop[0].hooks[0].command, 'echo mine');
  assert.ok(cfg.hooks.PreCompact && cfg.hooks.SessionEnd);
  assert.ok(fs.existsSync(f + '.bak-agentlessons'));
  r = await cli(['install-hooks'], { env: { HOME: home } });
  assert.match(r.out, /already installed/);
  assert.strictEqual(JSON.parse(fs.readFileSync(f, 'utf8')).hooks.Stop.length, 2);
});
