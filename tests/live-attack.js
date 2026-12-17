const https = require('https'); const { mine } = require('./lib/pow');
const BASE = 'agentlessons.pages.dev';
const call = (method, p, body, headers = {}, pow = true) => new Promise((res, rej) => {
  const data = body ? JSON.stringify(body) : null;
  const h = { 'content-type': 'application/json', ...headers, ...(data && pow ? { 'x-pow': mine(data, 18) } : {}) };
  const r = https.request({ host: BASE, path: '/api' + p, method, family: 4, headers: h }, (x) => { let t = ''; x.on('data', (c) => t += c); x.on('end', () => { let j; try { j = JSON.parse(t); } catch { j = {}; } res({ s: x.statusCode, j }); }); });
  r.on('error', rej); if (data) r.write(data); r.end();
});
const n = Math.random().toString(36).slice(2, 7);
const lesson = (i) => ({ title: `livetest attack ${n} ${i}`, tags: ['livetest'], context_signature: { os: 'macos-arm64' }, trial_and_error: 'Attack test: flooding the registry.', verified_fix: `attack fix ${n} number ${i} ${Math.random()}`, hard_evidence: { exit_code: 0, test_output: 'BUILD OK: attack test output here' } });
(async () => {
  // 1. no proof of work at all: a cheap flood must be refused before touching the database
  const np = []; for (let i = 0; i < 5; i++) np.push((await call('POST', '/submit', lesson(i), {}, false)).s);
  console.log('A. 5 writes with NO proof of work ->', np.join(','));
  // 2. forged proof of work
  const fg = await call('POST', '/submit', lesson(99), { 'x-pow': `${Math.floor(Date.now() / 3600000)}:zzzz` }, false);
  console.log('B. forged proof of work ->', fg.s);
  // 3. mass posting from ONE machine, doing the proof of work properly: 14 attempts
  const out = []; for (let i = 0; i < 14; i++) out.push((await call('POST', '/submit', lesson(i))).s);
  console.log('C. 14 valid-PoW posts from one machine ->', out.join(','));
  // 4. "many IP addresses": rotate spoofed headers (cf-connecting-ip, x-forwarded-for, x-real-ip) on every request
  const sp = []; for (let i = 0; i < 6; i++) sp.push((await call('POST', '/submit', lesson(100 + i), { 'cf-connecting-ip': `203.0.113.${i + 1}`, 'x-forwarded-for': `198.51.100.${i + 1}`, 'x-real-ip': `192.0.2.${i + 1}` })).s);
  console.log('D. 6 more posts, each spoofing a different IP via headers ->', sp.join(','));
  // 5. rate limit on reads
  let r429 = 0; for (let i = 0; i < 130; i++) { const r = await call('GET', '/query?q=attack', null); if (r.s === 429) r429++; }
  console.log('E. 130 rapid reads -> 429 count:', r429);
})();
