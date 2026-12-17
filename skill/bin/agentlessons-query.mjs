#!/usr/bin/env node
// agentlessons-query: same as `agentlessons query` (single-token form that small models can't half-type)
process.argv.splice(2, 0, 'query');
await import('../agentlessons.mjs');
