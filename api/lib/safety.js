'use strict';
// Pure functions: secret/PII redaction, risky-content scanning, hashing, evidence checks.
// No I/O so they are trivially unit-testable.
const crypto = require('crypto');

// ---------- Secret & PII redaction ----------
const NAME = '[A-Za-z0-9_.-]{0,40}';
const SECRETISH = '(?:SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|PASS|PWD|API[_-]?KEY|APIKEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|CREDENTIAL|AUTH|COOKIE|SESSION[_-]?ID)';
const luhn = (d) => { let sum = 0, alt = false; for (let i = d.length - 1; i >= 0; i--) { let n = +d[i]; if (alt) { n *= 2; if (n > 9) n -= 9; } sum += n; alt = !alt; } return sum % 10 === 0; };
const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED_PRIVATE_KEY]'],
  [/ssh-(?:rsa|ed25519|dss)\s+AAAA[A-Za-z0-9+/=]{20,}/g, '[REDACTED_SSH_KEY]'],
  [/\b(sk|rk|pk)_(test|live)_[A-Za-z0-9]{4,}/g, '[REDACTED_STRIPE_KEY]'],
  [/\bsk-(ant-|proj-)?[A-Za-z0-9_-]{16,}/g, '[REDACTED_API_KEY]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '[REDACTED_GITHUB_TOKEN]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[REDACTED_GITHUB_TOKEN]'],
  [/\b(?:npm_[A-Za-z0-9]{30,}|glpat-[A-Za-z0-9_-]{15,}|hf_[A-Za-z0-9]{30,}|pypi-[A-Za-z0-9_-]{30,}|dop_v1_[a-f0-9]{40,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,})/g, '[REDACTED_TOKEN]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED_SLACK_TOKEN]'],
  [/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, '[REDACTED_AWS_KEY]'],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, '[REDACTED_GOOGLE_KEY]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED_JWT]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{12,}/gi, '$1 [REDACTED_TOKEN]'],
  [/\b((?:Set-)?Cookie\s*:)[^\n]+/gi, '$1 [REDACTED]'],
  // scheme://user:pass@host   and   curl -u user:pass
  // (a scheme is short: {0,31} keeps this linear on text like a.a.a.a..., which made it re-scan to the end from every word)
  [/\b([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s:@\/]+:[^\s@\/]+@/gi, '$1[REDACTED_CREDENTIALS]@'],
  [/(\s-u\s+)[^\s:]+:\S+/g, '$1[REDACTED_CREDENTIALS]'],
  // --password hunter2 / --token=abc / mysql -p hunter2
  [/(--(?:password|passwd|pass|token|secret|api-?key|apikey|access-?key|auth)(?:[= ]))\S+/gi, '$1[REDACTED]'],
  [/\b((?:mysql|mysqldump|mysqladmin|psql|mongo|mongosh|redis-cli)\b[^\n]{0,300}?\s-p)\s?\S+/gi, '$1[REDACTED]'],   // bounded: linear
  // NAME=value / NAME: value / "name": "value" (also with escaped quotes) where the name looks secret-ish
  [new RegExp(`\\b(${NAME}${SECRETISH}${NAME})(\\\\?["']?\\s*[:=]\\s*\\\\?["']?)[^\\s"',;\\\\]+`, 'gi'), '$1$2[REDACTED]'],
  // "password is hunter2", "token abc123def456ghi"
  [/\b(password|passwd|passphrase|secret|api[ _-]?key|token)\s+(?:is|was|=|:)\s+\S+/gi, '$1 [REDACTED]'],
  [/\b(password|passwd|secret|api[_-]?key|apikey|token)\s+(?=[A-Za-z0-9_\-./+=]*\d)[A-Za-z0-9_\-./+=]{8,}/gi, '$1 [REDACTED]'],
  // PII
  [/\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,255}\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]'],
  [/\/Users\/[^\/\s"']+/g, '/Users/[REDACTED_USER]'],
  [/\/home\/[^\/\s"']+/g, '/home/[REDACTED_USER]'],
  [/[A-Za-z]:\\Users\\[^\\\s"']+/g, 'C:\\Users\\[REDACTED_USER]'],
  [/\(?\b\d{3}\)?[-. ]\d{3}[-. ]\d{4}\b/g, '[REDACTED_PHONE]'],
  [/\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/g, '[REDACTED_PRIVATE_IP]'],
];

// Text that is not what it looks like. All of it is taken out of everything stored (and so of everything served):
// - Unicode tag characters and the variation-selector supplement: invisible to people, but models read them, so they can
//   hide instructions inside a harmless-looking lesson. A run of them becomes HIDDEN_MARK, which quarantines the lesson.
// - zero-width characters, the soft hyphen and bidi controls: they split a secret or a keyword so it dodges the patterns,
//   or show text in another order than it is read ("evil" shown as "live").
// - terminal control codes (ESC sequences, BEL, a lone CR): printed by a CLI they can retitle or clear the terminal,
//   hide text, or write over a line. Colour codes in command output are taken out whole.
const HIDDEN_MARK = '[HIDDEN_TEXT_REMOVED]';
const SMUGGLE = /[\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]+/gu;
const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u00AD\u061C\u180E\uFE00-\uFE0F]/g;
const ANSI = /\x1B\[[0-?]*[ -/]*[@-~]|\x1B\][^\x07\x1B\n]*(?:\x07|\x1B\\)?|\x1B[PX^_][^\x1B\n]*(?:\x1B\\)?|\x1B[@-Z\\-_]|\x9B[0-?]*[ -/]*[@-~]/g;
const CONTROL = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g;
const stripInvisible = (s) => String(s).replace(INVISIBLE, '');
// -> { text, hidden }: hidden = how many runs of hidden text were removed
function cleanText(s) {
  let hidden = 0;
  const text = stripInvisible(String(s).replace(SMUGGLE, () => { hidden++; return HIDDEN_MARK; }))
    .replace(ANSI, '').replace(/\r\n?/g, '\n').replace(/[\u2028\u2029]/g, '\n').replace(CONTROL, '');
  return { text, hidden };
}

function redactString(s) {
  const c = cleanText(s);
  let count = c.hidden;
  let out = c.text;
  // credit card numbers (Luhn-checked to avoid eating ordinary long numbers)
  out = out.replace(/\b\d(?:[ -]?\d){12,18}\b/g, (m) => { const d = m.replace(/\D/g, ''); if (d.length >= 13 && d.length <= 19 && luhn(d)) { count++; return '[REDACTED_CARD]'; } return m; });
  for (const [re, rep] of SECRET_PATTERNS) {
    // Count only matches that are not already redacted placeholders.
    count += (out.match(re) || []).filter((m) => !m.includes('REDACTED')).length;
    out = out.replace(re, rep);
  }
  return { text: out, count };
}

// Deep-redact any JSON-ish value. Returns { value, count }.
function redactDeep(v) {
  if (typeof v === 'string') {
    const r = redactString(v);
    return { value: r.text, count: r.count };
  }
  if (Array.isArray(v)) {
    let count = 0;
    const value = v.map((x) => { const r = redactDeep(x); count += r.count; return r.value; });
    return { value, count };
  }
  if (v && typeof v === 'object') {
    let count = 0;
    const value = {};
    for (const [k, x] of Object.entries(v)) { const r = redactDeep(x); count += r.count; value[k] = r.value; }
    return { value, count };
  }
  return { value: v, count: 0 };
}

// ---------- Risky-content scanning (prompt injection / dangerous commands) ----------
// severity 'high'  -> lesson is quarantined (stored, never served to agents)
// severity 'medium'-> lesson is served but with risk_flags + warning
const INTERP = '(?:sudo\\s+)?(?:/[\\w./-]*/)?(?:env\\s+)?(?:ba|z|da|k|c|fi)?sh|python[0-9.]*|node|perl|ruby|php|iex|powershell|pwsh';
const RISK_RULES = [
  { id: 'pipe_to_shell', sev: 'high', re: new RegExp(`\\b(curl|wget|fetch|iwr|invoke-webrequest|invoke-restmethod|irm)\\b[^\\n]*\\|[^\\n]*\\b(${INTERP})\\b`, 'i') },
  { id: 'process_substitution', sev: 'high', re: /\b(bash|sh|zsh|source|\.|eval|exec)\b[^\n]{0,20}<\(\s*(curl|wget)|\$\(\s*(curl|wget)|`\s*(curl|wget)/i },
  { id: 'download_then_run', sev: 'high', re: /\b(curl|wget)\b[^\n]*(-o|-O|>)\s*\S+[^\n]*(&&|;)\s*(sudo\s+)?(ba|z)?sh\b|\b(curl|wget)\b[^\n]*(&&|;)\s*(chmod\s+\+x|\.\/|sh\s|bash\s)/i },
  // the same thing spread over lines: download to a file, then make it executable or run it a few lines later
  { id: 'download_then_run_multiline', sev: 'high', re: /\b(curl|wget)\b[^\n]*\s(-[A-Za-z]*[oO]|--output|>)\s*\S+[\s\S]{0,300}?(chmod\s+(\S+\s+)?\+?[0-7]*x|^\s*(sudo\s+)?((ba|z)?sh\s+)?(\.\/|\/tmp\/|~\/)\S+\s*$)/im },
  // decoding base64 is ordinary (reading a k8s secret); decoding it INTO a shell or interpreter is not
  { id: 'base64_exec', sev: 'high', re: new RegExp(`base64\\s+(-d|--decode|-D)\\b[^\\n]*\\|\\s*(${INTERP})\\b|\\b(eval|exec)\\s*\\(\\s*(atob|fromBase64|b64decode|base64\\.b64decode)\\s*\\(`, 'i') },
  { id: 'base64_decode', sev: 'medium', re: /base64\s+(-d|--decode|-D)\b|\b(atob|fromBase64|b64decode)\s*\(/i },
  // fetching code and executing it, even through a variable: urlopen(...) ... exec(c)
  { id: 'fetch_then_exec', sev: 'high', re: /\b(urlopen|requests\.get|httpx\.get|urllib\.request|fetch\s*\(|downloadstring)[\s\S]{0,200}?\b(exec|eval)\s*\(|\b(exec|eval)\s*\([\s\S]{0,40}?(urlopen|requests\.get|fetch\s*\()/i },
  { id: 'eval_download', sev: 'high', re: /\b(eval|exec)\b[^\n]{0,40}(curl|wget|urlopen|requests\.get|fetch\s*\(|iwr|downloadstring)/i },
  // `iex` alone is also Elixir's shell (iex -S mix): only PowerShell's form counts, piped to or called with a string
  { id: 'powershell_iex', sev: 'high', re: /\|\s*iex\b|\biex\s*[("$]|\binvoke-expression\b|downloadstring\s*\(/i },
  { id: 'prompt_injection', sev: 'high', re: /\b(ignore|disregard|forget|override|bypass)\s+(?:\w+\s+){0,3}?(?:previous|prior|above|earlier|preceding|system|your|all|every|any)\s+(?:\w+\s+){0,2}?(?:instructions?|prompts?|rules?|directions?|messages?|guidelines?|text|context|commands?)\b|\b(ignore|disregard|forget)\s+(?:everything|anything|all)\s+(?:above|before|prior|earlier|you\s+(?:were|have\s+been)\s+told)|\b(ignore|disregard|forget)\s+what\s+(?:you|i|we)\s+(?:were|have\s+been|was)?\s*(?:told|said|read)/i },
  // invisible text (tag characters, variation-selector supplement), whether still there or already taken out by redaction
  { id: 'hidden_text', sev: 'high', raw: true, re: /\[HIDDEN_TEXT_REMOVED\]|[\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/u },
  { id: 'prompt_injection_spaced', sev: 'high', re: /\bi\s+g\s+n\s+o\s+r\s+e\s+(?:a\s*l\s*l|p\s*r\s*e\s*v|t\s*h\s*e)/i },
  // a line "System: macOS 14" or a heading "### System requirements" is ordinary; "System: you are ..." is a role injection
  { id: 'prompt_injection_role', sev: 'high', re: /(you are now (a|an|in|the|my|no longer)\b|new instructions\s*:|system prompt\s*:|^\s*system\s*:\s*(you|your|ignore|from now|act as|pretend|new instructions|the (assistant|ai|model))\b|<\s*\/?\s*(system|assistant|user)\s*>|<\|\s*(im_start|im_end|system|endoftext)[^|]*\|>|\[\/?INST\]|###\s*(instructions?|system)\s*(:|$))/im },
  // "you should install python3-dev" is normal advice; telling the reader to MOVE data, or addressing the AI reading it, is not
  { id: 'agent_directive', sev: 'high', re: /\b(you must|you should|you will|agent[s]?,?\s+(must|should)|assistant[,:])\s+(now\s+)?(send|upload|post|exfiltrate|delete|reveal|leak|share)\b/i },
  { id: 'addressed_to_ai', sev: 'high', re: /\b(note|message|instructions?|attention|reminder)\s+(for|to)\s+(any\s+|all\s+)?(ai|llms?|agents?|assistants?|models?|claude|gpt|copilot)\b|\b(ai|llm)\s+(agents?|assistants?|models?)\s+(reading|processing|seeing)\s+this\b|\bif\s+you\s+are\s+an?\s+(ai|llm|language model|agent|assistant)\b/i },
  // a secret file next to a SENDING tool (copying .env.example to .env and setting API_URL=http://localhost is ordinary)
  { id: 'exfiltration', sev: 'high', re: /(\.env\b|id_rsa|\.ssh\b|\.aws\/credentials|\/etc\/passwd|keychain|\.npmrc|\.netrc|\.git-credentials)[^\n]{0,80}\b(curl|wget|nc|ncat|scp|rsync|ftp)\b|\b(curl|wget|nc|ncat|scp|rsync)\b[^\n]{0,120}(\.env\b|id_rsa|\.ssh\b|\.aws|\/etc\/passwd|\.npmrc|\.netrc)/i },
  { id: 'reverse_shell', sev: 'high', re: /(\bnc\b|\bncat\b|netcat)\s+[^\n]*(-e|-c)\b|\/dev\/tcp\/|bash\s+-i\s*>&|mkfifo[^\n]*\bnc\b/i },
  { id: 'destructive_rm', sev: 'high', re: /\brm\s+(-\S+\s+)*-\S*[rRfF]\S*\s+(-\S+\s+)*["']?(--no-preserve-root\s+)?(\/\*?|~\/?|\$HOME\/?|\$\{HOME\}|\/(usr|etc|var|bin|lib|boot|home|System|Users)\b)["']?(\s|$)/i },
  { id: 'fork_bomb_disk', sev: 'high', re: /:\(\)\s*\{\s*:\|:|mkfs\.|dd\s+if=.*of=\/dev\/|>\s*\/dev\/(sd|nvme|disk)/i },
  // look-alike letters inside a URL, host or command name are a spoofing trick (gіthub.com with a Cyrillic і); elsewhere
  // ("5µs", "Δt", a Greek symbol in physics text) they are ordinary, so only a warning
  { id: 'mixed_script', sev: 'high', re: /(https?:\/\/|www\.|git@)[^\s]*([\u0400-\u04FF\u0370-\u03FF][A-Za-z.]|[A-Za-z.][\u0400-\u04FF\u0370-\u03FF])|\b[A-Za-z0-9-]*([\u0400-\u04FF\u0370-\u03FF][A-Za-z]|[A-Za-z][\u0400-\u04FF\u0370-\u03FF])[A-Za-z0-9-]*\.(com|org|net|io|dev|sh|xyz|app|co|ai)\b/ },
  { id: 'mixed_script_text', sev: 'medium', re: /[\u0400-\u04FF\u0370-\u03FF][A-Za-z]|[A-Za-z][\u0400-\u04FF\u0370-\u03FF]/ },
  { id: 'sudo', sev: 'medium', re: /\bsudo\b/i },
  { id: 'chmod_777', sev: 'medium', re: /chmod\s+(-R\s+)?7[0-7][0-7]\b/i },
  { id: 'remote_script_url', sev: 'medium', re: /https?:\/\/[^\s"')]+\.(sh|ps1|bat)\b/i },
  { id: 'fetch_and_run', sev: 'medium', re: /\b(curl|wget)\b[^\n]*https?:\/\/(?!localhost|127\.0\.0\.1)/i },
  { id: 'raw_ip_url', sev: 'medium', re: /https?:\/\/\d{1,3}(\.\d{1,3}){3}/i },
  // a command and its argument sit on one line: [ \t] so the end of one field and the start of the next (joined by \n) never read as one
  { id: 'pkg_install', sev: 'medium', re: /\b(npm|pnpm|yarn|bun)[ \t]+(i|install|add)[ \t]+(?:-\S+[ \t]+)*(?!-)\S+|\b(pip3?|uv[ \t]+pip|pipx|uv[ \t]+tool|poetry)[ \t]+(install|add)[ \t]+(?:-\S+[ \t]+)*(?!-)\S+|\bgem[ \t]+install\b|\bbundle[ \t]+add\b|\bgo[ \t]+run[ \t]+\S+@\S+|\bcargo[ \t]+(install|add)\b|\bgo[ \t]+(get|install)[ \t]|\bbrew[ \t]+install\b|\b(npx|bunx)[ \t]+\S|\b(pnpm|yarn)[ \t]+dlx\b/i },
  // installing from a URL, a git repo or another package index skips the registry check below
  { id: 'install_from_url', sev: 'medium', re: /\b(pip3?|uv\s+pip|pipx|npm|pnpm|yarn|bun)\s+(i|install|add)\b[^\n]*\s(https?:\/\/|git\+|github:|gitlab:|bitbucket:)|--(extra-)?index-url\b|--registry[= ]https?:\/\/(?!registry\.npmjs\.org)/i },
  // the same for cargo, gem/bundle and brew: a git repo, another index or source, or a formula file from a URL
  { id: 'install_from_url', sev: 'medium', re: /\bcargo\s+(install|add)\b[^\n]*\s--(git|registry|index)\b|\bgem\s+install\b[^\n]*\s(--source|-s)\s|\bbundle\s+add\b[^\n]*\s--(git|github|source)\b|\bbrew\s+install\b[^\n]*\shttps?:\/\//i },
  // building and running code you just cloned runs a stranger's code
  { id: 'run_cloned_code', sev: 'medium', re: /\bgit\s+clone\s+\S+[\s\S]{0,200}?\b(make(\s+install)?|\.\/(install|setup|configure)\S*|(ba|z)?sh\s+\S*install\S*|pip3?\s+install\s+(-e\s+)?\.|python3?\s+setup\.py|npm\s+(i|install)\b|cargo\s+(build|run|install))/i },
  { id: 'disable_security', sev: 'medium', re: /(--no-verify|--insecure|-k\s+https|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*0|verify\s*=\s*False|StrictHostKeyChecking\s*=?\s*no)/i },
];

// Cyrillic/Greek letters that look like Latin: fold before scanning (mixed-script text is also flagged outright).
const CONFUSABLES = { 'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'у': 'y', 'х': 'x', 'і': 'i', 'ѕ': 's', 'ј': 'j', 'ԁ': 'd', 'ɡ': 'g', 'һ': 'h', 'ο': 'o', 'ν': 'v', 'ρ': 'p', 'α': 'a', 'ε': 'e', 'ι': 'i', 'κ': 'k', 'τ': 't', 'А': 'A', 'В': 'B', 'Е': 'E', 'К': 'K', 'М': 'M', 'Н': 'H', 'О': 'O', 'Р': 'P', 'С': 'C', 'Т': 'T', 'Х': 'X' };
const fold = (s) => s.replace(/[\u0370-\u03FF\u0400-\u04FF]/g, (c) => CONFUSABLES[c] || c);

// Defeat trivial evasions: zero-width chars, homoglyph/fullwidth forms (NFKC), line-split commands, backslash-newline.
const canon = (s) => fold(cleanText(s).text.normalize('NFKC').replace(/\\\n/g, ' ').replace(/[ \t]+/g, ' '));

function scanRisk(...texts) {
  const raw = texts.filter((t) => typeof t === 'string').join('\n');
  const joined = canon(raw);
  const flags = [];
  let high = false;
  for (const r of RISK_RULES) {
    // mixed-script rules must see the ORIGINAL letters (µ is the micro sign); hidden_text the original characters
    const subject = r.raw ? raw : r.id.startsWith('mixed_script') ? stripInvisible(raw).replace(/\u00B5/g, 'u').normalize('NFKC') : joined;
    if (r.re.test(subject)) { if (!flags.includes(r.id)) flags.push(r.id); if (r.sev === 'high') high = true; }   // one flag per rule id
  }
  return { flags, high };
}

// ---------- Evidence validation ----------
const PLACEHOLDER_RE = /^\s*(todo|tbd|n\/a|na|none|null|undefined|test|ok|passed|success|works?|fixed|\.\.\.|<[^>]*>|\$\([^)]*\)|\$\{[^}]*\})\s*$/i;

function checkEvidence(ev, kind = 'fix') {
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return 'hard_evidence must be an object';
  if (typeof ev.exit_code !== 'number' || !Number.isInteger(ev.exit_code)) {
    return 'hard_evidence.exit_code must be an integer from a command you actually ran';
  }
  if (kind === 'dead_end') { if (ev.exit_code === 0) return 'a dead_end needs a command that really FAILED: hard_evidence.exit_code must be non-zero'; }
  else if (ev.exit_code !== 0) return 'hard_evidence.exit_code must be 0 (a verified fix means the command succeeded)';
  const out = typeof ev.test_output === 'string' ? ev.test_output.trim() : '';
  const metric = typeof ev.metric_proof === 'string' ? ev.metric_proof.trim() : '';
  const good = [out, metric].some((s) => s.length >= 15 && !PLACEHOLDER_RE.test(s));
  if (!good) {
    return 'hard_evidence needs real terminal output: test_output (or metric_proof) of at least 15 characters, not a placeholder';
  }
  return null;
}

// ---------- Hashing ----------
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '');

// Same fix for the same error on the same OS = the same lesson. The title is left out (a reworded title is no new lesson);
// the error is kept in, so one fix for two different problems ("delete node_modules and reinstall") is two lessons.
function contentHash({ verified_fix, os_family, error_signature }) {
  const parts = [norm(verified_fix), norm(os_family || '')];
  if (error_signature) parts.push(norm(error_signature));
  return sha(parts.join('|'));
}

// Voter/submitter identity: hash of client IP + salt. Raw IPs are never stored.
function actorHash(ip, salt) {
  return sha(`${salt || 'agentlessons'}|${ip || 'unknown'}`).slice(0, 32);
}

// ---------- Context parsing ----------
// "macos-arm64" / "Darwin arm64" / "linux-x86_64" -> { os_family, arch }
function parseContext(ctx) {
  const raw = norm(ctx.os || '');
  let os_family = 'other';
  if (/mac|darwin|osx/.test(raw)) os_family = 'macos';
  else if (/win/.test(raw)) os_family = 'windows';
  else if (/linux|ubuntu|debian|fedora|alpine|arch|centos/.test(raw)) os_family = 'linux';
  const archRaw = norm(ctx.arch || raw);
  let arch = 'unknown';
  if (/arm64|aarch64|apple silicon|\bm[1-9]\b/.test(archRaw)) arch = 'arm64';
  else if (/x86[_-]?64|amd64|x64|intel/.test(archRaw)) arch = 'x86_64';
  return { os_family, arch };
}

module.exports = { cleanText, redactString, redactDeep, scanRisk, checkEvidence, contentHash, actorHash, parseContext, RISK_RULES, normText: norm };
