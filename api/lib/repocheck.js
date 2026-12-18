'use strict';
// Repo check: a repo an agent recommends must exist (an AI that invents a repo name is the most common slop). For GitHub
// repos the public API also says how many stars it has, when it last changed, whether it is archived and its license:
// the signals a reader uses to judge a repo before taking code from it. Other hosts are not checked, and say so.
//   -> { url, checked: false }                         (not GitHub, or the API could not be reached: never blocks)
//   -> { url, checked: true, exists: false }           (no such repo, or a private one)
//   -> { url, checked: true, exists: true, full_name, stars, pushed_at, archived, license, description }
const GH = /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})(?:[/#?].*)?$/i;

function parseGithub(url) {
  const m = GH.exec(String(url || '').trim());
  if (!m) return null;
  const repo = m[2].replace(/\.git$/i, '');
  return repo ? { owner: m[1], repo } : null;
}

async function checkRepo(url, fetchFn = globalThis.fetch, token = null) {
  const gh = parseGithub(url);
  if (!gh) return { url, checked: false };
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctl && setTimeout(() => ctl.abort(), 3000);
  try {
    const r = await fetchFn(`https://api.github.com/repos/${gh.owner}/${gh.repo}`, { signal: ctl && ctl.signal,
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'agentlessons-repo-check', ...(token ? { authorization: `Bearer ${token}` } : {}) } });
    if (r.status === 404) return { url, checked: true, exists: false };
    if (!r.ok) return { url, checked: false };   // rate limit or outage: unchecked, not missing
    const j = await r.json();
    return { url, checked: true, exists: true, full_name: j.full_name, stars: j.stargazers_count, pushed_at: j.pushed_at, archived: !!j.archived,
      license: (j.license && j.license.spdx_id) || null, description: j.description ? String(j.description).slice(0, 200) : null };
  } catch { return { url, checked: false }; } finally { if (timer) clearTimeout(timer); }
}

// -> { [url]: result }  (at most 12 distinct URLs per call)
async function checkRepos(urls, fetchFn, token) {
  const uniq = [...new Set(urls.filter(Boolean))].slice(0, 12);
  const out = await Promise.all(uniq.map((u) => checkRepo(u, fetchFn, token)));
  return Object.fromEntries(out.map((x) => [x.url, x]));
}

module.exports = { parseGithub, checkRepo, checkRepos };
