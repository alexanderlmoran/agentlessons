#!/usr/bin/env node
// agentlessons-delete: same as `agentlessons delete` (list what you shared from this machine; delete one with --yes)
process.argv.splice(2, 0, 'delete');
await import('../agentlessons.mjs');
