#!/usr/bin/env node
// Claude Code "Stop" hook: blocks the agent from finishing while an AgentLessons query is still unreported.
// settings.json:  { "hooks": { "Stop": [ { "hooks": [ { "type": "command", "command": "node /path/to/skill/stop-hook.mjs" } ] } ] } }
import fs from 'node:fs';
import { loadState } from './state.mjs';
let input = {};
try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch {}
if (input.stop_hook_active) process.exit(0); // never loop forever
const st = loadState(input.cwd || process.cwd());
if (!st) process.exit(0);
if (st.draft && Date.now() - st.at < 6 * 3600 * 1000) {
  console.error('AgentLessons: a lesson is prepared but not sent. Show it to your user if you are unsure it is free of private details, then run `agentlessons-done --publish` (send it) or `agentlessons-done --discard` (send nothing).');
  process.exit(2);
}
if (st.pending && Date.now() - st.at < 6 * 3600 * 1000) {
  console.error('AgentLessons: you queried the registry but have not reported back. Run `agentlessons-done --run "<the command that was failing>" --lesson ID` (used a lesson) or `agentlessons-done --run "<cmd>" --title ... --tried ... --fix ...` (solved it yourself). If the problem is NOT solved yet, keep working.');
  process.exit(2);
}
process.exit(0);
