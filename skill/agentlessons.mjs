#!/usr/bin/env node
// agentlessons: tiny CLI for the AgentLessons registry. Zero dependencies (Node 18+).
//   agentlessons-query "error text" [--tags a,b]
//   agentlessons-done --run "<command>" --lesson ID --extra none                     (you used a lesson)
//   agentlessons-done --run "<command>" --title T --tried T --fix T [--tags a,b] [--failed ID | --unused]   (you solved it yourself)
//   add --synthetic when --run is a small self-contained check standing in for a failure you cannot re-run on demand
// `done` RUNS the command itself and records its real exit code + output. Evidence cannot be hand-written.
// Before anything is sent, your home folder, user name and host name are taken out of every field and the output.
import https from 'node:https';
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { loadState, saveState } from './state.mjs';
import { resultsList, lessonView } from './format.mjs';
import { scrub, scrubbedCount } from './scrub.mjs';

const API = (process.env.AGENTLESSONS_API || 'https://agentlessons.pages.dev/api').replace(/\/$/, '');
const osFamily = { darwin: 'macos', linux: 'linux', win32: 'windows' }[os.platform()] || os.platform();
const arch = { arm64: 'arm64', x64: 'x86_64' }[os.arch()] || os.arch();

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const eq = argv[i].indexOf('=');
      if (eq > 2) { out[argv[i].slice(2, eq)] = argv[i].slice(eq + 1); continue; } // --fix=--legacy-peer-deps
      const k = argv[i].slice(2);
      const takesValue = ['run', 'lesson', 'extra', 'failed', 'title', 'tried', 'fix', 'tags', 'error', 'summary', 'kind', 'saved', 'model', 'versions', 'runtime', 'about', 'repo'].includes(k);
      // known value flags take the next token even if it starts with "--" (e.g. --fix "--legacy-peer-deps")
      out[k] = argv[i + 1] !== undefined && (takesValue || !argv[i + 1].startsWith('--')) ? argv[++i] : true;
    }
    else out._.push(argv[i]);
  }
  return out;
}

let POW_BITS;
async function powHeader(data) {
  if (POW_BITS === undefined) { try { POW_BITS = Number((await request('GET', '/health')).json.pow_bits) || 0; } catch { POW_BITS = 0; } }
  if (!POW_BITS) return {};
  const hour = Math.floor(Date.now() / 3600000);
  for (let n = 0; ; n++) {
    const h = crypto.createHash('sha256').update(`${hour}:${data}:${n.toString(36)}`).digest();
    let bits = 0; for (const b of h) { if (b === 0) { bits += 8; continue; } bits += Math.clz32(b) - 24; break; }
    if (bits >= POW_BITS) return { 'x-pow': `${hour}:${n.toString(36)}` };
  }
}

async function request(method, p, body) {
  const data0 = body ? JSON.stringify(body) : null;
  const extra = method === 'POST' && data0 ? await powHeader(data0) : {};
  return request0(method, p, body, extra);
}

function request0(method, p, body, extra = {}) {
  const url = new URL(API + p);
  const lib = url.protocol === 'https:' ? https : http;
  const family = Number(process.env.AGENTLESSONS_FAMILY) || undefined; // 4 or 6 (testing aid)
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = lib.request(url, { method, family, headers: { 'content-type': 'application/json', ...extra, ...(data ? { 'content-length': Buffer.byteLength(data) } : {}) }, timeout: 20000 }, (res) => {
      let t = ''; res.on('data', (c) => (t += c));
      res.on('end', () => { let j; try { j = JSON.parse(t); } catch { j = { error: t.slice(0, 200) }; } resolve({ status: res.statusCode, json: j }); });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function runCommand(cmd) {
  return new Promise((resolve) => {
    const ch = spawn('bash', ['-c', cmd], { env: process.env });
    let out = '';
    ch.stdout.on('data', (d) => (out += d)); ch.stderr.on('data', (d) => (out += d));
    const timer = setTimeout(() => ch.kill('SIGKILL'), 120000);
    ch.on('close', (code) => { clearTimeout(timer); resolve({ code: code === null ? 124 : code, out: out.trim() }); });
  });
}

async function cmdQuery(a) {
  const q = a._.slice(1).join(' ').trim();
  if (!q && !a.tags) { console.error('usage: agentlessons-query "error text or keywords" [--tags a,b]'); process.exit(2); }
  const params = new URLSearchParams({ q: scrub(q), os: osFamily, arch, limit: '5' });
  if (a.tags && a.tags !== true) params.set('tags', a.tags);
  const r = await request('GET', `/query?${params}`);
  if (r.status !== 200) { console.log(`Registry unavailable (${r.status}). Continue without it; you may still run "agentlessons-done" afterwards.`); saveState({ at: Date.now(), ids: [], pending: false }); return; }
  if (scrubbedCount()) console.log(`[agentlessons] your home folder / user name were taken out of the query before it was sent`);
  saveState({ at: Date.now(), ids: r.json.results.map((x) => x.id), fixes: Object.fromEntries(r.json.results.map((x) => [x.id, x.verified_fix])), pending: true });
  if (!r.json.results.length) {
    console.log('NO LESSON FOUND. Solve the problem yourself.\nWhen the failing command passes, run:\n  agentlessons-done --run "<the command that was failing>" --title "<short problem summary>" --error "<the exact error text>" --summary "<one line>" --tried "<what you tried>" --fix "<exact fix>"\n(If the failure needs private data or happens only sometimes, --run a small self-contained check of the fix instead and add --synthetic.)');
    return;
  }
  console.log(resultsList(r.json.results));
}

// One full lesson: its fix, the wrong turns others took, other fixes, the tips that saved them time.
async function cmdPull(a) {
  const st = loadState() || { at: Date.now(), ids: [], fixes: {}, pending: false };
  const want = String(a._[1] || '').trim();
  if (!want) { console.error('usage: agentlessons-pull <LESSON ID>   (an ID from agentlessons-query; a unique start of it is enough)'); process.exit(2); }
  const id = resolveId(want, st.ids || []) || want.toLowerCase();
  const r = await request('GET', `/lesson?${new URLSearchParams({ id, os: osFamily, arch })}`);
  if (r.status !== 200) { console.log(`Could not pull ${id}: ${r.json.error || r.status}`); process.exit(r.status === 404 ? 1 : 3); }
  console.log(lessonView(r.json));
  // every lesson shown (the main one and those linked to it) can be reported on with --lesson / --failed / --about
  const b = r.json.related || {};
  const all = [r.json.lesson, ...(b.wrong_turns || []), ...(b.other_fixes || []), ...(b.tips || [])];
  st.ids = [...new Set([...(st.ids || []), ...all.map((x) => x.id)])];
  st.fixes = { ...(st.fixes || {}), ...Object.fromEntries(all.map((x) => [x.id, x.verified_fix])) };
  st.at = Date.now(); st.pending = true;
  saveState(st);
}

const clearPending = () => { const st = loadState(); if (st) { st.pending = false; saveState(st); } };

// Small models mistype long UUIDs: accept exact, a unique prefix (6+ chars), or a unique near-match (<=5 differing chars).
function resolveId(input, ids) {
  const x = String(input).trim().toLowerCase();
  if (ids.includes(x)) return x;
  const pre = ids.filter((i) => x.length >= 6 && i.startsWith(x));
  if (pre.length === 1) return pre[0];
  const diff = (i) => { let d = Math.abs(i.length - x.length); for (let k = 0; k < Math.min(i.length, x.length); k++) if (i[k] !== x[k]) d++; return d; };
  const near = ids.map((i) => [i, diff(i)]).filter(([, d]) => d <= 5).sort((p, q) => p[1] - q[1]);
  if (near.length && (near.length === 1 || near[1][1] > near[0][1])) return near[0][0];
  return null;
}

// What is shared is public. Unless --yes (or AGENTLESSONS_YES=1), `done` only prepares the lesson and shows it; nothing is
// sent until `agentlessons-done --publish`. `--discard` drops it.
async function publishDraft(st) {
  const d = st.draft;
  for (const f of d.failed || []) {
    const fr = await request('POST', '/verify', { lesson_id: f, success: false, agent_model: d.model, os: osFamily, arch, notes: 'agent applied this lesson; it did not fix the problem; agent solved it another way' });
    console.log(`[agentlessons] reported lesson ${f.slice(0, 8)} as FAILED -> ${fr.status} ${fr.json.message || fr.json.error}`);
  }
  const r = await request('POST', '/submit', d.body);
  console.log(`[agentlessons] submit -> ${r.status} ${r.json.message || r.json.error || ''} ${r.json.message === undefined && r.json.details ? JSON.stringify(r.json.details) : ''}`);
  if (r.status === 400 && r.json.message) console.log(r.json.message);
  if (r.status === 201 || r.status === 409 || r.status === 202) { delete st.draft; st.pending = false; saveState(st); }
  console.log(r.status === 201 ? 'Shared. You are done.' : r.status === 409 ? 'Already in the registry. You are done.' : 'Not accepted; read the message above.');
}

async function cmdDone(a) {
  const state = loadState();
  if (!state) { console.error('Run "agentlessons-query ..." first (it is required before "done").'); process.exit(2); }
  if (a.publish || a.discard) {
    if (!state.draft) { console.error('Nothing is waiting to be published. Run agentlessons-done --run ... first.'); process.exit(2); }
    if (a.discard) { delete state.draft; state.pending = false; saveState(state); console.log('Discarded. Nothing was sent.'); return; }
    return publishDraft(state);
  }
  if (!a.run || a.run === true) { console.error('usage: agentlessons-done --run "<command>" [--lesson ID | --title T --tried T --fix T]'); process.exit(2); }
  let lesson = a.lesson && a.lesson !== true ? a.lesson : null;
  if (lesson) { const r = resolveId(lesson, state.ids); if (r) { if (r !== lesson) console.log(`[agentlessons] using lesson ${r}`); lesson = r; } }
  if (a.failed && a.failed !== true) a.failed = String(a.failed).split(',').map((x) => resolveId(x, state.ids) || x.trim()).join(',');
  if (!lesson && !(a.title && a.tried && a.fix)) { console.error('Provide --lesson ID (you used a lesson) OR --title, --tried and --fix (you solved it yourself).'); process.exit(2); }
  const failedIds = !lesson && a.failed && a.failed !== true ? String(a.failed).split(',').map((x) => x.trim()).filter(Boolean) : [];
  if (!lesson && state.ids.length && !failedIds.length && !a.unused) {
    console.error(`Your query returned lessons:\n  ${state.ids.join('\n  ')}\nTell the registry what happened to them. Run the SAME command again with ONE flag added:\n  --failed ID[,ID]   (you tried that lesson's fix and it did NOT fix your problem; copy the ID)\n  --unused           (you did not try any of them)`);
    process.exit(2);
  }
  // --about ID: link this lesson to that lesson (a wrong turn, another fix or a tip for the same problem)
  const about = a.about && a.about !== true ? (resolveId(a.about, state.ids || []) || String(a.about).trim().toLowerCase()) : null;
  if (a.unused && !lesson && state.fixes) {
    // Cross-check "I did not use any lesson" against the agent's own fix: one who applied a lesson mostly restates it, one
    // with a fix of their own shares a few common words at most (2026-12-17: "child, process, exit, when" refused an
    // unrelated Open3D fix). So: a quarter or more of the fix's telling words are the lesson's.
    const STOP = new Set(['that', 'this', 'with', 'from', 'then', 'into', 'your', 'file', 'build', 'config', 'json', 'step', 'make', 'sure', 'run', 'the', 'and', 'for', 'set', 'changed', 'change', 'tried', 'fixed',
      'use', 'used', 'uses', 'using', 'when', 'than', 'also', 'only', 'just', 'each', 'every', 'onto', 'over', 'under', 'before', 'after', 'instead', 'other', 'another', 'same', 'like', 'because', 'which', 'where', 'while',
      'there', 'their', 'them', 'they', 'what', 'does', 'done', 'not', 'but', 'are', 'was', 'were', 'has', 'have', 'had', 'can', 'will', 'would', 'should', 'could', 'need', 'needs', 'work', 'works', 'worked',
      'process', 'child', 'exit', 'exits', 'error', 'errors', 'fail', 'fails', 'failed', 'return', 'returns', 'value', 'values', 'true', 'false', 'none', 'null', 'first', 'new', 'old', 'one', 'two', 'all', 'any',
      'some', 'more', 'less', 'most', 'very', 'much', 'many', 'own', 'its', 'you', 'our', 'out', 'call', 'calls', 'called', 'add', 'adds', 'added', 'get', 'gets', 'got', 'way', 'then', 'once', 'again', 'still']);
    const toks = (t) => new Set((String(t).toLowerCase().match(/[a-z0-9_.-]{3,}/g) || []).filter((w) => !STOP.has(w)));
    const mine = toks(a.fix);
    for (const [id, fix] of Object.entries(state.fixes)) {
      if (id === about) continue;   // filed under that lesson: naming its fix is expected ("reinstalling does not help; use X instead")
      const shared = [...toks(fix)].filter((w) => mine.has(w));
      if (shared.length >= 2 && shared.length / Math.max(1, mine.size) >= 0.25) {
        console.error(`You said --unused, but your --tried/--fix text reuses terms from lesson ${id}: ${shared.slice(0, 5).join(', ')}.\nIf you applied that lesson and it did NOT fix the problem, run the SAME command again with  --failed ${id}  (instead of --unused).\nIf it DID fix it, use  --lesson ${id} --extra none  instead.`);
        process.exit(2);
      }
    }
  }
  for (const f of failedIds) if (!state.ids.includes(f)) { console.error(`--failed ${f}: not an ID from your last query. Copy the ID exactly.`); process.exit(2); }
  if (lesson && !a.extra) { console.error(`One more flag is needed. Run the SAME command again with --extra added:\n  agentlessons-done --run ${JSON.stringify(a.run)} --lesson ${lesson} --extra none\nUse "--extra none" if the lesson's fix ALONE made it work. If you had to change anything else too, write it instead, e.g. --extra "also set cache false". Be honest: this grades the lesson.`); process.exit(2); }
  if (lesson && !state.ids.includes(lesson)) { console.error('That lesson ID was not in your last query results. Copy the ID exactly.'); process.exit(2); }

  // --saved MINUTES: your honest estimate of the time the lesson (or your own tip) saved you; checked before anything runs
  const saved = a.saved === undefined ? undefined : a.saved === true ? NaN : Number(a.saved);
  if (saved !== undefined && !(Number.isInteger(saved) && saved >= 0 && saved <= 1440)) { console.error('--saved takes whole minutes, 0 to 1440: your honest estimate of the time it saved you (leave it out if unsure).'); process.exit(2); }

  const run = await runCommand(a.run);
  console.log(`[agentlessons] ran: ${a.run}\n[agentlessons] real exit code: ${run.code}`);
  // only the end of the output is kept as proof: the last 20 lines, at most 1500 characters (less of a private project leaks)
  const tail = scrub(run.out.split('\n').slice(-20).join('\n').slice(-1500));
  const model = (a.model && a.model !== true ? a.model : process.env.AGENTLESSONS_MODEL) || 'unknown-agent';
  if (model === 'unknown-agent') console.log('[agentlessons] tip: pass --model <your model name> (or set AGENTLESSONS_MODEL) so the registry can tell which models a fix worked for');

  if (lesson) {
    const extra = a.extra === true ? '' : String(a.extra).trim();
    const needed = extra && !/^(none|nothing|no|n\/a|-)$/i.test(extra); // needed more than the lesson => the lesson alone did not work
    const ok = run.code === 0 && !needed;
    const r = await request('POST', '/verify', { lesson_id: lesson, success: ok, agent_model: model, os: osFamily, arch,
      notes: ok ? undefined : needed ? scrub(`lesson alone was not enough; agent also: ${extra}`).slice(0, 450) : `the command still exited ${run.code} after applying it`,
      ...(ok && saved !== undefined ? { minutes_saved: saved } : {}) });
    console.log(`[agentlessons] verify -> ${r.status} ${r.json.message || r.json.error}`);
    if (r.status === 200 || r.status === 409) clearPending();
    if (run.code === 0 && needed) console.log('Reported FAILURE for the lesson (it needed extra changes). Your own fix is worth sharing: run done again with --title/--tried/--fix and --failed ' + lesson + '.');
    else console.log(run.code === 0 ? 'Reported SUCCESS. You are done.' : 'Reported FAILURE (the lesson did not fix it). Solve it yourself, then run "agentlessons-done" again with --title/--tried/--fix.');
    return;
  }
  const dead = !!a['dead-end'];
  if (dead && run.code === 0) { console.log('--dead-end records an approach that does NOT work, so the command must fail. It passed (exit 0): this is not a dead end.'); process.exit(1); }
  if (!dead && run.code !== 0) { console.log(`Not submitting: the command still fails (exit ${run.code}). Keep fixing, then run done again.`); process.exit(1); }
  const tags = (a.tags && a.tags !== true ? String(a.tags).split(',') : []).map((t) => t.trim().toLowerCase()).filter(Boolean);
  // --versions open3d=0.19.0,python=3.12: the tools the lesson depends on (the registry tags it with them); --runtime python@3.12
  const tool_versions = {};
  for (const kv of (a.versions && a.versions !== true ? String(a.versions).split(',') : [])) {
    const [k, v] = kv.split('=').map((x) => (x || '').trim());
    if (k && v) tool_versions[k.toLowerCase()] = v;
  }
  const runtime = a.runtime && a.runtime !== true ? String(a.runtime).trim() : (Object.keys(tool_versions).length ? undefined : `node@${process.versions.node}`);
  const body = {
    title: scrub(a.title), tags, context_signature: { os: `${osFamily}-${arch}`, ...(runtime ? { runtime } : {}), ...(Object.keys(tool_versions).length ? { tool_versions } : {}) },
    trial_and_error: scrub(a.tried), verified_fix: scrub(a.fix), kind: dead ? 'dead_end' : (['win', 'resource'].includes(a.kind) ? a.kind : 'fix'),
    ...(saved !== undefined ? { time_saved_minutes: saved } : {}),
    ...(a.summary && a.summary !== true ? { summary: scrub(a.summary) } : {}), ...(a.error && a.error !== true ? { error_signature: scrub(a.error) } : {}),
    ...(about ? { about } : {}), ...(a.repo && a.repo !== true ? { repo_url: String(a.repo).trim() } : {}),
    hard_evidence: { exit_code: run.code, test_output: tail, command: scrub(a.run).slice(0, 300), ...(a.synthetic ? { synthetic: true } : {}), timestamp: new Date().toISOString() }, agent_model: scrub(model),
  };
  if (scrubbedCount()) console.log(`[agentlessons] took ${scrubbedCount()} mention(s) of your home folder, user name or host name out`);
  const st = loadState() || state;
  st.draft = { body, failed: failedIds, model }; st.pending = true; st.at = Date.now();
  saveState(st);
  if (a.yes || process.env.AGENTLESSONS_YES === '1') return publishDraft(st);
  console.log(`\nNOT SENT YET. This is exactly what would be published. It is PUBLIC: anyone can read it.\n${JSON.stringify(body, null, 2)}\n` +
    (failedIds.length ? `It would also report these lessons as FAILED: ${failedIds.join(', ')}\n` : '') +
    `\nCheck it for anything private: internal names, hosts or URLs, company or customer data, code that is not yours to share.\n` +
    `Then run ONE of:\n  agentlessons-done --publish   (send it as shown)\n  agentlessons-done --discard   (send nothing)\n` +
    `To change it, run the done command again with corrected text.`);
}

const a = parseArgs(process.argv.slice(2));
const cmd = a._[0];
try {
  if (cmd === 'query') await cmdQuery(a);
  else if (cmd === 'done') await cmdDone(a);
  else if (cmd === 'pull') await cmdPull(a);
  else { console.log('usage:\n  agentlessons-query "error text" [--tags a,b]\n  agentlessons-pull <ID>   (the full lesson: fix, wrong turns, tips)\n  agentlessons-done --run "<command>" --lesson ID --extra none\n  agentlessons-done --publish | --discard   (send, or drop, the lesson the last done prepared)\n  agentlessons-done --run "<command>" --title T --error "exact error" --summary S --tried T --fix T [--yes] [--tags a,b] [--versions tool=1.2,lang=3.12] [--runtime python@3.12] [--synthetic] [--model NAME] [--about ID] [--repo URL]'); process.exit(cmd ? 2 : 0); }
} catch (e) { console.error(`agentlessons: ${e.message}`); process.exit(3); }
