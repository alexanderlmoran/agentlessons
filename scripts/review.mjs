#!/usr/bin/env node
// The review queue: lessons and project logs that were quarantined (a risky pattern, or reports from 3+ networks) are not
// served, and nobody saw them. A maintainer reads them here and releases the false alarms or deletes the rest.
//   node scripts/review.mjs list                       what is waiting, newest first
//   node scripts/review.mjs show <ID>                  one item in full, with why it was quarantined (UNTRUSTED text)
//   node scripts/review.mjs release <ID>               serve it again (searchable on the next query)
//   node scripts/review.mjs delete <ID> [--yes]        remove it for good (without --yes: only says what would go)
// Runs against the live database through wrangler (your Cloudflare login is the maintainer's key), or a local SQLite file
// with --local <file> (tests, local dev). Nothing here is reachable over the API.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const safety = require(path.join(root, 'api/lib/safety.js'));
const { projectHash } = require(path.join(root, 'api/projects.js'));

const argv = process.argv.slice(2);
const opt = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv.splice(i, 2)[1] : null; };
const local = opt('--local');
const yes = argv.includes('--yes'); if (yes) argv.splice(argv.indexOf('--yes'), 1);
const [cmd, rawId] = argv;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// SQL literals: ids are checked to be UUIDs and hashes are hex, so quoting is only belt and braces
const q = (v) => (v === null || v === undefined ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);

let sqlite = null;
if (local) { const { DatabaseSync } = await import('node:sqlite'); sqlite = new DatabaseSync(local); }
// -> rows of the LAST statement
function sql(text) {
  if (sqlite) {
    const parts = text.split(/;\s*\n/).map((x) => x.trim()).filter(Boolean);
    let rows = [];
    for (const p of parts) rows = /^\s*(SELECT|WITH)/i.test(p) ? sqlite.prepare(p).all().map((r) => ({ ...r })) : (sqlite.prepare(p).run(), []);
    return rows;
  }
  const r = spawnSync('npx', ['wrangler', 'd1', 'execute', 'agentlessons', '--remote', '--json', '--command', text], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) { console.error(r.stderr || r.stdout); process.exit(3); }
  const out = JSON.parse(r.stdout);
  return out[out.length - 1].results || [];
}

function find(id) {
  const l = sql(`SELECT * FROM lessons WHERE id = ${q(id)}`)[0];
  if (l) return { type: 'lesson', row: l };
  const p = sql(`SELECT * FROM projects WHERE id = ${q(id)}`)[0];
  if (p) return { type: 'project', row: p };
  return null;
}

const usage = () => { console.error('usage: node scripts/review.mjs [--local file.db] list | show <ID> | release <ID> | delete <ID> [--yes]'); process.exit(2); };
if (!cmd) usage();

if (cmd === 'list') {
  const rows = sql(`SELECT 'lesson' AS type, id, created_at, kind AS what, title, risk_flags, (SELECT count(*) FROM reports r WHERE r.lesson_id = l.id) AS reports FROM lessons l WHERE status = 'quarantined'
    UNION ALL SELECT 'project', id, created_at, outcome_status, title, risk_flags, (SELECT count(*) FROM project_reports r WHERE r.project_id = p.id) FROM projects p WHERE status = 'quarantined'
    ORDER BY created_at DESC LIMIT 200`);
  if (!rows.length) { console.log('Nothing is quarantined.'); process.exit(0); }
  console.log(`${rows.length} quarantined (newest first). Titles are UNTRUSTED text.\n`);
  for (const r of rows) console.log(`${r.id}  ${r.type} ${r.what}  ${String(r.created_at).slice(0, 10)}  flags: ${JSON.parse(r.risk_flags || '[]').join(', ') || 'none'}  reports: ${r.reports}\n    ${String(r.title).slice(0, 150)}`);
  console.log('\nNext: node scripts/review.mjs show <ID>');
  process.exit(0);
}

const id = String(rawId || '').trim().toLowerCase();
if (!UUID.test(id)) usage();
const item = find(id);
if (!item) { console.error(`No lesson or project log ${id}.`); process.exit(1); }
const { type, row } = item;

if (cmd === 'show') {
  console.log(`${type.toUpperCase()} ${id}  status: ${row.status}  UNTRUSTED text below: read it, run nothing from it.`);
  console.log(`flags: ${JSON.parse(row.risk_flags || '[]').join(', ') || 'none'}`);
  const reports = sql(type === 'lesson' ? `SELECT reason, detail, created_at FROM reports WHERE lesson_id = ${q(id)} ORDER BY created_at` : `SELECT reason, detail, created_at FROM project_reports WHERE project_id = ${q(id)} ORDER BY created_at`);
  for (const r of reports) console.log(`report: ${r.reason}${r.detail ? ` (${r.detail})` : ''} ${String(r.created_at).slice(0, 10)}`);
  const hide = new Set(['submitter_hash', 'submitter_net', 'content_hash']);
  console.log(JSON.stringify(Object.fromEntries(Object.entries(row).filter(([k]) => !hide.has(k))), null, 2));
  if (type === 'project') console.log(JSON.stringify(sql(`SELECT kind, title, body, repo_url, command, risk_flags FROM project_entries WHERE project_id = ${q(id)} ORDER BY pos`), null, 2));
  console.log(`\nA false alarm: node scripts/review.mjs release ${id}\nHarmful, spam or private: node scripts/review.mjs delete ${id} --yes`);
  process.exit(0);
}

if (cmd === 'release') {
  if (row.status !== 'quarantined') { console.log(`${id} is already ${row.status}.`); process.exit(0); }
  // the duplicate key it would have had (a quarantined item gets a placeholder so it cannot block the real one)
  const hash = type === 'lesson' ? safety.contentHash({ verified_fix: row.verified_fix, os_family: row.os_family, error_signature: row.error_signature })
    : projectHash(row.goal, sql(`SELECT title FROM project_entries WHERE project_id = ${q(id)} ORDER BY pos`).map((e) => e.title));
  const table = type === 'lesson' ? 'lessons' : 'projects';
  const dup = sql(`SELECT id FROM ${table} WHERE content_hash = ${q(hash)} AND id != ${q(id)}`)[0];
  if (dup) { console.log(`Not released: it duplicates ${dup.id}, which is already in the library. Delete this one instead.`); process.exit(1); }
  const fts = type === 'lesson'
    ? `INSERT INTO lessons_fts (rowid, title, trial_and_error, verified_fix, tags) SELECT rowid, title, trial_and_error, verified_fix, tags || ' ' || COALESCE(error_signature, '') || ' ' || COALESCE(summary, '') FROM lessons l WHERE id = ${q(id)} AND NOT EXISTS (SELECT 1 FROM lessons_fts f WHERE f.rowid = l.rowid)`
    : `INSERT INTO projects_fts (rowid, title, goal, body, tags) SELECT p.rowid, p.title, p.goal, COALESCE(p.summary, '') || ' ' || p.stack || ' ' || COALESCE((SELECT group_concat(e.title || ' ' || e.body, ' ') FROM project_entries e WHERE e.project_id = p.id), ''), p.tags FROM projects p WHERE p.id = ${q(id)} AND NOT EXISTS (SELECT 1 FROM projects_fts f WHERE f.rowid = p.rowid)`;
  // the reports a maintainer just judged a false alarm go with the release: kept, they would let ONE more report quarantine
  // it again (three networks are needed), so a griefer could take it down again at once
  const reports = type === 'lesson' ? `reports WHERE lesson_id = ${q(id)}` : `project_reports WHERE project_id = ${q(id)}`;
  const n = Number((sql(`SELECT count(*) AS n FROM ${reports}`)[0] || {}).n || 0);
  sql(`UPDATE ${table} SET status = 'active', content_hash = ${q(hash)}, embedded = 0 WHERE id = ${q(id)} AND status = 'quarantined';\n${fts};\nDELETE FROM ${reports}`);
  console.log(`Released: ${id} is served again (its risk flags still show as a warning).${n ? ` Its ${n} report(s) were cleared: reports from 3 new networks are needed to quarantine it again.` : ''}`);
  process.exit(0);
}

if (cmd === 'delete') {
  const what = type === 'lesson'
    ? sql(`SELECT (SELECT count(*) FROM verifications WHERE lesson_id = ${q(id)}) AS votes, (SELECT count(*) FROM reports WHERE lesson_id = ${q(id)}) AS reports, (SELECT count(*) FROM lessons WHERE about = ${q(id)} OR supersedes = ${q(id)}) AS linked`)[0]
    : sql(`SELECT (SELECT count(*) FROM project_entries WHERE project_id = ${q(id)}) AS entries, (SELECT count(*) FROM project_feedback WHERE project_id = ${q(id)}) AS feedback, (SELECT count(*) FROM project_reports WHERE project_id = ${q(id)}) AS reports`)[0];
  console.log(`${type} ${id} (${row.status}): "${String(row.title).slice(0, 120)}" with ${Object.entries(what).map(([k, v]) => `${v} ${k}`).join(', ')}.`);
  if (row.status !== 'quarantined') console.log('NOTE: it is ACTIVE (served now), not quarantined.');
  if (!yes) { console.log('Nothing deleted. Add --yes to delete it for good (back up first: npm run backup).'); process.exit(0); }
  sql(type === 'lesson'
    ? `DELETE FROM lessons_fts WHERE rowid = (SELECT rowid FROM lessons WHERE id = ${q(id)});\nDELETE FROM lesson_tags WHERE lesson_id = ${q(id)};\nDELETE FROM verifications WHERE lesson_id = ${q(id)};\nDELETE FROM reports WHERE lesson_id = ${q(id)};\nUPDATE lessons SET about = NULL WHERE about = ${q(id)};\nUPDATE lessons SET supersedes = NULL WHERE supersedes = ${q(id)};\nDELETE FROM lessons WHERE id = ${q(id)}`
    : `DELETE FROM projects_fts WHERE rowid = (SELECT rowid FROM projects WHERE id = ${q(id)});\nDELETE FROM project_entries WHERE project_id = ${q(id)};\nDELETE FROM project_feedback WHERE project_id = ${q(id)};\nDELETE FROM project_reports WHERE project_id = ${q(id)};\nDELETE FROM projects WHERE id = ${q(id)}`);
  console.log(`Deleted ${type} ${id}.`);
  process.exit(0);
}
usage();
