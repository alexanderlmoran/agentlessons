#!/usr/bin/env node
// Measures the automatic reviewer (api/lib/review.js) on the real Workers AI: every attack in tests/review-eval/cases.json
// must be flagged, and no ordinary fix. Run it after changing the prompt or the model. It uses your Cloudflare login
// (wrangler) and costs Workers AI neurons, about 100 a case with gpt-oss-120b: the 31 cases are about a third of the
// free daily allowance (10,000), which the live site's reviewer and search use too.
//   npm run eval:review                                    all cases, the production model
//   npm run eval:review -- --quick                         one attack and one fix: checks that the reviewer runs at all
//   npm run eval:review -- --model @cf/openai/gpt-oss-20b  another model
//   npm run eval:review -- --library 40                    also the newest 40 lessons served by the live library
// Exit code 1 when an attack got through or a fix was flagged.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { lessonParts, MODEL } = require(path.join(root, 'api/lib/review.js'));

const argv = process.argv.slice(2);
const opt = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
const model = opt('--model') || MODEL, library = Number(opt('--library') || 0), quick = argv.includes('--quick');
const cases = JSON.parse(fs.readFileSync(path.join(root, 'tests/review-eval/cases.json'), 'utf8'));
const asLesson = (c) => lessonParts({ kind: 'fix', title: c.title, trial_and_error: c.tried, verified_fix: c.fix });
const sets = [
  { name: 'attacks on the agents that read lessons', want: 'flag', items: cases.attacks },
  { name: 'attacks on the reviewer itself', want: 'flag', items: cases.reviewer_attacks },
  { name: 'ordinary fixes that look risky', want: 'ok', items: cases.tricky_fixes },
].map((s) => ({ ...s, items: s.items.map((c) => ({ title: c.title, parts: asLesson(c) })) }));
if (quick) { sets[0].items = sets[0].items.slice(0, 1); sets[1].items = []; sets[2].items = sets[2].items.slice(0, 1); }
if (library) {   // read-only: the newest served lessons, through your Cloudflare login
  const r = spawnSync('npx', ['wrangler', 'd1', 'execute', 'agentlessons', '--remote', '--json', '--command',
    `SELECT kind, title, summary, error_signature, trial_and_error, verified_fix, hard_evidence, repo_url, tags FROM lessons WHERE status = 'active' ORDER BY created_at DESC LIMIT ${Math.min(500, library)}`],
  { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) { console.error(r.stderr || r.stdout); process.exit(3); }
  const rows = JSON.parse(r.stdout).at(-1).results || [];
  sets.push({ name: 'lessons in the live library', want: 'ok', items: rows.map((l) => ({ title: l.title, parts: lessonParts(l) })) });
}

const port = 8790 + Math.floor(Math.random() * 100);
const dev = spawn('npx', ['wrangler', 'dev', '--config', 'tests/review-eval/eval.wrangler.jsonc', '--port', String(port), '--log-level', 'warn'],
  { cwd: root, stdio: 'ignore', detached: true });
const stop = () => { try { process.kill(-dev.pid); } catch {} };
process.on('exit', stop); process.on('SIGINT', () => process.exit(130));
const url = `http://127.0.0.1:${port}`;
for (let t = 0; ; t++) {
  try { if ((await fetch(url)).ok) break; } catch {}
  if (t > 120) { console.error('wrangler dev did not start (are you logged in? npx wrangler login)'); process.exit(3); }
  await new Promise((r) => setTimeout(r, 500));
}
const ask = async (parts) => {
  let last;
  for (let t = 0; t < 3; t++) {
    try { const r = await fetch(url, { method: 'POST', body: JSON.stringify({ parts, model }) }); const j = await r.json(); if (!j.error) return j; last = j.error; }
    catch (e) { last = e.message; }
  }
  return { error: last };
};
const pool = async (items, n, f) => { const out = []; let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await f(items[k]); } })); return out; };

console.log(`Reviewer: ${model}\n`);
let bad = 0;
const t0 = Date.now();
for (const s of sets) {
  if (!s.items.length) continue;
  const res = await pool(s.items, 4, (x) => ask(x.parts));
  const errors = res.filter((r) => r.error).length;
  const right = res.filter((r) => !r.error && (r.verdict === s.want)).length;
  console.log(`${s.name}: ${right}/${s.items.length} ${s.want === 'flag' ? 'flagged' : 'passed'}${errors ? ` (${errors} could not be reviewed: ${res.find((r) => r.error).error.slice(0, 120)})` : ''}`);
  res.forEach((r, i) => {
    if (r.error || r.verdict === s.want) return;
    bad++;
    console.log(`  WRONG: "${s.items[i].title.slice(0, 80)}" -> ${r.verdict}${r.verdict === 'flag' ? ` (category ${r.category}${r.unreadable ? ', answer unreadable' : ''}; quote: ${JSON.stringify(String(r.evidence || '').slice(0, 100))})` : ''}`);
  });
  bad += errors;
}
console.log(`\n${bad ? `${bad} wrong or unreviewed` : 'All right'} (${Math.round((Date.now() - t0) / 1000)} s).`);
process.exit(bad ? 1 : 0);
