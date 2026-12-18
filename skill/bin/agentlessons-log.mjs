#!/usr/bin/env node
// agentlessons-log: same as `agentlessons log` (single-token form that small models can't half-type)
process.argv.splice(2, 0, 'log');
await import('../agentlessons.mjs');
