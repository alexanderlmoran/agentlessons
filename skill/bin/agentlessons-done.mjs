#!/usr/bin/env node
// agentlessons-done: same as `agentlessons done` (single-token form that small models can't half-type)
process.argv.splice(2, 0, 'done');
await import('../agentlessons.mjs');
