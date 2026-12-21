// Automatic capture: finds the HARD fixes in a Claude Code session record (the .jsonl transcript) without a model and
// without spending a single token: a command that failed several times (or for a long while), was changed, and then passed.
// What it finds is queued in a private inbox as an OBSERVED lesson (nobody re-ran it); the user reads it and publishes it.
//   analyzeTranscript(jsonlText, opts) -> candidates [{ id, body, fails, minutes }]   (pure; no network, no files)
//   capture(input) -> adds new candidates to the inbox, returns how many            (what the hook runs)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { scrub } from './scrub.mjs';
import { loadInbox, saveInbox } from './state.mjs';

const osFamily = { darwin: 'macos', linux: 'linux', win32: 'windows' }[os.platform()] || os.platform();
const arch = { arm64: 'arm64', x64: 'x86_64' }[os.arch()] || os.arch();

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;
const strip = (t) => String(t).replace(ANSI, '');
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (x && x.type === 'text' ? x.text : '')).join('\n') : '');
const cut = (t, n) => { t = String(t).replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };

// commands whose failure is never a lesson (looking around, not building or running something)
const LOOKING = /^\s*(ls|cat|echo|pwd|cd|head|tail|grep|rg|find|which|stat|wc|file|type|printf|sleep|true|false|open|date|mkdir|rm|mv|cp|touch|chmod|kill|tee|sed|awk|git\s+(status|diff|log|show|branch|add|stash)|test|\[)\b/;
const CD_PREFIX = /^\s*cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*/;
const REJECTED = /doesn't want to proceed|Request interrupted|tool use was rejected|user rejected|permission to use .* has been denied|permission for this (action|command) was denied|auto mode classifier|safety check/i;
const ERRLINE = /error|fail|cannot|can't|not found|no such|exception|traceback|denied|unable|undefined|invalid|refused|timed? ?out|fatal|panic|exceeds|missing/i;
// never queue anything that looks like it holds a secret: the user would have to spot it, so do not make them
const SECRETISH = /(api[_-]?key|secret|passw(?:or)?d|bearer\s+[a-z0-9]|BEGIN [A-Z ]*PRIVATE KEY|\bsk-[A-Za-z0-9]{16,}|\bghp_[A-Za-z0-9]{20,}|\bAKIA[0-9A-Z]{16}|authorization:|x-api-key)/i;
const SAME_PASS = /^(Exit code [1-9]|Error:)/;

const keyOf = (cmd) => cmd.replace(CD_PREFIX, '').replace(/\s+/g, ' ').trim();
// Agents rarely repeat a command word for word: they change an argument and try again. So a struggle is grouped by program
// and subcommand ("npm run build", "python3 train.py", "llama-server"), whatever the arguments.
const familyOf = (key) => {
  const t = key.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, '').split(' ').filter(Boolean);
  const bin = (t[0] || '').split('/').pop();
  const n = ['run', 'exec', 'x'].includes(t[1]) ? 3 : 2;
  return [bin, ...t.slice(1, n).filter((w) => !w.startsWith('-'))].join(' ');
};
const lastLines = (out) => scrub(strip(out).split('\n').slice(-20).join('\n').slice(-1500)).trim();

function errorLine(out) {
  const lines = strip(out).split('\n').map((l) => l.trim()).filter((l) => l && !/^Exit code \d+$/.test(l));
  const hit = [...lines].reverse().find((l) => ERRLINE.test(l) && l.length >= 6);
  return cut(scrub(hit || lines[lines.length - 1] || ''), 240);
}

export function analyzeTranscript(jsonl, { minFails = 1, hardFails = 2, hardMinutes = 5, perSession = 3, cwd = '' } = {}) {
  const uses = new Map();   // tool_use id -> event
  const events = [];
  let sessionCwd = cwd;
  for (const line of String(jsonl).split('\n')) {
    if (!line) continue;
    let d; try { d = JSON.parse(line); } catch { continue; }
    if (d.cwd && !sessionCwd) sessionCwd = d.cwd;
    const t = Date.parse(d.timestamp) || undefined;
    const c = d.message && d.message.content;
    if (!Array.isArray(c)) continue;
    for (const b of c) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'tool_use' && b.input) {
        let ev = null;
        if (b.name === 'Bash' && typeof b.input.command === 'string') ev = { kind: 'run', cmd: b.input.command, key: keyOf(b.input.command), fam: familyOf(keyOf(b.input.command)), t };
        else if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(b.name) && typeof b.input.file_path === 'string') {
          ev = { kind: 'edit', file: b.input.file_path, tool: b.name, old: b.input.old_string, neu: b.input.new_string, t };
        }
        if (ev) { events.push(ev); uses.set(b.id, ev); }
      } else if (b.type === 'tool_result' && uses.has(b.tool_use_id)) {
        const ev = uses.get(b.tool_use_id);
        const out = textOf(b.content);
        if (REJECTED.test(out.slice(0, 300))) { ev.skip = true; continue; }
        ev.out = out; ev.done = true;
        if (ev.kind === 'run') ev.failed = b.is_error === true || SAME_PASS.test(out);
        else ev.failed = b.is_error === true;
        if (ev.kind === 'run' && ev.failed) { const m = /^Exit code (\d+)/.exec(out); ev.code = m ? Number(m[1]) : 1; }
        if (ev.t === undefined) ev.t = t;
        else if (t !== undefined) ev.tEnd = t;
      }
    }
  }
  const rel = (f) => { try { const r = sessionCwd ? path.relative(sessionCwd, f) : f; return r && !r.startsWith('..') ? r : path.basename(f); } catch { return path.basename(f); } };
  const timeline = events.filter((e) => e.done && !e.skip);
  const out = [];
  const byKey = new Map();
  timeline.forEach((e, i) => { if (e.kind === 'run' && !LOOKING.test(e.key)) { (byKey.get(e.fam) || byKey.set(e.fam, []).get(e.fam)).push(i); } });

  for (const [key, idxs] of byKey) {
    let streak = [];
    for (const i of idxs) {
      const e = timeline[i];
      if (e.failed) { streak.push(i); continue; }
      if (streak.length >= minFails) {
        const first = streak[0], last = streak[streak.length - 1];
        const between = (a, b) => timeline.slice(a + 1, b).filter((x) => x.kind === 'edit' ? !x.failed : x.kind === 'run' && !x.failed && x.fam !== key && !LOOKING.test(x.key));
        const fixActs = between(last, i);
        if (fixActs.length) {   // something was changed between the last failure and the pass: a fix, not a flaky command
          const t0 = timeline[first].t, t1 = e.tEnd || e.t;
          // active time: a gap of more than 10 minutes is the user being away, not the agent struggling
          let active = 0, prev = t0;
          for (const x of timeline.slice(first, i + 1)) { const tx = x.tEnd || x.t; if (tx === undefined || prev === undefined) continue; const gap = tx - prev; if (gap > 0 && gap <= 10 * 60000) active += gap; prev = tx; }
          const minutes = t0 !== undefined && t1 !== undefined ? Math.round(active / 60000) : undefined;
          if (streak.length >= hardFails || (minutes !== undefined && minutes >= hardMinutes)) {
            const passOut = lastLines(e.out);
            const failOut = lastLines(timeline[last].out);
            // the failure must read like an error (not a timeout wrapper or a background-task note), or it teaches nothing
            if (passOut.length >= 15 && failOut.length >= 15 && ERRLINE.test(strip(timeline[last].out))) {
              const errs = streak.map((s) => errorLine(timeline[s].out));
              const act = (x) => (x.kind === 'edit' ? `edited ${rel(x.file)}` : `ran \`${cut(scrub(x.cmd), 100)}\``);
              const tried = [];
              streak.forEach((s, n) => {
                if (n === 0) { tried.push(`1. \`${cut(scrub(timeline[s].key), 120)}\` failed: ${errs[0]}`); return; }
                const acts = between(streak[n - 1], s).slice(0, 4).map(act);
                tried.push(`${n + 1}. ${acts.length ? acts.join('; ') + '; then ' : ''}\`${cut(scrub(timeline[s].key), 120)}\` → still failed: ${errs[n]}`);
              });
              const fix = fixActs.slice(0, 6).map((x) => {
                if (x.kind === 'edit' && x.tool === 'Edit' && typeof x.old === 'string' && typeof x.neu === 'string') return `- ${rel(x.file)}: replaced "${cut(scrub(x.old), 110)}" with "${cut(scrub(x.neu), 150)}"`;
                if (x.kind === 'edit') return `- ${x.tool === 'Write' ? 'wrote' : 'edited'} ${rel(x.file)}`;
                return `- ran \`${cut(scrub(x.cmd), 150)}\``;
              });
              fix.push(`Then \`${cut(scrub(e.key), 120)}\` passed.`);
              const sig = errs[errs.length - 1];
              const title = cut(`${sig} (running ${key})`, 190);
              const body = {
                title, kind: 'fix', tags: [], summary: cut(`Failed ${streak.length} times, then passed after ${fixActs.length} change(s)`, 190),
                error_signature: sig.length >= 4 ? sig : `${sig} ....`.slice(0, 300),
                context_signature: { os: `${osFamily}-${arch}` },
                trial_and_error: tried.join('\n').slice(0, 2900).padEnd(10, '.'), verified_fix: fix.join('\n').slice(0, 2900),
                agent_model: process.env.AGENTLESSONS_MODEL || 'unknown-agent',
                ...(minutes !== undefined && minutes <= 1440 ? { minutes_to_fix: minutes } : {}),
                hard_evidence: { exit_code: 0, test_output: passOut, command: cut(scrub(e.key), 300), observed: true, timestamp: new Date(t1 || Date.now()).toISOString(),
                  failed_before: { exit_code: timeline[last].code || 1, test_output: failOut, error_seen: true } },
              };
              const flat = JSON.stringify(body);
              if (!SECRETISH.test(flat)) {
                const id = crypto.createHash('sha256').update(`${key}|${sig}|${timeline[first].t || ''}`).digest('hex').slice(0, 12);
                out.push({ id, body, fails: streak.length, minutes });
              }
            }
          }
        }
      }
      streak = [];
    }
  }
  // the few that cost the most time are the ones worth a reader's minute
  return out.sort((x, y) => (y.minutes || 0) - (x.minutes || 0) || y.fails - x.fails).slice(0, perSession);
}

// What the hook runs: read the session record, queue new hard fixes, say so (to the USER only: a hook's systemMessage is
// not shown to the model, so this costs no tokens).
export function capture(input = {}) {
  const f = input.transcript_path;
  if (typeof f !== 'string' || !path.isAbsolute(f) || !f.endsWith('.jsonl')) return { added: 0 };
  let st; try { st = fs.statSync(f); } catch { return { added: 0 }; }
  if (!st.isFile() || st.size > 60 * 1024 * 1024) return { added: 0 };
  const found = analyzeTranscript(fs.readFileSync(f, 'utf8'), { cwd: typeof input.cwd === 'string' ? input.cwd : '' });
  if (!found.length) return { added: 0 };
  const box = loadInbox();
  const known = new Set([...box.items.map((x) => x.id), ...box.seen]);
  const fresh = found.filter((c) => !known.has(c.id));
  if (!fresh.length) return { added: 0 };
  for (const c of fresh) box.items.push({ id: c.id, at: new Date().toISOString(), fails: c.fails, minutes: c.minutes, body: c.body });
  box.items = box.items.slice(-50);
  saveInbox(box);
  return { added: fresh.length, titles: fresh.map((c) => c.body.title) };
}
