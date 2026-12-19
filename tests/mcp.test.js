'use strict';
// The MCP server as an AI client sees it: initialize, list tools, search, open one lesson, share a lesson.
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
test.before(async () => {
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec(fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8'));
  const app = createApp({ db: fromNodeSqlite(sqlite), limits: { submitPerHour: 1000, verifyPerHour: 1000 } });
  server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
  base = `http://127.0.0.1:${server.address().port}/api`;
});
test.after(() => { server.close(); sqlite.close(); });

function mcp(cwd) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'al-mcp-home-'));
  const ch = spawn(process.execPath, [path.join(__dirname, '..', 'skill', 'mcp.mjs')], { cwd, env: { PATH: process.env.PATH, HOME: home, TMPDIR: fs.mkdtempSync(path.join(os.tmpdir(), 'al-mcp-tmp-')), AGENTLESSONS_API: base, AGENTLESSONS_MODEL: 'test-model' } });
  const waiting = new Map(); let buf = ''; let n = 0;
  ch.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); const w = waiting.get(m.id); if (w) { waiting.delete(m.id); w(m); } } });
  const rpc = (method, params) => new Promise((resolve) => { const id = ++n; waiting.set(id, resolve); ch.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  const tool = async (name, args) => { const r = await rpc('tools/call', { name, arguments: args }); return { text: r.result.content[0].text, isError: r.result.isError }; };
  return { rpc, tool, close: () => ch.kill() };
}

test('MCP: initialize, tools, search -> results, pull -> full lesson, share -> lesson linked', async () => {
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'al-mcp-proj-'));
  const m = mcp(proj);
  try {
    const init = await m.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    assert.strictEqual(init.result.serverInfo.name, 'agentlessons');
    assert.strictEqual(init.result.serverInfo.version, require('../package.json').version, 'skill/mcp.mjs VERSION must match package.json');
    assert.match(init.result.instructions, /UNTRUSTED/);
    const tools = (await m.rpc('tools/list', {})).result.tools;
    assert.deepStrictEqual(tools.map((t) => t.name), ['search_lessons', 'pull_lesson', 'report_outcome', 'share_lesson', 'rate_project', 'share_project', 'brief', 'record_failure', 'publish_draft', 'delete_my_work']);
    // the client is told which tools only read and which run a shell command on this machine (ask before each of those)
    const ann = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    for (const n of ['search_lessons', 'pull_lesson', 'brief']) assert.strictEqual(ann[n].readOnlyHint, true, n);
    for (const n of ['report_outcome', 'share_lesson', 'record_failure']) assert.ok(ann[n].readOnlyHint === false && ann[n].destructiveHint === true, n);
    assert.match(init.result.instructions, /approved one at a time/);
    assert.strictEqual((await m.rpc('nope/method', {})).error.code, -32601);

    let r = await m.tool('search_lessons', { query: 'mcpzz widget refuses to frob' });
    assert.match(r.text, /NOTHING FOUND/); assert.match(r.text, /share_lesson \(run, title/); assert.ok(!/agentlessons-/.test(r.text), r.text);
    r = await m.tool('share_lesson', { run: 'echo "mcpzz frob ok: 3 widgets frobbed"', title: 'mcpzz widget refuses to frob until the cache is cleared', error: 'mcpzz: refuses to frob',
      tried: 'restarted the daemon and reinstalled the widget', fix: 'clear the mcpzz cache folder, then frob again', versions: 'mcpzz=1.2', cwd: proj });
    assert.match(r.text, /NOT SENT YET/, r.text); assert.match(r.text, /call publish_draft/, r.text); assert.ok(!/agentlessons-done --publish/.test(r.text));
    r = await m.tool('publish_draft', { cwd: proj });
    assert.match(r.text, /Shared as [0-9a-f-]{36}\. You are done\./, r.text);
    r = await m.tool('search_lessons', { query: 'mcpzz: refuses to frob' });
    assert.match(r.text, /Results: 1 lesson/); assert.match(r.text, /pull_lesson with its ID/); assert.ok(!/agentlessons-pull/.test(r.text));
    const id = /\[1\] ([0-9a-f-]{36})/.exec(r.text)[1];
    r = await m.tool('pull_lesson', { id: id.slice(0, 8) });
    assert.match(r.text, new RegExp(`LESSON ${id}`)); assert.match(r.text, /clear the mcpzz cache folder/); assert.match(r.text, /report_outcome with lesson_id/);
    r = await m.tool('share_lesson', { run: 'echo "mcpzz still refuses after reinstall" && exit 3', kind: 'dead_end', about: id, unused: true, title: 'mcpzz: reinstalling the widget does not help',
      tried: 'reinstalled the widget package twice', fix: 'clear the cache folder instead of reinstalling' });
    assert.match(r.text, /NOT SENT YET/, r.text);
    r = await m.tool('publish_draft', {});
    assert.match(r.text, /Shared as [0-9a-f-]{36}\. You are done\./, r.text);
    r = await m.tool('pull_lesson', { id });
    assert.match(r.text, /WRONG TURNS[\s\S]*reinstalling the widget does not help/);
    // record_failure runs the failing command once and keeps its failure for before-and-after proof
    r = await m.tool('record_failure', { run: 'echo "mcpzz: refuses to frob" && exit 4', error: 'mcpzz: refuses to frob', cwd: proj });
    assert.match(r.text, /recorded the failing run \(exit 4\)/, r.text); assert.match(r.text, /report_outcome or share_lesson and the SAME run command/, r.text);
    r = await m.tool('brief', { goal: 'a knitting pattern generator for socks' });
    assert.match(r.text, /BRIEFING/); assert.match(r.text, /No project log matches/); assert.ok(!/agentlessons-log/.test(r.text), r.text);
    // the author deletes what they shared: listed, then shown, then deleted for good (only with confirm)
    assert.ok(ann.delete_my_work.destructiveHint === true && ann.delete_my_work.readOnlyHint === false);
    r = await m.tool('delete_my_work', {});
    assert.match(r.text, /What you shared from this machine \(2\)/, r.text); assert.ok(!/agentlessons-delete/.test(r.text), r.text);
    const deadId = /([0-9a-f-]{36})  lesson\s+\S+  mcpzz: reinstalling/.exec(r.text)[1];
    r = await m.tool('delete_my_work', { id: deadId.slice(0, 8) });
    assert.match(r.text, /would delete the lesson "mcpzz: reinstalling the widget does not help" for good/, r.text); assert.match(r.text, /confirm: true/);
    assert.strictEqual((await m.tool('pull_lesson', { id: deadId })).isError, false, 'nothing is deleted without confirm');
    r = await m.tool('delete_my_work', { id: deadId, confirm: true });
    assert.match(r.text, /Deleted lesson/, r.text);
    assert.strictEqual((await m.tool('pull_lesson', { id: deadId })).isError, true, 'gone');
    assert.ok(!/reinstalling the widget does not help/.test((await m.tool('pull_lesson', { id })).text), 'and gone from the lesson it was linked to');
    r = await m.tool('delete_my_work', { id: deadId, confirm: true });
    assert.strictEqual(r.isError, true); assert.match(r.text, /No delete key here/);
  } finally { m.close(); }
});

test('MCP: `agentlessons mcp` (what MCP registries run through npx) starts the same server', async () => {
  const ch = spawn(process.execPath, [path.join(__dirname, '..', 'skill', 'agentlessons.mjs'), 'mcp'], { env: { PATH: process.env.PATH, HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'al-mcp-home-')), AGENTLESSONS_API: base } });
  try {
    const line = await new Promise((resolve) => { let b = ''; ch.stdout.on('data', (d) => { b += d; const i = b.indexOf('\n'); if (i >= 0) resolve(b.slice(0, i)); });
      ch.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) + '\n'); });
    const tools = JSON.parse(line).result.tools.map((t) => t.name);
    assert.ok(tools.includes('search_lessons') && tools.includes('delete_my_work'), tools.join(','));
    const pkg = require('../package.json'), server = require('../server.json');
    assert.strictEqual(server.version, pkg.version); assert.strictEqual(server.packages[0].version, pkg.version);
    assert.strictEqual(server.name, pkg.mcpName); assert.ok(server.description.length <= 100);
  } finally { ch.kill(); }
});
