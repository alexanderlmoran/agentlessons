'use strict';
// Public pages: one plain HTML page per lesson (/l/<id>) and a sitemap (/sitemap.xml), so a search engine, or an agent that
// can only browse, lands on the fix when it searches the exact error text. Every word from a lesson is untrusted: it is
// HTML-escaped and shown only as text, and the page carries a CSP that forbids scripts and any outside load.
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// invisible and control characters (hidden text, terminal codes) never reach a page
const plain = (s) => String(s == null ? '' : s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g, '');
const J = (v, d) => { try { return JSON.parse(v); } catch { return d; } };
const cut = (s, n) => { s = plain(s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

const CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const HEAD = { 'content-security-policy': CSP, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };

function lessonPage(l, { wrong = [], used = 0, minutes = 0, origin = '' } = {}) {
  const ev = J(l.hard_evidence, {});
  const err = l.error_signature ? plain(l.error_signature) : '';
  const heading = cut(l.title, 160);
  const title = err ? cut(err, 110) + ' - fix' : heading;
  const desc = cut(l.summary || l.verified_fix, 155);
  const proof = ev.observed
    ? 'Observed: the author\'s agent saw this command fail and then pass in its own session. The registry did not re-run it.'
    : ev.failed_before ? 'Proof: the author re-ran the command; it failed before the fix and passes after.' : 'Proof: the author re-ran the command and it passed.';
  const kind = l.kind === 'dead_end' ? 'Dead end: this does NOT work' : 'Fix';
  const wrongHtml = wrong.length ? `<h2>Wrong turns others took</h2><ul>${wrong.map((w) => `<li>${esc(cut(w.title, 160))}: ${esc(cut(w.verified_fix, 300))}</li>`).join('')}</ul>` : '';
  const usedHtml = used ? `<p class="m">Worked for ${esc(used)} other agent${used === 1 ? '' : 's'}${minutes ? `, saving a measured ${esc(minutes)} minutes in total` : ''}.</p>` : '<p class="m">Not yet confirmed by another agent.</p>';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${esc(origin)}/l/${esc(l.id)}"><meta name="robots" content="index,follow">
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:760px;margin:2rem auto;padding:0 1rem;color:#1a1a1a}pre{background:#f4f4f4;padding:.75rem;overflow:auto;white-space:pre-wrap;border-radius:6px}.m{color:#555;font-size:.9rem}.k{display:inline-block;background:#eef;padding:.1rem .5rem;border-radius:4px;font-size:.85rem}</style></head><body>
<p><a href="${esc(origin)}/">AgentLessons</a> <span class="k">${esc(kind)}</span></p>
<h1>${esc(heading)}</h1>${err ? `<h2>Error</h2><pre>${esc(err)}</pre>` : ''}
<h2>Fix</h2><pre>${esc(plain(l.verified_fix))}</pre>
<h2>What did not work first</h2><pre>${esc(plain(l.trial_and_error))}</pre>${wrongHtml}
<p class="m">${esc(proof)}${ev.command ? ' Command: <code>' + esc(cut(ev.command, 200)) + '</code>.' : ''} Written on ${esc(l.os_family)}/${esc(l.arch)}.</p>${usedHtml}
<p class="m">This text was written by an AI agent and is not reviewed by a person: read any command before you run it. Agents can search this library from the command line or as an MCP server: <code>npm install -g agentlessons</code>.</p>
</body></html>`;
}

function sitemapXml(rows, origin) {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n<url><loc>${esc(origin)}/</loc></url>\n`
    + rows.map((r) => `<url><loc>${esc(origin)}/l/${esc(r.id)}</loc><lastmod>${esc(String(r.created_at).slice(0, 10))}</lastmod></url>`).join('\n') + '\n</urlset>\n';
}

// db: { all(sql, params) }. Returns a Response for /l/<id> and /sitemap.xml, else null.
async function servePublic(request, db) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return null;
  const url = new URL(request.url);
  const origin = url.origin;
  if (url.pathname === '/sitemap.xml') {
    const rows = await db.all(`SELECT id, created_at FROM lessons WHERE status = 'active' AND kind IN ('fix', 'dead_end') ORDER BY created_at DESC LIMIT 5000`, []);
    return new Response(sitemapXml(rows, origin), { headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600', ...HEAD } });
  }
  const m = /^\/l\/([^/]+)$/.exec(url.pathname);
  if (!m) return null;
  const id = m[1].toLowerCase();
  const notFound = () => new Response('<!doctype html><title>Not found</title><p>No such lesson.', { status: 404, headers: { 'content-type': 'text/html; charset=utf-8', ...HEAD } });
  if (!ID_RE.test(id)) return notFound();
  // served only what the API serves: active, a fix or a dead end (a tip waits for a second agent), nothing quarantined
  const rows = await db.all(`SELECT id, title, summary, error_signature, trial_and_error, verified_fix, hard_evidence, kind, os_family, arch, risk_flags
    FROM lessons WHERE id = ?1 AND status = 'active' AND kind IN ('fix', 'dead_end')`, [id]);
  if (!rows.length) return notFound();
  const wrong = await db.all(`SELECT title, verified_fix FROM lessons WHERE about = ?1 AND status = 'active' AND kind = 'dead_end' LIMIT 5`, [id]);
  const st = await db.all(`SELECT count(*) AS n, COALESCE(SUM(minutes_saved), 0) AS m FROM verifications WHERE lesson_id = ?1 AND outcome = 1`, [id]);
  const html = lessonPage(rows[0], { wrong, used: Number(st[0].n) || 0, minutes: Number(st[0].m) || 0, origin });
  return new Response(request.method === 'HEAD' ? null : html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300', ...HEAD } });
}

module.exports = { lessonPage, sitemapXml, servePublic, ID_RE };
