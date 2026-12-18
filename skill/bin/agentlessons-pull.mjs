#!/usr/bin/env node
// agentlessons-pull <ID>: one full lesson (same as `agentlessons pull`)
process.argv.splice(2, 0, 'pull');
await import('../agentlessons.mjs');
