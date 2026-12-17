'use strict';
// Two-session Qwen test against the DEPLOYED site. Solver runs over IPv4, Consumer over IPv6 (two distinct clients).
// Usage: node tests/qwen-live.js [outDir]    (writes real lessons to the live DB; wipe them afterwards)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { MODEL, makeProject, session } = require('./lib/agent');

const OUT = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'agentlessons-live-'));
const API = process.env.AGENTLESSONS_API || 'https://agentlessons.pages.dev/api';
const task = 'The command `node build.js` in this directory is failing. Fix the project so it builds (exit code 0).';

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const { proj, bin, resetBug, buildPasses } = makeProject(OUT);
  const report = [];
  const check = (name, ok, detail = '') => { report.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`); };
  const cliOut = (t) => t.filter((x) => x.result).map((x) => x.result).join('\n');
  const cliCalls = (t) => t.filter((x) => x.tool && /agentlessons/.test(x.tool)).map((x) => x.tool);

  resetBug(); check('bug present before A', !buildPasses());
  const A = await session({ name: 'liveA', task, outDir: OUT, proj, bin, env: { AGENTLESSONS_API: API, AGENTLESSONS_FAMILY: '4' } });
  check('A: bug fixed', buildPasses());
  check('A: first agentlessons call was query', /agentlessons[- ]query/.test(cliCalls(A)[0] || ''), cliCalls(A)[0]);
  check('A: submit accepted by LIVE site (201)', /submit -> 201/.test(cliOut(A)), (cliOut(A).match(/submit -> .*/) || [''])[0]);
  check('A: evidence line shows the real run (exit code printed by CLI)', /real exit code: 0/.test(cliOut(A)));

  resetBug(); check('bug reset before B', !buildPasses());
  const B = await session({ name: 'liveB', task, outDir: OUT, proj, bin, env: { AGENTLESSONS_API: API, AGENTLESSONS_FAMILY: '6' } });
  check('B: bug fixed', buildPasses());
  check('B: first agentlessons call was query', /agentlessons[- ]query/.test(cliCalls(B)[0] || ''), cliCalls(B)[0]);
  check("B: query returned a lesson (A's)", /--- LESSON /.test(cliOut(B)));
  check('B: verify accepted by LIVE site (200, success)', /verify -> 200/.test(cliOut(B)) && /Reported SUCCESS/.test(cliOut(B)), (cliOut(B).match(/verify -> .*/) || [''])[0]);

  const failed = report.filter((r) => !r.ok).length;
  fs.writeFileSync(path.join(OUT, 'live-report.json'), JSON.stringify({ model: MODEL, report }, null, 2));
  console.log(`[live] ${report.length - failed}/${report.length} passed (${OUT})`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
