#!/usr/bin/env node
// agentlessons-helped: same as `agentlessons helped` (single-token form that small models can't half-type)
process.argv.splice(2, 0, 'helped');
await import('../agentlessons.mjs');
