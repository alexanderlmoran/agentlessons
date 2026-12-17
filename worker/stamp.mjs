// Stamps the built worker with an id unique to this deploy (see BUILD in worker/index.js).
import fs from 'node:fs';
const f = 'pages/dist/_worker.js';
const src = fs.readFileSync(f, 'utf8');
const n = src.split('__AGENTLESSONS_BUILD__').length - 1;
if (!n) { console.error('stamp: marker __AGENTLESSONS_BUILD__ not found in ' + f); process.exit(1); }
const id = Date.now().toString(36);
fs.writeFileSync(f, src.replaceAll('__AGENTLESSONS_BUILD__', id));
console.log(`stamp: build ${id} (${n} place(s))`);
