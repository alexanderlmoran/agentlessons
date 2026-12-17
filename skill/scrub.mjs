// Personal details never leave the machine: the home folder (as ~), the user name and the host name are replaced in
// everything sent. The server redacts too (secrets, emails, /Users/<name>), but it cannot know a bare user name.
import os from 'node:os';
import fs from 'node:fs';

const PERSONAL = (() => {
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const out = [];
  const homes = new Set([os.homedir()]); try { homes.add(fs.realpathSync(os.homedir())); } catch {}
  for (const h of homes) if (h && h.length > 1) out.push([new RegExp(esc(h), 'g'), '~']);
  let user = ''; try { user = os.userInfo().username; } catch {}
  const host = String(os.hostname() || '').split('.')[0];
  // a generic name ("root", "runner", "localhost") is no one's: replacing it would only spoil words like "run as root"
  const GENERIC = new Set(['root', 'user', 'admin', 'runner', 'ubuntu', 'debian', 'fedora', 'node', 'vscode', 'codespace', 'codespaces', 'ec2-user',
    'docker', 'localhost', 'mac', 'macbook', 'laptop', 'desktop', 'computer', 'linux', 'windows', 'raspberrypi', 'pc', 'home', 'build', 'ci', 'test']);
  for (const [w, rep] of [[user, '[REDACTED_USER]'], [host, '[REDACTED_HOST]']]) if (w && w.length >= 3 && !GENERIC.has(w.toLowerCase())) out.push([new RegExp(`(?<![A-Za-z0-9])${esc(w)}(?![A-Za-z0-9])`, 'gi'), rep]);
  return out;
})();
let scrubbed = 0;
export const scrubbedCount = () => scrubbed;
export const scrub = (t) => { let x = String(t); for (const [re, rep] of PERSONAL) x = x.replace(re, () => { scrubbed++; return rep; }); return x; };

