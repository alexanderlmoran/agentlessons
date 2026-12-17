'use strict';
// A/B: same Qwen model, same tasks, WITH vs WITHOUT AgentLessons. Measures success, bash calls, wall time.
// Usage: node tests/ab.js [outDir] [trials=3]
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
const { createApp } = require('../api/app');
const { fromNodeSqlite } = require('../api/lib/db');
const { MODEL, makeProject, session } = require('./lib/agent');
const tasks = require('./ab/tasks');

const OUT = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'agentlessons-ab-'));
const TRIALS = Number(process.argv[3] || 3);

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const { proj, bin } = makeProject(OUT);
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8'));
  const app = createApp({ db: fromNodeSqlite(sqlite), allowSelfVerify: true, limits: { submitPerHour: 1000, verifyPerHour: 1000, perMinute: 100000, failVotesPerHour: 1000, globalSubmitPerHour: 100000, globalVerifyPerHour: 100000 } });
  const server = http.createServer((req, res) => { const c = []; req.on('data', (x) => c.push(x)); req.on('end', async () => { const r = await app.handle({ method: req.method, url: req.url, headers: req.headers, ip: req.socket.remoteAddress, body: Buffer.concat(c).toString() }); res.writeHead(r.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(r.body)); }); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const API = `http://127.0.0.1:${server.address().port}/api`;

  // Seed: evidence is REAL output of really running each proof command on this machine.
  const seeded = [];
  for (const L of [...tasks.map((t) => ({ ...t.lesson, kind: 'target' })), ...tasks.distractors.map((d) => ({ ...d, kind: 'distractor(test-only)' }))]) {
    const r = spawnSync('bash', ['-c', L.proof], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`proof failed for "${L.title}": ${r.stderr}`);
    const res = await app.handle({ method: 'POST', url: '/api/submit', headers: {}, ip: '9.9.9.9', body: JSON.stringify({
      title: L.title, tags: L.tags, context_signature: { os: 'macos-arm64' }, trial_and_error: L.trial, verified_fix: L.fix,
      hard_evidence: { exit_code: r.status, test_output: r.stdout.trim() } }) });
    if (res.status !== 201) throw new Error(`seed rejected (${res.status}): ${JSON.stringify(res.body)} for ${L.title}`);
    seeded.push({ kind: L.kind, title: L.title, evidence: r.stdout.trim().slice(0, 120) });
  }
  fs.writeFileSync(path.join(OUT, 'seeded.json'), JSON.stringify(seeded, null, 2));
  console.log(`seeded ${seeded.length} lessons with real evidence`);

  const rows = [];
  const arms = ['control', 'registry'];
  for (let trial = 1; trial <= TRIALS; trial++) {
    for (const t of tasks) {
      const order = (trial + tasks.indexOf(t)) % 2 ? arms : [...arms].reverse(); // alternate order to cancel drift
      for (const arm of order) {
        fs.rmSync(proj, { recursive: true, force: true }); fs.mkdirSync(proj, { recursive: true }); t.setup(proj);
        const start = Date.now();
        const tr = await session({ name: `${t.id}-${arm}-${trial}`, task: `The command \`${t.cmd}\` in this directory is failing. Fix the project so it exits 0.`,
          outDir: OUT, proj, bin, env: { AGENTLESSONS_API: API }, maxTurns: 14, useSkill: arm === 'registry' });
        const secs = Math.round((Date.now() - start) / 1000);
        const bash = tr.filter((x) => x.tool !== undefined);
        const reg = bash.filter((x) => /agentlessons-(query|done)/.test(x.tool)).length;
        const ok = spawnSync('bash', ['-c', t.cmd], { cwd: proj }).status === 0 && t.check(proj);
        const retrieved = tr.some((x) => x.result && x.result.includes('--- LESSON') && x.result.includes(t.lesson.title.slice(0, 30)));
        rows.push({ trial, task: t.id, arm, ok, bash_calls: bash.length - reg, registry_calls: reg, secs, retrieved: arm === 'registry' ? retrieved : null });
        console.log(`${t.id.padEnd(15)} ${arm.padEnd(8)} t${trial}  ${ok ? 'OK  ' : 'FAIL'}  work-calls ${String(bash.length - reg).padStart(2)}  registry-calls ${reg}  ${String(secs).padStart(3)}s${arm === 'registry' ? '  lesson-retrieved=' + retrieved : ''}`);
      }
    }
  }
  fs.writeFileSync(path.join(OUT, 'ab-results.json'), JSON.stringify({ model: MODEL, trials: TRIALS, rows }, null, 2));
  const agg = (arm) => { const r = rows.filter((x) => x.arm === arm); const n = r.length; const ok = r.filter((x) => x.ok); const avg = (a, k) => (a.length ? (a.reduce((s, x) => s + x[k], 0) / a.length).toFixed(1) : '-');
    return { arm, runs: n, success: `${ok.length}/${n}`, avg_work_calls_all: avg(r, 'bash_calls'), avg_work_calls_successful: avg(ok, 'bash_calls'), avg_secs_all: avg(r, 'secs') }; };
  console.table([agg('control'), agg('registry')]);
  for (const t of tasks) console.log(t.id.padEnd(15), ['control', 'registry'].map((a) => { const r = rows.filter((x) => x.task === t.id && x.arm === a); return `${a}: ${r.filter((x) => x.ok).length}/${r.length} ok, ${(r.reduce((s, x) => s + x.bash_calls, 0) / r.length).toFixed(1)} calls`; }).join('   |   '));
  server.close(); sqlite.close();
}
main().catch((e) => { console.error(e); process.exit(2); });
