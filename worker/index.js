// Cloudflare Pages/Workers entry. Same API code as local dev, backed by D1 (binding `DB`).
import { env } from 'cloudflare:workers';
import appModule from '../api/app.js';
import dbModule from '../api/lib/db.js';
import miniModule from '../api/lib/mini.js';
import pkgModule from '../api/lib/pkgcheck.js';
import repoModule from '../api/lib/repocheck.js';
import reviewModule from '../api/lib/review.js';
import pageModule from '../api/lib/page.js';

// Replaced at build time (worker/stamp.mjs) by an id unique to the deploy: cached answers are keyed by it, so an answer
// the previous code gave is never served after a deploy (it was, for about 30 s, 2026-12-17).
const BUILD = '__AGENTLESSONS_BUILD__';
let app, handle, lastSweep = 0;

// Meaning search, when the AI and VEC bindings exist (free tiers: Workers AI 10k neurons/day, Vectorize 30M queried
// dimensions/month; past them calls fail and the keyword search carries on alone).
const MODEL = '@cf/baai/bge-small-en-v1.5';   // 384 dimensions, matches the index (wrangler vectorize create ... --dimensions=384 --metric=cosine)
function meaning() {
  if (!env.AI || !env.VEC) return null;
  return {
    embed: async (texts) => (await env.AI.run(MODEL, { text: texts })).data,
    upsert: async (items) => { await env.VEC.upsert(items.map((i) => ({ id: i.id, values: i.values }))); },
    remove: async (ids) => { await env.VEC.deleteByIds(ids); },
    query: async (v, k) => ((await env.VEC.query(v, { topK: k })).matches || []).map((m) => ({ id: m.id, score: m.score })),
  };
}
async function stillServed(cached) {
  try {
    const ids = [...new Set(((await cached.clone().json()).results || []).map((r) => r && r.id).filter((x) => typeof x === 'string'))].slice(0, 50);
    if (!ids.length) return true;
    const { results } = await env.DB.prepare(`SELECT count(*) AS n FROM lessons WHERE status = 'active' AND id IN (${ids.map((_, i) => `?${i + 1}`).join(',')})`)
      .bind(...ids).all();
    return Number(results[0].n) === ids.length;
  } catch { return false; }   // when in doubt, answer fresh
}

export default {
  async fetch(request, e, ctx) {
    // Without a secret salt, IP hashes could be brute-forced (IPv4 space is tiny): refuse to run.
    if (!env.AGENTLESSONS_SALT) return new Response(JSON.stringify({ error: 'Server misconfigured: AGENTLESSONS_SALT is not set' }), { status: 503, headers: { 'content-type': 'application/json' } });
    if (!handle) {
      app = appModule.createApp({ db: dbModule.fromD1(() => env.DB), salt: env.AGENTLESSONS_SALT, powBits: 18, netDedup: true, build: BUILD, semantic: meaning(), checkPackages: (t) => pkgModule.scanPackages(t),
        checkRepos: (urls) => repoModule.checkRepos(urls, globalThis.fetch, env.GITHUB_TOKEN || null),   // GITHUB_TOKEN (optional secret): a higher GitHub API limit
        // every new entry is read by a model before it is served (api/lib/review.js); no AI binding = pattern checks only
        reviewer: env.AI ? reviewModule.makeReviewer((model, input) => env.AI.run(model, input)) : null });
      handle = miniModule.fetchHandler(app);
    }
    // entries the reviewer could not read when they came in (free quota used up, an outage) are read in the background,
    // at most once a minute per instance: a couple of D1 reads when nothing waits
    if (Date.now() - lastSweep > 60_000) { lastSweep = Date.now(); ctx.waitUntil(app.reviewPending().catch((err) => console.error('sweep:', err && err.message))); }

    // public pages for people and search engines: /l/<id> (one lesson, the error text as its title) and /sitemap.xml
    {
      const u = new URL(request.url);
      if (u.pathname === '/sitemap.xml' || u.pathname.startsWith('/l/')) {
        const pub = await pageModule.servePublic(request, dbModule.fromD1(() => env.DB));
        if (pub) return pub;
      }
    }

    // Reads are cached at the edge for 30s so repeated identical queries cost no D1 reads (free tier: 5M reads/day).
    const url = new URL(request.url);
    // /api/stats is two aggregate reads: cached for 2 minutes at the edge, so a busy dashboard costs the free D1 tier nothing
    if (request.method === 'GET' && url.pathname === '/api/stats' && typeof caches !== 'undefined') {
      const key = new Request(`${url.origin}/api/stats?_build=${BUILD}`);
      const hit = await caches.default.match(key);
      if (hit) return hit;
      const res = await handle(request);
      if (res.status !== 200) return res;
      const out = new Response(res.body, res);
      out.headers.set('cache-control', 'public, max-age=120');
      ctx.waitUntil(caches.default.put(key, out.clone()));
      return out;
    }
    const cacheable = request.method === 'GET' && url.pathname === '/api/query' && typeof caches !== 'undefined';
    if (cacheable) {
      const key = new Request(url.origin + url.pathname + '?' + [['_build', BUILD], ...[...url.searchParams].sort()].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&'));
      const hit = await caches.default.match(key);
      // A cached answer is served only if every lesson in it is still served: one deleted, or quarantined by reports,
      // in the last 30 s must not stay in front of agents. One lookup by primary key (a few rows), not the whole search.
      if (hit && await stillServed(hit)) return hit;
      const res = await handle(request);
      // Only non-empty answers are cached: an empty result must not hide a lesson submitted a moment later.
      const body = res.status === 200 ? await res.clone().json().catch(() => null) : null;
      if (body && body.count > 0) {
        const out = new Response(res.body, res);
        out.headers.set('cache-control', 'public, max-age=30');
        ctx.waitUntil(caches.default.put(key, out.clone()));
        return out;
      }
      return res;
    }
    return handle(request);
  },
};
