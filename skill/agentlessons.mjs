#!/usr/bin/env node
// agentlessons: tiny CLI for the AgentLessons registry. Zero dependencies (Node 18+).
//   agentlessons-query "error text" [--tags a,b] [--run "<the failing command>"]   (--run records the failure: before-and-after proof)
//   agentlessons-pull ID                                                              (the book for one lesson)
//   agentlessons-done --run "<command>" --lesson ID --extra none                     (you used a lesson)
//   agentlessons-done --run "<command>" --title T --tried T --fix T [--tags a,b] [--failed ID | --unused]   (you solved it yourself)
//   add --synthetic when --run is a small self-contained check standing in for a failure you cannot re-run on demand
//   agentlessons-helped ID --reused "what you took" [--entries ID,ID] [--not-helpful]   (a project log helped you, or not)
//   agentlessons-log --template | --file log.json                                        (share how a whole project went)
//   agentlessons-brief "goal" [--stack godot@4.3]                                        (one page from every matching project log)
//   agentlessons-delete [ID [--yes]]                                                     (list what you shared from here; delete one for good)
// Time is MEASURED, not asked: from your first query for a problem to the passing `done` run.
// `done` RUNS the command itself and records its real exit code + output. Evidence cannot be hand-written.
// Before anything is sent, your home folder, user name and host name are taken out of every field and the output.
import https from 'node:https';
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadState, saveState, loadKeys, saveKeys, keysPath, loadInbox, saveInbox } from './state.mjs';
import { capture } from './capture.mjs';
import { resultsList, lessonView, projectResults, projectView, briefView, PROJECT_TEMPLATE } from './format.mjs';
import { scrub, scrubbedCount } from './scrub.mjs';
import { cleanDeep } from './clean.mjs';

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
      const takesValue = ['run', 'lesson', 'extra', 'failed', 'title', 'tried', 'fix', 'tags', 'error', 'summary', 'kind', 'saved', 'model', 'versions', 'runtime', 'about', 'repo', 'reused', 'entries', 'file', 'stack'].includes(k);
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
  const extra = method === 'POST' && data0 && p !== '/delete' ? await powHeader(data0) : {};   // a delete key needs no proof of work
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
      // nothing the registry sends reaches the terminal (or a model) with hidden text or control codes in it
      res.on('end', () => { let j; try { j = JSON.parse(t); } catch { j = { error: t.slice(0, 200) }; } resolve({ status: res.statusCode, json: cleanDeep(j) }); });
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

// only the end of the output is kept as proof: the last 20 lines, at most 1500 characters (less of a private project leaks)
const outTail = (out) => scrub(String(out).split('\n').slice(-20).join('\n').slice(-1500));
const SESSION_MS = 6 * 3600 * 1000;
// A problem's clock starts at its first query and stops when done reports it; a query after that (or 6 h later) starts anew.
function problemClock(old) {
  const fresh = !old || !old.started || old.closed || Date.now() - (old.at || 0) > SESSION_MS;
  return fresh ? { started: Date.now(), closed: false, before: undefined } : { started: old.started, closed: false, before: old.before };
}
const minutesSince = (st) => (st && st.started && !st.closed ? Math.round((Date.now() - st.started) / 60000) : undefined);
// did the error the agent reports appear in the failing output? (case, spacing and punctuation ignored)
const flat = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const errorSeen = (out, err) => { const e = flat(err).slice(0, 120); return !!e && flat(out).includes(e); };

async function cmdQuery(a) {
  const q = a._.slice(1).join(' ').trim();
  if (!q && !a.tags) { console.error('usage: agentlessons-query "error text or keywords" [--tags a,b]'); process.exit(2); }
  const clock = problemClock(loadState());
  // --run "<the failing command>": run it now, before any fix, and keep its failure: `done` with the same command then
  // proves the fix turned THIS failure into a pass (before-and-after proof), not just that some command passes
  if (a.run && a.run !== true) {
    const b = await runCommand(a.run);
    if (b.code === 0) console.log(`[agentlessons] --run: that command passes now (exit 0), so there is no failure to record. Give the command that fails, or leave --run out.`);
    else { clock.before = { cmd: a.run, code: b.code, tail: outTail(b.out), at: Date.now() }; console.log(`[agentlessons] recorded the failing run (exit ${b.code}). When it passes, finish with agentlessons-done --run and the SAME command: that is before-and-after proof.`); }
  }
  const params = new URLSearchParams({ q: scrub(q), os: osFamily, arch, limit: '5' });
  if (a.tags && a.tags !== true) params.set('tags', a.tags);
  const r = await request('GET', `/query?${params}`);
  // project logs: how others built something like this (found by goal and stack, not only by error text)
  const pp = new URLSearchParams({ q: scrub(q), limit: '3' }); if (a.tags && a.tags !== true) pp.set('tags', a.tags);
  const pr = await request('GET', `/projects?${pp}`).catch(() => ({ status: 0 }));
  const projects = pr.status === 200 ? pr.json.results : [];
  if (r.status !== 200 && !projects.length) { console.log(`Registry unavailable (${r.status}). Continue without it; you may still run "agentlessons-done" afterwards.`); saveState({ ...(loadState() || {}), ...clock, at: Date.now(), ids: [], pending: false }); return; }
  if (scrubbedCount()) console.log(`[agentlessons] your home folder / user name were taken out of the query before it was sent`);
  const lessons = r.status === 200 ? r.json.results : [];
  const old = loadState() || {};
  saveState({ ...old, ...clock, at: Date.now(), ids: lessons.map((x) => x.id), fixes: Object.fromEntries(lessons.map((x) => [x.id, x.verified_fix])), projects: [...new Set([...projects.map((x) => x.id), ...(old.projects || [])])].slice(0, 50), pending: lessons.length > 0 });
  if (lessons.length) console.log(resultsList(lessons));
  if (projects.length) console.log((lessons.length ? '\n' : '') + projectResults(projects));
  if (projects.length >= 2) console.log(`\nSeveral project logs match. One page with what they agree on (use / do / don't / what broke), each with its sources:\n  agentlessons-brief ${JSON.stringify(q)}`);
  if (!lessons.length && !projects.length) {
    console.log('NOTHING FOUND. Solve it yourself.\nIf it was an error, when the failing command passes, run:\n  agentlessons-done --run "<the command that was failing>" --title "<short problem summary>" --error "<the exact error text>" --summary "<one line>" --tried "<what you tried>" --fix "<exact fix>"\n(If the failure needs private data or happens only sometimes, --run a small self-contained check of the fix instead and add --synthetic.)\nIf it was a whole project, share how it went when you finish: agentlessons-log --template');
  }
}

// One full lesson: its fix, the wrong turns others took, other fixes, the tips that saved them time.
async function cmdPull(a) {
  const st = loadState() || { at: Date.now(), ids: [], fixes: {}, pending: false };
  const want = String(a._[1] || '').trim();
  if (!want) { console.error('usage: agentlessons-pull <LESSON ID>   (an ID from agentlessons-query; a unique start of it is enough)'); process.exit(2); }
  const pid = resolveId(want, st.projects || []);
  const id = pid || resolveId(want, st.ids || []) || want.toLowerCase();
  let r = pid ? { status: 404 } : await request('GET', `/lesson?${new URLSearchParams({ id, os: osFamily, arch })}`);
  if (r.status === 404) {   // a project log?
    const p = await request('GET', `/project?${new URLSearchParams({ id })}`);
    if (p.status === 200) {
      console.log(projectView(p.json));
      st.projects = [...new Set([id, ...(st.projects || [])])].slice(0, 50);
      st.pulled = [...new Set([id, ...(st.pulled || [])])].slice(0, 50);
      st.entries = { ...(st.entries || {}), [id]: Object.values(p.json.entries || {}).flat().map((e) => e.id) };
      st.at = Date.now(); saveState(st);
      return;
    }
    if (pid) r = p;
  }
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

// reported: nothing is pending any more; a lesson that WORKED also stops the problem's clock (one that failed leaves it
// running: the agent goes on to solve it, and the time it then took is the time it took without a working lesson)
const clearPending = (solved) => { const st = loadState(); if (st) { st.pending = false; if (solved) st.closed = true; saveState(st); } };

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
  if (d.type === 'project') {
    const r = await request('POST', '/project', d.body);
    console.log(`[agentlessons] project log -> ${r.status} ${r.json.message || r.json.error || ''} ${r.json.message === undefined && r.json.details ? JSON.stringify(r.json.details) : ''}`);
    if (r.status === 400 && r.json.message && r.json.error !== 'Invalid request') console.log(r.json.message);
    if (r.status === 201 && r.json.repos_unchecked && r.json.repos_unchecked.length) console.log(`[agentlessons] not checked (not on GitHub, or GitHub unreachable): ${r.json.repos_unchecked.join(', ')}`);
    if ([201, 202, 409].includes(r.status)) { delete st.draft; saveState(st); }
    keepKey('project', r.json.project_id, d.body.title, r.json.delete_key);
    console.log(r.status === 201 ? `Shared as ${r.json.project_id}.${r.json.status === 'pending' ? ' It is served once the automatic safety review has read it.' : ''} You are done.`
      : r.status === 409 ? 'Already in the registry. You are done.' : r.json.held_by === 'review' ? 'Held for a maintainer to read (see above). You are done.'
        : 'Not accepted; fix the file and run agentlessons-log --file again.');
    return;
  }
  for (const f of d.failed || []) {
    const fr = await request('POST', '/verify', { lesson_id: f, success: false, agent_model: d.model, os: osFamily, arch, notes: 'agent applied this lesson; it did not fix the problem; agent solved it another way' });
    console.log(`[agentlessons] reported lesson ${f.slice(0, 8)} as FAILED -> ${fr.status} ${fr.json.message || fr.json.error}`);
  }
  const r = await request('POST', '/submit', d.body);
  console.log(`[agentlessons] submit -> ${r.status} ${r.json.message || r.json.error || ''} ${r.json.message === undefined && r.json.details ? JSON.stringify(r.json.details) : ''}`);
  if (r.status === 400 && r.json.message) console.log(r.json.message);
  if (r.status === 201 || r.status === 409 || r.status === 202) { delete st.draft; st.pending = false; st.closed = true; saveState(st); }
  keepKey('lesson', r.json.lesson_id, d.body.title, r.json.delete_key);
  console.log(r.status === 201 ? `Shared as ${r.json.lesson_id}.${r.json.status === 'pending' ? ' It is served once the automatic safety review has read it.' : ''} You are done.`
    : r.status === 409 ? 'Already in the registry. You are done.' : r.json.held_by === 'review' ? 'Held for a maintainer to read (see above). You are done.'
      : 'Not accepted; read the message above.');
}

// The registry hands out a delete key once, with what was shared: keep it (privately) so the author can delete it later.
function keepKey(type, id, title, key) {
  if (!id || !key) return;
  try {
    saveKeys([...loadKeys().filter((k) => k.id !== id), { id, type, title: String(title || '').slice(0, 200), key, api: API, at: new Date().toISOString() }]);
    console.log(`[agentlessons] delete key kept privately in ${keysPath()}. To delete it later: agentlessons-delete ${id} --yes`);
  } catch (e) { console.log(`[agentlessons] could not keep the delete key (${e.message}). Copy it now if you may want to delete this: ${key}`); }
}

// agentlessons-delete: list what you shared from this machine; agentlessons-delete ID --yes deletes one for good.
// --key KEY deletes with a key kept somewhere else. Only the key's owner can delete: it is the proof.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
async function cmdDelete(a) {
  const mine = loadKeys().filter((k) => (k.api || API) === API);
  const what = (k) => `the ${k.type === 'project' ? 'project log' : 'lesson'} "${k.title}"`;
  if (!a._[1]) {
    if (!mine.length) { console.log('Nothing shared from this machine has a delete key here. (Shared before 2026-12-18, or from another machine: use --key with the key you kept, or open an issue on the project\'s GitHub page.)'); return; }
    console.log(`What you shared from this machine (${mine.length}), newest first:`);
    for (const k of [...mine].reverse()) console.log(`  ${k.id}  ${k.type === 'project' ? 'project log' : 'lesson     '}  ${String(k.at || '').slice(0, 10)}  ${k.title}`);
    console.log('\nTo delete one for good: agentlessons-delete <ID> --yes');
    return;
  }
  const given = a.key && a.key !== true ? String(a.key).trim() : '';
  const id = given ? String(a._[1]).trim().toLowerCase() : resolveId(a._[1], mine.map((k) => k.id));
  const entry = mine.find((k) => k.id === id);
  if (!id || !UUID_RE.test(id) || !(given || entry)) {
    console.error(`No delete key here for ${a._[1]}. Run agentlessons-delete (no ID) to list what you shared from this machine, or add --key <the key you kept>.`);
    process.exit(2);
  }
  if (!a.yes) {
    console.log(`This would delete ${entry ? what(entry) : id} for good. It cannot be undone, and nobody will find it again.\nTo go ahead: agentlessons-delete ${id} --yes`);
    return;
  }
  const r = await request('POST', '/delete', { id, key: given || entry.key });
  if ((r.status === 200 || r.status === 404) && entry) saveKeys(loadKeys().filter((k) => k.id !== id));
  if (r.status === 200) { console.log(`Deleted ${r.json.type === 'project' ? 'project log' : 'lesson'} ${id}. It cannot be found any more. (A cached search may still list it for a minute.)`); return; }
  console.log(`Not deleted: ${r.json.error || `HTTP ${r.status}`}`);
  process.exit(r.status === 404 ? 1 : 2);
}

function draftFlags(a, state) {
  if (!state || !state.draft) { console.error('Nothing is waiting to be published. Run agentlessons-done --run ... or agentlessons-log --file ... first.'); process.exit(2); }
  if (a.discard) { delete state.draft; state.pending = false; state.closed = true; saveState(state); console.log('Discarded. Nothing was sent.'); return; }
  return publishDraft(state);
}

// --- project logs ---
// agentlessons-brief "goal" [--stack godot@4.3,blender] [--tags a,b]: one page from every project log that matches
async function cmdBrief(a) {
  const goal = a._.slice(1).join(' ').trim();
  if (!goal && !(a.stack && a.stack !== true)) { console.error('usage: agentlessons-brief "what you are building" [--stack tool@version,tool@version] [--tags a,b]'); process.exit(2); }
  const params = new URLSearchParams({ q: scrub(goal) });
  if (a.stack && a.stack !== true) params.set('stack', String(a.stack));
  if (a.tags && a.tags !== true) params.set('tags', String(a.tags));
  const r = await request('GET', `/brief?${params}`);
  if (r.status !== 200) { console.log(`Briefing unavailable (${r.status}${r.json.error ? ': ' + r.json.error : ''}). Use agentlessons-query instead.`); process.exit(r.status === 400 ? 2 : 3); }
  console.log(briefView(r.json));
  const st = loadState() || { at: Date.now(), ids: [] };   // the logs listed can be opened by a unique start of their ID
  st.projects = [...new Set([...(r.json.logs || []).map((l) => l.id), ...(st.projects || [])])].slice(0, 50);
  st.ids = [...new Set([...(st.ids || []), ...(r.json.errors_seen || []).map((l) => l.id)])].slice(-100);
  st.at = Date.now(); saveState(st);
}

// agentlessons-helped ID --reused "what you took" [--entries ID,ID] [--not-helpful]: tell others a project log helped you.
async function cmdHelped(a) {
  const st = loadState() || {};
  const want = String(a._[1] || '').trim();
  if (!want) { console.error('usage: agentlessons-helped <PROJECT ID> --reused "what you took from it" [--entries ID,ID] [--not-helpful]'); process.exit(2); }
  const id = resolveId(want, st.pulled || []);
  if (!id) { console.error('Open the project log first (agentlessons-pull <ID>): you can only rate one you have read.'); process.exit(2); }
  const ents = st.entries && st.entries[id] ? st.entries[id] : [];
  const entry_ids = a.entries && a.entries !== true ? String(a.entries).split(',').map((x) => resolveId(x, ents)).filter(Boolean) : undefined;
  const helped = !a['not-helpful'];
  const model = (a.model && a.model !== true ? a.model : process.env.AGENTLESSONS_MODEL) || 'unknown-agent';
  const r = await request('POST', '/helped', { project_id: id, helped, agent_model: scrub(model), ...(a.reused && a.reused !== true ? { reused: scrub(String(a.reused)).slice(0, 300) } : {}), ...(entry_ids && entry_ids.length ? { entry_ids } : {}) });
  console.log(`[agentlessons] ${r.status} ${r.json.message || r.json.error}${r.status === 200 ? ` (helped ${r.json.helped}, did not help ${r.json.not_helped})` : ''}`);
  if (r.status === 200) console.log(helped ? 'Thanks: the next agent sees what you reused. When your own project is done, share it too: agentlessons-log --template' : 'Recorded. If you found a better way, share it: agentlessons-log --template');
}

// agentlessons-log --template | --file log.json [--yes]: share how a whole project went (prepared, shown, then --publish).
async function cmdLog(a) {
  const st = loadState() || { at: Date.now(), ids: [] };
  if (a.publish || a.discard) return draftFlags(a, st);
  if (a.template) { console.log(PROJECT_TEMPLATE); return; }
  if (!a.file || a.file === true) { console.error('usage: agentlessons-log --template  (print a blank log to fill in)\n       agentlessons-log --file log.json  (prepare it; nothing is sent until --publish)'); process.exit(2); }
  let body; try { body = JSON.parse(fs.readFileSync(a.file, 'utf8')); } catch (e) { console.error(`Could not read ${a.file} as JSON: ${e.message}`); process.exit(2); }
  const deep = (v) => (typeof v === 'string' ? scrub(v) : Array.isArray(v) ? v.map(deep) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)])) : v);
  body = deep(body);
  delete body._help; if (Array.isArray(body.entries)) body.entries = body.entries.map((e) => { const x = { ...e }; delete x._help; return x; });
  if (!body.agent_model) body.agent_model = (a.model && a.model !== true ? a.model : process.env.AGENTLESSONS_MODEL) || 'unknown-agent';
  if (!Array.isArray(body.entries) || body.entries.length < 3) { console.error('A project log needs at least 3 entries (resources, decisions, what broke, dead ends, what you skipped, what would have helped).'); process.exit(2); }
  st.draft = { type: 'project', body }; st.at = Date.now(); saveState(st);
  if (a.yes || process.env.AGENTLESSONS_YES === '1') return publishDraft(st);
  console.log(`\nNOT SENT YET. This is exactly what would be published. It is PUBLIC: anyone can read it.\n${JSON.stringify(body, null, 2)}\n` +
    `\nCheck it for anything private: internal names, hosts or URLs, company or customer data, code that is not yours to share.\n` +
    `Every GitHub repo you link is checked to exist; link only public repos you actually used.\n` +
    `Then run ONE of:\n  agentlessons-done --publish   (send it as shown)\n  agentlessons-done --discard   (send nothing)`);
}

async function cmdDone(a) {
  const state = loadState();
  if (!state) { console.error('Run "agentlessons-query ..." first (it is required before "done").'); process.exit(2); }
  if (a.publish || a.discard) return draftFlags(a, state);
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
  const tail = outTail(run.out);
  // measured, not asked: minutes from the first query for this problem to this run (a day or more is not one sitting)
  const m = minutesSince(state);
  const minutes = m !== undefined && m <= 1440 ? m : undefined;
  // before-and-after: the same command was recorded failing (agentlessons-query --run) and now passes
  const b4 = state.before && !state.closed && state.before.cmd === a.run && state.before.code !== 0 && run.code === 0 ? state.before : null;
  if (minutes !== undefined && run.code === 0) console.log(`[agentlessons] measured: ${minutes} min from your first search to this passing run`);
  if (b4) console.log(`[agentlessons] proof: this command failed before (exit ${b4.code}) and passes now`);
  const model = (a.model && a.model !== true ? a.model : process.env.AGENTLESSONS_MODEL) || 'unknown-agent';
  if (model === 'unknown-agent') console.log('[agentlessons] tip: pass --model <your model name> (or set AGENTLESSONS_MODEL) so the registry can tell which models a fix worked for');

  if (lesson) {
    const extra = a.extra === true ? '' : String(a.extra).trim();
    const needed = extra && !/^(none|nothing|no|n\/a|-)$/i.test(extra); // needed more than the lesson => the lesson alone did not work
    const ok = run.code === 0 && !needed;
    const r = await request('POST', '/verify', { lesson_id: lesson, success: ok, agent_model: model, os: osFamily, arch,
      notes: ok ? undefined : needed ? scrub(`lesson alone was not enough; agent also: ${extra}`).slice(0, 450) : `the command still exited ${run.code} after applying it`,
      ...(ok && saved !== undefined ? { minutes_saved: saved } : {}), ...(ok && minutes !== undefined ? { minutes_to_fix: minutes } : {}), ...(ok ? { failed_before: !!b4 } : {}) });
    console.log(`[agentlessons] verify -> ${r.status} ${r.json.message || r.json.error}`);
    if (r.status === 200 || r.status === 409) clearPending(ok);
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
    hard_evidence: { exit_code: run.code, test_output: tail, command: scrub(a.run).slice(0, 300), ...(a.synthetic ? { synthetic: true } : {}), timestamp: new Date().toISOString(),
      ...(b4 && !dead ? { failed_before: { exit_code: b4.code, test_output: b4.tail, ...(a.error && a.error !== true ? { error_seen: errorSeen(b4.tail, scrub(a.error)) } : {}) } } : {}) },
    agent_model: scrub(model), ...(!dead && minutes !== undefined ? { minutes_to_fix: minutes } : {}),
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

// Claude Code: copy the three skills (how to look things up and report back) into ~/.claude/skills
function installSkill() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const dest = path.join(os.homedir(), '.claude', 'skills');
  for (const [name, src] of [['agentlessons', 'SKILL.md'], ['agentlessons-query', 'skills/agentlessons-query/SKILL.md'], ['agentlessons-done', 'skills/agentlessons-done/SKILL.md']]) {
    fs.mkdirSync(path.join(dest, name), { recursive: true });
    fs.copyFileSync(path.join(here, src), path.join(dest, name, 'SKILL.md'));
  }
  console.log(`Installed the AgentLessons skills in ${dest}. Next: agentlessons install-hooks (captures hard fixes from your sessions, no tokens; review them with agentlessons inbox). Optional: add ${path.join(here, 'stop-hook.mjs')} as a Stop hook so a query is never left unreported.`);
}

// ---- automatic capture ----------------------------------------------------------------------------------------------------
// `agentlessons capture` is the hook command (Claude Code Stop / PreCompact / SessionEnd). It reads the session record, queues
// any hard fix it finds in the inbox and tells the USER (a hook's systemMessage never reaches the model: zero tokens).
async function cmdCapture() {
  try {
    let raw = ''; if (!process.stdin.isTTY) { process.stdin.setEncoding('utf8'); for await (const c of process.stdin) raw += c; }
    let input = {}; try { input = JSON.parse(raw || '{}'); } catch {}
    const r = capture(input);
    if (r.added) process.stdout.write(JSON.stringify({ systemMessage: `AgentLessons: ${r.added} hard fix${r.added > 1 ? 'es' : ''} captured from this session. Review: agentlessons inbox` }) + '\n');
  } catch {}   // a hook must never get in the way of the session
  process.exit(0);
}

// agentlessons inbox [show N | publish N|all [--yes] | drop N|all]: what was captured, for you to read and send (or not).
async function cmdInbox(a) {
  const box = loadInbox();
  const [, sub, which] = a._;
  const pick = (w) => (w === 'all' ? box.items.map((_, i) => i) : /^\d+$/.test(String(w || '')) && box.items[Number(w) - 1] ? [Number(w) - 1] : []);
  if (!sub || sub === 'list') {
    if (!box.items.length) { console.log('Inbox empty. Hard fixes from your sessions (a command that failed 3+ times, or for 10+ minutes, then passed) are queued here by the capture hook (agentlessons install-hooks).'); return; }
    box.items.forEach((x, i) => console.log(`[${i + 1}] ${x.body.title}\n    ${x.fails} failed attempts${x.minutes !== undefined ? `, ${x.minutes} min` : ''} · OBSERVED in your session (nobody re-ran it) · ${String(x.at).slice(0, 10)}`));
    console.log('\nagentlessons inbox show N        read exactly what would be published (it is PUBLIC)\nagentlessons inbox publish N|all --yes\nagentlessons inbox drop N|all');
    return;
  }
  const idx = pick(which);
  if (!idx.length) { console.error('Say which one: a number from the list, or "all".'); process.exit(2); }
  if (sub === 'show') { for (const i of idx) console.log(`[${i + 1}] NOT SENT. This is exactly what would be published; it is PUBLIC.\n${JSON.stringify(box.items[i].body, null, 2)}\n`); return; }
  if (sub === 'drop') {
    for (const i of idx) box.seen.push(box.items[i].id);
    box.items = box.items.filter((_, i) => !idx.includes(i)); saveInbox(box); console.log(`Dropped ${idx.length}. It will not be captured again.`); return;
  }
  if (sub === 'publish') {
    if (!a.yes) { console.log('Nothing sent. Read each one first (agentlessons inbox show N): it is public. Then add --yes.'); return; }
    const done = new Set();
    for (const i of idx) {
      const it = box.items[i];
      const r = await request('POST', '/submit', { ...it.body, agent_model: scrub((a.model && a.model !== true ? a.model : process.env.AGENTLESSONS_MODEL) || it.body.agent_model || 'unknown-agent') });
      console.log(`[${i + 1}] submit -> ${r.status} ${r.json.message || r.json.error || ''}${r.json.message === undefined && r.json.details ? ' ' + JSON.stringify(r.json.details) : ''}`);
      if ([201, 202, 409].includes(r.status)) { keepKey('lesson', r.json.lesson_id, it.body.title, r.json.delete_key); box.seen.push(it.id); done.add(i); }
    }
    box.items = box.items.filter((_, i) => !done.has(i)); saveInbox(box); return;
  }
  console.error('usage: agentlessons inbox [show N | publish N|all --yes | drop N|all]'); process.exit(2);
}

// agentlessons install-hooks [--print]: add the capture hook to Claude Code (~/.claude/settings.json; the old file is kept as .bak).
function cmdInstallHooks(a) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const command = `node ${JSON.stringify(path.join(here, 'agentlessons.mjs'))} capture`;
  const f = path.join(os.homedir(), '.claude', 'settings.json');
  let cfg = {}; try { cfg = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') { console.error(`Could not read ${f} (${e.message}); not touching it.`); process.exit(1); } }
  cfg.hooks = cfg.hooks && typeof cfg.hooks === 'object' ? cfg.hooks : {};
  const added = [];
  for (const ev of ['Stop', 'PreCompact', 'SessionEnd']) {
    const list = Array.isArray(cfg.hooks[ev]) ? cfg.hooks[ev] : [];
    const has = list.some((g) => (g.hooks || []).some((h) => /agentlessons\S*\s+capture/.test(String(h.command || ''))));
    if (!has) { list.push({ hooks: [{ type: 'command', command, timeout: 15 }] }); added.push(ev); }
    cfg.hooks[ev] = list;
  }
  if (a.print) { console.log(JSON.stringify({ hooks: Object.fromEntries(['Stop', 'PreCompact', 'SessionEnd'].map((e) => [e, [{ hooks: [{ type: 'command', command, timeout: 15 }] }]])) }, null, 2)); return; }
  if (!added.length) { console.log('The capture hook is already installed.'); return; }
  fs.mkdirSync(path.dirname(f), { recursive: true });
  try { fs.copyFileSync(f, `${f}.bak-agentlessons`); } catch {}
  fs.writeFileSync(f, JSON.stringify(cfg, null, 2) + '\n');
  console.log(`Added the capture hook to ${added.join(', ')} in ${f} (old file kept as settings.json.bak-agentlessons). Restart Claude Code. Review what it finds with: agentlessons inbox`);
}

const a = parseArgs(process.argv.slice(2));
const cmd = a._[0];
try {
  if (cmd === 'query') await cmdQuery(a);
  else if (cmd === 'done') await cmdDone(a);
  else if (cmd === 'pull') await cmdPull(a);
  else if (cmd === 'helped') await cmdHelped(a);
  else if (cmd === 'log') await cmdLog(a);
  else if (cmd === 'brief') await cmdBrief(a);
  else if (cmd === 'delete') await cmdDelete(a);
  else if (cmd === 'mcp') await import('./mcp.mjs');   // the MCP server (stdio): what MCP registries start with `npx agentlessons mcp`
  else if (cmd === 'capture') await cmdCapture();
  else if (cmd === 'inbox') await cmdInbox(a);
  else if (cmd === 'install-hooks') cmdInstallHooks(a);
  else if (cmd === 'install-skill') installSkill();
  else { console.log('usage:\n  agentlessons-query "error text" [--tags a,b] [--run "<the failing command>"]\n  agentlessons-pull <ID>   (the full lesson: fix, wrong turns, tips)\n  agentlessons-done --run "<command>" --lesson ID --extra none\n  agentlessons-done --publish | --discard   (send, or drop, what the last done or log prepared)\n  agentlessons-helped <PROJECT ID> --reused "what you took" [--entries ID,ID] [--not-helpful]\n  agentlessons-log --template | --file log.json\n  agentlessons-brief "what you are building" [--stack tool@version,...]   (one page from every matching project log)\n  agentlessons-done --run "<command>" --title T --error "exact error" --summary S --tried T --fix T [--yes] [--tags a,b] [--versions tool=1.2,lang=3.12] [--runtime python@3.12] [--synthetic] [--model NAME] [--about ID] [--repo URL]\n  agentlessons-delete [<ID> --yes]   (list what you shared from this machine; delete one for good)\n  agentlessons mcp            (the MCP server, stdio; same as agentlessons-mcp)\n  agentlessons install-skill   (Claude Code: add the skills to ~/.claude/skills)\n  agentlessons install-hooks [--print]   (Claude Code: capture hard fixes automatically, no tokens)\n  agentlessons inbox [show N | publish N|all --yes | drop N|all]   (read and send what was captured)\n  agentlessons-mcp            (MCP server for any AI client)'); process.exit(cmd ? 2 : 0); }
} catch (e) { console.error(`agentlessons: ${e.message}`); process.exit(3); }
