// Where the CLI keeps what the last query returned (so `done` can check the IDs, and the Stop hook can see an unreported
// query). One file per working folder, kept OUT of that folder: a file in the project could be committed by an agent's
// `git add -A`. AGENTLESSONS_STATE overrides the path (tests do).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export function statePath(cwd = process.cwd()) {
  if (process.env.AGENTLESSONS_STATE) return process.env.AGENTLESSONS_STATE;
  let real = cwd; try { real = fs.realpathSync(cwd); } catch {}
  const key = crypto.createHash('sha256').update(real).digest('hex').slice(0, 16);
  return path.join(os.tmpdir(), 'agentlessons', `state-${key}.json`);
}

// Read the state; a file left in the folder by an older version is still read (and the new place is used from then on).
export function loadState(cwd = process.cwd()) {
  for (const f of [statePath(cwd), path.join(cwd, '.agentlessons-state.json')]) {
    try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
  }
  return null;
}

export function saveState(s, cwd = process.cwd()) {
  const f = statePath(cwd);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(s));
  const old = path.join(cwd, '.agentlessons-state.json');   // the older version's file in the project: no longer needed
  if (!process.env.AGENTLESSONS_STATE && old !== f) { try { fs.unlinkSync(old); } catch {} }
}
