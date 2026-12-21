// Where the CLI keeps what the last query returned (so `done` can check the IDs, and the Stop hook can see an unreported
// query). One file per working folder, kept OUT of that folder (a file in the project could be committed by an agent's
// `git add -A`) and out of the shared temp folder (another user of the machine could plant or swap a file there). It lives
// in the user's own state folder: $XDG_STATE_HOME/agentlessons, else ~/.local/state/agentlessons (Windows:
// %LOCALAPPDATA%\agentlessons), made private (0700), and a symlink in its place is refused. AGENTLESSONS_STATE overrides
// the file (tests do).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export function stateDir() {
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) return path.join(process.env.LOCALAPPDATA, 'agentlessons');
  const base = process.env.XDG_STATE_HOME && path.isAbsolute(process.env.XDG_STATE_HOME) ? process.env.XDG_STATE_HOME : path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'agentlessons');
}

export function statePath(cwd = process.cwd()) {
  if (process.env.AGENTLESSONS_STATE) return process.env.AGENTLESSONS_STATE;
  let real = cwd; try { real = fs.realpathSync(cwd); } catch {}
  const key = crypto.createHash('sha256').update(real).digest('hex').slice(0, 16);
  return path.join(stateDir(), `state-${key}.json`);
}

// A path we read or write must be a plain file (or absent), never a symlink, and the folder must be ours and private.
const isLink = (p) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };
function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`refusing to use ${dir}: not a plain folder`);
  if (typeof process.getuid === 'function') {
    if (st.uid !== process.getuid()) throw new Error(`refusing to use ${dir}: it belongs to another user`);
    if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
  }
}

// Read the state; a file left in the project folder by an older version is still read once (and removed on the next save).
export function loadState(cwd = process.cwd()) {
  for (const f of [statePath(cwd), path.join(cwd, '.agentlessons-state.json')]) {
    if (isLink(f)) continue;
    try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
  }
  return null;
}

export function saveState(s, cwd = process.cwd()) {
  const f = statePath(cwd);
  if (!process.env.AGENTLESSONS_STATE) privateDir(path.dirname(f));
  else fs.mkdirSync(path.dirname(f), { recursive: true });
  if (isLink(f)) throw new Error(`refusing to write ${f}: it is a symlink`);
  // write a new file beside it, then rename over: a reader never sees half a file, and a planted link is replaced, not followed
  const tmp = `${f}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s), { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, f);
  const old = path.join(cwd, '.agentlessons-state.json');   // the older version's file in the project: no longer needed
  if (!process.env.AGENTLESSONS_STATE && old !== f && !isLink(old)) { try { fs.unlinkSync(old); } catch {} }
}

// Delete keys for what this user shared (one per lesson or project log, handed out once by the registry): one private file
// (0600) in the same private folder, or beside AGENTLESSONS_STATE when that is set. Lose it and the item can no longer
// be deleted by its author, so it is never removed except when the item is deleted.
export function keysPath() {
  return process.env.AGENTLESSONS_STATE ? path.join(path.dirname(process.env.AGENTLESSONS_STATE), 'delete-keys.json') : path.join(stateDir(), 'delete-keys.json');
}
export function loadKeys() {
  const f = keysPath();
  if (isLink(f)) return [];
  try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); return Array.isArray(j) ? j.filter((k) => k && typeof k.id === 'string' && typeof k.key === 'string') : []; }
  catch { return []; }
}
export function saveKeys(list) {
  const f = keysPath();
  if (!process.env.AGENTLESSONS_STATE) privateDir(path.dirname(f));
  else fs.mkdirSync(path.dirname(f), { recursive: true });
  if (isLink(f)) throw new Error(`refusing to write ${f}: it is a symlink`);
  const tmp = `${f}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 1), { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, f);
}

// The inbox: hard fixes found automatically in the user's own sessions (skill/capture.mjs), waiting for the user to read and
// publish or drop them. Same private folder and rules as the keys file. `seen` remembers what was published or dropped so
// it is never queued twice.
export function inboxPath() {
  return process.env.AGENTLESSONS_STATE ? path.join(path.dirname(process.env.AGENTLESSONS_STATE), 'inbox.json') : path.join(stateDir(), 'inbox.json');
}
export function loadInbox() {
  const f = inboxPath();
  if (isLink(f)) return { items: [], seen: [] };
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    return { items: Array.isArray(j.items) ? j.items.filter((x) => x && typeof x.id === 'string' && x.body && typeof x.body === 'object') : [],
      seen: Array.isArray(j.seen) ? j.seen.filter((x) => typeof x === 'string') : [] };
  } catch { return { items: [], seen: [] }; }
}
export function saveInbox(box) {
  const f = inboxPath();
  if (!process.env.AGENTLESSONS_STATE) privateDir(path.dirname(f));
  else fs.mkdirSync(path.dirname(f), { recursive: true });
  if (isLink(f)) throw new Error(`refusing to write ${f}: it is a symlink`);
  const tmp = `${f}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ items: box.items, seen: [...new Set(box.seen)].slice(-500) }, null, 1), { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, f);
}
