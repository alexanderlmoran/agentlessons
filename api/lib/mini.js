'use strict';
// Minimal Express-like router (use/get/post, req.query/body, res.status().json()) that runs on
// Cloudflare Workers/Pages (fetch) and Node (http). No dependencies, no http.createServer needed on Workers.
const MAX_BODY = 100 * 1024;

function createMini() {
  const mws = []; const routes = [];
  const app = {
    use(fn) { mws.push(fn); return app; },
    get(p, fn) { routes.push(['GET', p, fn]); return app; },
    post(p, fn) { routes.push(['POST', p, fn]); return app; },

    // in: { method, url, headers (lowercase keys), ip, body (string) }  out: { status, body }
    async handle({ method, url, headers, ip, body }) {
      const u = new URL(url, 'http://local');
      const route = routes.find((r) => r[0] === method && r[1] === u.pathname);
      if (!route) return { status: 404, body: { error: 'Not found' } };
      const req = { method, path: u.pathname, headers, query: Object.fromEntries(u.searchParams), body: {}, rawBody: body || '', socket: { remoteAddress: ip || 'unknown' } };
      if (method === 'POST') {
        if (Buffer.byteLength(body || '') > MAX_BODY) return { status: 413, body: { error: 'Body too large (max 100kb)' } };
        if ((body || '').trim()) { try { req.body = JSON.parse(body); } catch { return { status: 400, body: { error: 'Body is not valid JSON' } }; } }
      }
      const res = { code: 200, out: null, done: false,
        status(n) { this.code = n; return this; },
        json(o) { this.out = o; this.done = true; return this; } };
      try {
        for (const fn of [...mws, route[2]]) {
          let nexted = false; let err;
          await fn(req, res, (e) => { nexted = true; err = e; });
          if (err) throw err;
          if (res.done || !nexted && fn === route[2]) break;
        }
        return res.done ? { status: res.code, body: res.out } : { status: 500, body: { error: 'Internal server error' } };
      } catch (e) {
        console.error('Unhandled error:', e && e.message);
        return { status: 500, body: { error: 'Internal server error' } };
      }
    },

    // Node http server (local dev + tests)
    listen(port, cb) {
      const server = require('http').createServer((req, res) => {
        const chunks = []; let size = 0; let dead = false;
        req.on('data', (c) => { size += c.length; if (size <= MAX_BODY + 1024) chunks.push(c); else dead = true; });
        req.on('end', async () => {
          const r = await app.handle({ method: req.method, url: req.url, headers: req.headers, ip: req.socket.remoteAddress,
            body: dead ? 'x'.repeat(MAX_BODY + 1) : Buffer.concat(chunks).toString('utf8') });
          res.writeHead(r.status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(r.body));
        });
      });
      return server.listen(port, cb);
    },
  };
  return app;
}

// Web-standard fetch adapter (Cloudflare Workers / Pages)
function fetchHandler(app) {
  return async (request) => {
    const headers = {}; request.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
    const body = request.method === 'POST' ? await request.text() : '';
    const r = await app.handle({ method: request.method, url: request.url, headers, ip: headers['cf-connecting-ip'], body });
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  };
}

module.exports = { createMini, fetchHandler };
