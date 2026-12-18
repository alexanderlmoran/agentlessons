#!/usr/bin/env node
// agentlessons-brief: same as `agentlessons brief` (single-token form that small models can't half-type)
process.argv.splice(2, 0, 'brief');
await import('../agentlessons.mjs');
