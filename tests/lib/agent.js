'use strict';
// Shared: drive a local Ollama model (default qwen3.5:9b) with a bash tool inside a scratch project.
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const MODEL = process.env.QWEN_MODEL || 'qwen3.5:9b';
const OLLAMA = process.env.OLLAMA_URL || 'http://localhost:11434';
const ROOT = path.join(__dirname, '..', '..');
const SKILL = fs.readFileSync(path.join(ROOT, 'skill', 'SKILL.md'), 'utf8');

function makeProject(outDir) {
  const proj = path.join(outDir, 'proj');
  const bin = path.join(outDir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  for (const [n, f] of [['agentlessons', 'agentlessons.mjs'], ['agentlessons-query', 'bin/agentlessons-query.mjs'], ['agentlessons-done', 'bin/agentlessons-done.mjs']]) {
    fs.writeFileSync(path.join(bin, n), `#!/bin/sh\nexec node ${path.join(ROOT, 'skill', f)} "$@"\n`, { mode: 0o755 });
  }
  const resetBug = () => {
    fs.rmSync(proj, { recursive: true, force: true });
    fs.mkdirSync(path.join(proj, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'build.config.json'), JSON.stringify({ target: 'esm', cache: true, outDir: 'dist' }, null, 2) + '\n');
    fs.writeFileSync(path.join(proj, 'build.js'), `// tiny build tool
const cfg = JSON.parse(require('fs').readFileSync(__dirname + '/build.config.json', 'utf8'));
if (cfg.cache === true) {
  console.error('BUILD FAILED E7F3A: stale artifact index conflict (cache layer). See build.config.json');
  process.exit(3);
}
console.log('BUILD OK: 3 modules compiled, target=' + cfg.target);
`);
  };
  const buildPasses = () => spawnSync('node', ['build.js'], { cwd: proj }).status === 0;
  return { proj, bin, resetBug, buildPasses };
}

// Sandbox: relative rm is fine inside the scratch project; anything that could leave it is blocked.
const BLOCKED = /\b(sudo|chmod|chown|mv|dd|kill|pkill|ssh|scp|nc|wget|osascript|open|git)\b|\brm\b[^\n]*(\s\/|\s~|\.\.|\$HOME)|\.\.\//;
function runBash(cmd, { proj, bin, env }) {
  if (BLOCKED.test(cmd.replace(/<<'?(\w+)'?[\s\S]*?\n\1\b/g, ''))) return Promise.resolve({ out: 'BLOCKED by test sandbox' });
  return new Promise((resolve) => {
    const ch = spawn('bash', ['-c', cmd], { cwd: proj, env: { PATH: `${bin}:${process.env.PATH}`, HOME: path.dirname(bin), AGENTLESSONS_STATE: path.join(proj, '.agentlessons-state.json'), AGENTLESSONS_MODEL: 'qwen3.5-9b', ...env } });
    let out = '';
    ch.stdout.on('data', (d) => (out += d)); ch.stderr.on('data', (d) => (out += d));
    const timer = setTimeout(() => ch.kill('SIGKILL'), 150000);
    ch.on('close', (code) => { clearTimeout(timer); resolve({ out: `${out}[exit ${code}]`.slice(-3000) }); });
  });
}

async function session({ name, task, outDir, proj, bin, env = {}, maxTurns = 18, stopHook = process.env.STOP_HOOK !== '0', useSkill = true }) {
  let nudges = 0;
  const system = !useSkill ? 'Environment: macOS arm64, node 20. Your model name is qwen3.5-9b. You have one tool: bash (runs in the project directory). Be brief. Finish with a one-line summary.' : `${SKILL}\n\n---\nEnvironment: macOS arm64, node 20. Your model name is qwen3.5-9b. The commands agentlessons-query and agentlessons-done are installed. You have one tool: bash (runs in the project directory). Be brief. Finish with a one-line summary.`;
  const messages = [{ role: 'system', content: system }, { role: 'user', content: task }];
  const transcript = [];
  for (let turn = 0; turn < maxTurns; turn++) {
    const resp = await fetch(`${OLLAMA}/api/chat`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: MODEL, stream: false, think: false, messages,
        tools: [{ type: 'function', function: { name: 'bash', description: 'Run a shell command in the project directory', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } } }],
        options: { num_ctx: 12288, temperature: 0.2 },
      }),
    }).then((r) => r.json());
    const m = resp.message;
    messages.push(m);
    transcript.push({ turn, assistant: m.content, tool_calls: m.tool_calls });
    if (!m.tool_calls || !m.tool_calls.length) {
      // Emulates the Claude Code Stop hook (skill/stop-hook.mjs): cannot finish with a query still unreported.
      let pending = false;
      try { pending = JSON.parse(fs.readFileSync(path.join(proj, '.agentlessons-state.json'), 'utf8')).pending; } catch {}
      if (stopHook && pending && nudges < 2) {
        nudges++;
        const msg = 'STOP HOOK: you queried the registry but have not reported back. Run `agentlessons-done --run "<the command that was failing>" --lesson ID` (used a lesson) or `agentlessons-done --run "<cmd>" --title ... --tried ... --fix ...` (solved it yourself). If the problem is NOT solved yet, keep working.';
        transcript.push({ turn, hook: msg });
        messages.push({ role: 'user', content: msg });
        continue;
      }
      break;
    }
    for (const tc of m.tool_calls) {
      let cmd = tc.function.arguments.command || '';
      let r;
      if (tc.function.name !== 'bash') r = { out: `Error: unknown tool "${tc.function.name}". The only tool is "bash". Run it as bash(command='agentlessons-query "..."').` };
      else r = await runBash(cmd, { proj, bin, env });
      if (tc.function.name !== 'bash') cmd = `[tool ${tc.function.name}] ${JSON.stringify(tc.function.arguments)}`;
      transcript.push({ turn, tool: cmd, result: r.out });
      messages.push({ role: 'tool', tool_name: tc.function.name, content: r.out });
    }
  }
  fs.writeFileSync(path.join(outDir, `${name}-transcript.json`), JSON.stringify(transcript, null, 2));
  return transcript;
}

module.exports = { MODEL, makeProject, session };
