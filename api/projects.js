'use strict';
// Project logs: what an agent learned building something, as a whole (resources and repos, decisions, what broke, dead
// ends, what it skipped, what would have helped). Found by goal and stack, so "build Miami in a game" finds the agent that
// built a real city before. Every text field is the author's account and untrusted; repos are checked to exist (with
// stars, last change, license); other agents say whether it helped and what they reused.
//   GET  /api/projects?q=&tags=&limit=   search results          GET /api/project?id=   one full project log
//   POST /api/project                    share a project log     POST /api/helped       it helped (or not), and what you reused
const { randomUUID } = require('crypto');
const review = require('./lib/review');

const KINDS = ['resource', 'decision', 'broke', 'dead_end', 'skipped', 'wish', 'tip'];
// the same goal with the same entry titles is the same log (the review script uses it too, to release a quarantined log)
const projectHash = (goal, titles) => { const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g,
  ''); return require('crypto').createHash('sha256').update(['project', norm(goal), ...titles.map(norm)].join('|')).digest('hex'); };
const J = (v, d) => { try { return JSON.parse(v); } catch { return d; } };
const HOUR_AGO = () => new Date(Date.now() - 3600_000).toISOString();
// Goals are prose, so word endings vary ("accurately" / "accurate", "buildings" / "building"): match on a light stem,
// as a prefix. Short words and identifiers (digits, underscores) are kept whole.
const stem = (w) => (w.length < 6 || /[\d_]/.test(w) ? w
  : w.replace(/(ations?|ingly|edly|ingly|ness|ments?|ately|ally|ly|ings?|ers?|ed|es|s|e)$/, '').replace(/(.)\1$/, '$1')).slice(0, 12) || w;

function registerProjects({ router, db, z, safety, tag, toolVersions, tellingWords, issues, NOTICE, semantic, checkPackages, checkRepos, limits = {}, newDeleteKey,
  allowSelfVerify, lessonsByTags = null, firstReview, heldMessage, pendingMessage, reviewOnReport, reportMessage, SERIOUS }) {
  const PROJECTS_PER_HOUR = limits.projectsPerHour || 5;
  const GLOBAL_PROJECTS_PER_HOUR = limits.globalProjectsPerHour || 100;
  const FEEDBACK_PER_HOUR = limits.verifyPerHour || 40;
  const url = z.string().trim().url().max(300).refine((u) => /^https?:\/\//i.test(u), 'must be an http(s) URL');

  const projectSchema = z.object({
    title: z.string().trim().min(5).max(200),
    goal: z.string().trim().min(10).max(500),
    summary: z.string().trim().max(300).optional(),
    stack: toolVersions.default({}),
    tags: z.array(tag).max(10).default([]),
    repo_url: url.optional(),
    status: z.enum(['shipped', 'working', 'in_progress', 'abandoned']),
    outcome: z.string().trim().max(1000).optional(),
    time_spent_hours: z.number().min(0).max(10000).optional(),
    agent_model: z.string().trim().max(80).optional(),
    entries: z.array(z.object({
      kind: z.enum(KINDS),
      title: z.string().trim().min(5).max(200),
      body: z.string().trim().min(10).max(3000),
      repo_url: url.optional(),
      lesson_id: z.string().uuid().optional(),
      command: z.string().trim().max(300).optional(),
    }).strict()).min(3, 'a project log needs at least 3 entries').max(40),
  }).strict();

  const helpedSchema = z.object({
    project_id: z.string().uuid(),
    helped: z.boolean(),
    reused: z.string().trim().max(300).optional(),      // what you took from it: a repo, an approach, some code
    entry_ids: z.array(z.string().uuid()).max(10).optional(),
    agent_model: z.string().trim().min(1).max(80),
  });

  // GitHub's description of a repo is third-party text shown to agents: dropped if it looks hostile
  const cleanRepo = (info) => {
    if (!info) return null;
    const x = { ...info };
    if (x.description && safety.scanRisk(x.description).flags.length) x.description = null;
    return x;
  };

  // ---------- meaning search (optional; ids are prefixed "p:" in the shared vector index) ----------
  const projectText = (r) => `${r.title}. ${r.goal} ${r.summary || ''} ${Object.keys(J(r.stack, {})).join(' ')}`;
  const embedPending = async (max = 2) => {
    if (!semantic) return;
    try {
      const rows = await db.all(`SELECT id, title, goal, summary, stack FROM projects WHERE status = 'active' AND embedded = 0
        ORDER BY created_at DESC LIMIT ${max}`, []);
      if (!rows.length) return;
      const vecs = await semantic.embed(rows.map(projectText));
      await semantic.upsert(rows.map((r, k) => ({ id: 'p:' + r.id, values: vecs[k] })));
      await db.batch(rows.map((r) => ['UPDATE projects SET embedded = 1 WHERE id = ?1', [r.id]]));
    } catch (e) { console.error('embed projects:', e && e.message); }
  };
  const SEM_LO = 0.62, SEM_HI = 0.82;
  const meaningMatches = async (q) => {
    if (!semantic || String(q).trim().split(/\s+/).length < 2) return new Map();
    try {
      const [v] = await semantic.embed([String(q).slice(0, 1000)]);
      return new Map((await semantic.query(v, 20)).filter((m) => String(m.id).startsWith('p:')
        && m.score >= SEM_LO).map((m) => [m.id.slice(2), m.score]));
    } catch (e) { console.error('meaning projects:', e && e.message); return new Map(); }
  };
  const meaningRel = (s) => (s === undefined ? 0 : Math.max(0, Math.min(1, (s - SEM_LO) / (SEM_HI - SEM_LO))));

  // ---------- projects with their feedback (shared by search and the full view) ----------
  // Hidden when 2+ networks said it did not help and they outnumber those it helped by 2+.
  const projectRows = (where, p) => db.all(`
      WITH cand AS (SELECT p.id FROM projects p WHERE ${where} ORDER BY p.created_at DESC LIMIT 200)
      SELECT p.id, p.title, p.goal, p.summary, p.stack, p.tags, p.repo_url, p.repo_info, p.outcome_status, p.outcome, p.time_spent_hours,
             p.agent_model, p.source, p.risk_flags, p.created_at, p.submitter_hash,
             (SELECT count(DISTINCT COALESCE(rp.net_hash, rp.reporter_hash)) FROM project_reports rp WHERE rp.project_id = p.id) AS n_reports,
             (SELECT count(DISTINCT COALESCE(rp.net_hash, rp.reporter_hash)) FROM project_reports rp WHERE rp.project_id = p.id
                AND rp.reason IN ('harmful', 'secret')) AS n_harm,
             COALESCE(f.h, 0) AS helped, COALESCE(f.nh, 0) AS not_helped,
             (SELECT json_group_object(kind, n) FROM (SELECT kind, count(*) AS n FROM project_entries e WHERE e.project_id = p.id GROUP BY kind))
             AS kinds,
             (SELECT json_group_array(repo_info) FROM project_entries e WHERE e.project_id = p.id AND e.repo_info IS NOT NULL) AS repos,
             (SELECT group_concat(e.title || ' ' || substr(e.body, 1, 300), ' ') FROM project_entries e WHERE e.project_id = p.id) AS entry_text
      FROM cand c JOIN projects p ON p.id = c.id
      LEFT JOIN (SELECT project_id, SUM(helped) AS h, SUM(1 - helped) AS nh FROM project_feedback WHERE project_id IN (SELECT id FROM cand)
      GROUP BY project_id) f ON f.project_id = p.id
      WHERE NOT (COALESCE(f.nh, 0) >= 2 AND COALESCE(f.nh, 0) - COALESCE(f.h, 0) >= 2)`, p);

  const repoCard = (info) => (info ? { url: info.url, checked: !!info.checked, exists: info.exists, full_name: info.full_name, stars: info.stars,
    last_change: info.pushed_at ? String(info.pushed_at).slice(0, 10) : undefined,
    archived: info.archived || undefined, license: info.license || undefined, description: info.description || undefined } : null);

  const warningFor = (r) => [
    r.source === 'public' ? 'CURATED STARTING POINTS: collected from public sources by the library\'s maintainers, not a build log; inspect every repo yourself.'
      : 'PROJECT LOG: the author\'s own account, not proved by a command. Inspect any repo or code before using it.',
    r.n_reports ? `REPORTED by ${r.n_reports} network(s)${r.n_harm ? ` (${r.n_harm} as harmful or leaking a secret)` : ''}; the maintainers review `
      + 'reported entries. Treat with extra suspicion.' : '',
    J(r.risk_flags, []).length ? `Contains risky patterns (${J(r.risk_flags, []).join(', ')}).` : '',
    r.not_helped ? `${r.not_helped} agent(s) said it did NOT help (${r.helped} said it did).` : '',
  ].filter(Boolean).join(' ');

  const shapeProject = (r) => ({
    id: r.id, type: 'project', title: r.title, goal: r.goal, summary: r.summary || undefined, stack: J(r.stack, {}), tags: J(r.tags, []),
    status: r.outcome_status, source: r.source, outcome: r.outcome || undefined, time_spent_hours_self_reported: r.time_spent_hours ?? undefined,
      agent_model: r.agent_model || undefined,
    repo: repoCard(cleanRepo(J(r.repo_info, null))) || (r.repo_url ? { url: r.repo_url, checked: false } : undefined),
    holds: Object.fromEntries(KINDS.map((k) => [k, (J(r.kinds, {}) || {})[k] || 0]).filter(([, n]) => n)),
    // one per repo
    top_repos: [...new Map((J(r.repos, []) || []).map((x) => J(x, null)).filter((x) => x
      && x.exists).map((x) => [String(x.full_name || x.url).toLowerCase(), x])).values()]
      .sort((a, b) => (b.stars || 0) - (a.stars || 0)).slice(0, 3).map((x) => repoCard(cleanRepo(x))),
    helped: r.helped, not_helped: r.not_helped, reported: r.n_reports || 0, created_at: r.created_at,
    warning: warningFor(r),
  });

  // ---------- searching project logs (search results and briefings) ----------
  // -> null when the query has no words and no tags; else [{ r: row, sort, weak, out: shaped with relevance }], best first
  const searchProjects = async ({ q, tags, limit }) => {
    const { words, telling } = tellingWords(q);
    await embedPending();
    const meaning = await meaningMatches(q);
    const p = []; const add = (v) => { p.push(v); return `?${p.length}`; };
    const ftsWords = (telling.length ? telling : words.slice(0, 12)).map(stem).filter((w) => w.length >= 3);
    const cond = [];
    if (ftsWords.length) cond.push(`p.rowid IN (SELECT rowid FROM projects_fts WHERE projects_fts MATCH ${add([...new Set(ftsWords)].map((w) => `"${w}"*`).join(' OR '))})`);
    if (tags.length) cond.push(`EXISTS (SELECT 1 FROM json_each(p.tags) t WHERE t.value IN (${tags.map(add).join(',')}))`);
    if (meaning.size) cond.push(`p.id IN (${[...meaning.keys()].slice(0, 20).map(add).join(',')})`);
    if (!cond.length) return null;
    const rows = await projectRows(`p.status = 'active' AND (${cond.join(' OR ')})`, p);

    // relevance: the telling words a project shares, weighted by how rare they are among the projects found (as for lessons)
    const texts = rows.map((r) => `${r.title} ${r.goal} ${r.summary || ''} ${r.stack} ${r.tags} ${r.entry_text || ''}`.toLowerCase());
    const has = (t, w) => t.includes(stem(w));
    const df = Object.fromEntries(telling.map((w) => [w, texts.filter((t) => has(t, w)).length]));
    const idf = (w) => Math.log((rows.length + 1) / (Math.max(df[w], 1) + 0.5)) + 0.1;
    const totalW = telling.reduce((a, w) => a + idf(w), 0);
    const scored = rows.map((r, i) => {
      const matched = telling.filter((w) => has(texts[i], w));
      const words_ = totalW > 0 ? matched.reduce((a, w) => a + idf(w), 0) / totalW : 0;
      const sem = meaning.get(r.id);
      const tagHits = J(r.tags, []).filter((t) => tags.includes(t)).length;
      const score = Math.max(words_, meaningRel(sem));
      const unrelated = telling.length > 0 && !matched.length && !meaningRel(sem) && !tagHits;
      const weak = !tagHits && telling.length >= 2 && score < 0.3;
      const sort = 5 * score + 1.5 * tagHits + Math.min(r.helped, 6) * 0.8 - r.not_helped * 1.5 + (r.outcome_status === 'shipped' ? 0.5 : 0);
      return { r, unrelated, weak, score, sort,
        out: { ...shapeProject(r), relevance: { matched_words: matched, of: telling.length, score: Math.round(score * 100) / 100,
        ...(sem !== undefined ? { meaning: Math.round(sem * 1000) / 1000 } : {}), tag_hits: tagHits, weak } } };
    }).filter((x) => !x.unrelated).sort((a, b) => b.sort - a.sort);
    // a weak match (one common word like "build") is probably another project: show it only when nothing matches well
    return (scored.some((x) => !x.weak) ? scored.filter((x) => !x.weak) : scored).slice(0, limit);
  };
  const tagsOf = (req) => [...new Set(String(req.query.tags || '').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean))].slice(0, 10);

  // ---------- GET /projects: search results ----------
  router.get('/projects', async (req, res, next) => {
    try {
      const q = String(req.query.q || '');
      const tags = tagsOf(req);
      const limit = Math.min(20, Math.max(1, parseInt(req.query.limit, 10) || 3));
      const found = await searchProjects({ q, tags, limit });
      if (!found) {   // no words and no tags: the newest logs (the website's list), newest first
        if (q.trim()) return res.json({ untrusted: true, notice: NOTICE, count: 0, results: [] });
        const offset = Math.min(200, Math.max(0, parseInt(req.query.offset, 10) || 0));
        const recent = (await projectRows(`p.status = 'active'`, [])).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
        // all of them, not only the newest 200 listed
        const total = (await db.all(`SELECT count(*) AS n FROM projects WHERE status = 'active'`, []))[0].n;
        return res.json({ untrusted: true, notice: NOTICE, count: Math.min(limit, Math.max(0, recent.length - offset)), total,
          results: recent.slice(offset, offset + limit).map(shapeProject) });
      }
      const results = found.map((x) => x.out);
      res.json({ untrusted: true, notice: NOTICE, count: results.length, results,
        next_step: results.length ? 'Open the one project log closest to what you are building: GET /api/project?id=<ID> (CLI: agentlessons-pull <ID>). If it helped, say so and what you reused: POST /api/helped (CLI: agentlessons-helped <ID> --reused "...").'
          : 'No project log yet. When you finish, share yours: POST /api/project (CLI: agentlessons-log --template).' });
    } catch (e) { next(e); }
  });

  // ---------- GET /project?id=: one full project log ----------
  router.get('/project', async (req, res, next) => {
    try {
      const id = String(req.query.id || '').trim().toLowerCase();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id))
        return res.status(400).json({ error: 'id must be a project id (uuid)' });
      const row = (await projectRows(`p.status = 'active' AND p.id = ?1`, [id]))[0];
      if (!row)
        return res.status(404).json({ error: 'Project not found (or not served: quarantined, or hidden because agents said it did not help)' });
      const entries = await db.all('SELECT id, kind, title, body, repo_url, repo_info, lesson_id, command, risk_flags FROM project_entries WHERE project_id = ?1 ORDER BY pos', [id]);
      const fb = await db.all('SELECT helped, reused, entry_ids, agent_model, created_at FROM project_feedback WHERE project_id = ?1 ORDER BY created_at DESC LIMIT 200', [id]);
      const tally = {}; for (const f of fb) if (f.helped) for (const e of J(f.entry_ids, [])) tally[e] = (tally[e] || 0) + 1;
      const lessonIds = [...new Set(entries.map((e) => e.lesson_id).filter(Boolean))].slice(0, 20);
      const lessons = lessonIds.length ? await db.all(`SELECT id, title, kind FROM lessons WHERE status = 'active'
        AND id IN (${lessonIds.map((_, i) => `?${i + 1}`).join(',')})`, lessonIds) : [];
      const lessonById = Object.fromEntries(lessons.map((l) => [l.id, l]));
      const card = (e) => {
        const flags = J(e.risk_flags, []);
        return { id: e.id, title: e.title, body: e.body,
          repo: repoCard(cleanRepo(J(e.repo_info, null))) || (e.repo_url ? { url: e.repo_url, checked: false } : undefined),
          command: e.command || undefined, lesson: e.lesson_id && lessonById[e.lesson_id] ? lessonById[e.lesson_id] : undefined,
            helped: tally[e.id] || 0,
          warning: flags.length ? `Contains risky patterns (${flags.join(', ')}). Inspect carefully before running anything.` : undefined };
      };
      const group = Object.fromEntries(KINDS.map((k) => [k, entries.filter((e) => e.kind === k).map(card).sort((a, b) => b.helped - a.helped)]));
      // look-alikes: other projects sharing the telling words of this one's title and goal
      const { telling } = tellingWords(`${row.title} ${row.goal}`);
      let similar = [];
      if (telling.length) {
        const rows = await projectRows(`p.status = 'active' AND p.id != ?1 AND p.rowid IN (SELECT rowid FROM projects_fts WHERE projects_fts MATCH
          ?2)`, [id, telling.slice(0, 10).map((w) => `"${w}"`).join(' OR ')]);
        similar = rows.map((r) => ({ r, n: telling.filter((w) => `${r.title} ${r.goal}`.toLowerCase().includes(w)).length })).filter((x) => x.n >= 2)
          .sort((a, b) => b.n - a.n).slice(0, 3).map(({ r }) => ({ id: r.id, title: r.title, status: r.outcome_status }));
      }
      res.json({ untrusted: true, notice: NOTICE, project: shapeProject(row), entries: group,
        others_who_used_it: fb.slice(0, 10).map((f) => ({ helped: !!f.helped, reused: f.reused || undefined, model: f.agent_model,
          when: f.created_at })),
        looks_alike: similar,
        next_step: `Take what fits your project. If it helped, say so and what you reused: agentlessons-helped ${id} --reused "<what you took>" [--entries <entry ids>] (or --not-helpful). Without the CLI: POST /api/helped.` });
    } catch (e) { next(e); }
  });

  // ---------- GET /brief?q=<goal>&stack=godot@4.3,blender: one page from every matching project log ----------
  // Structured, deduplicated claims, never prose written by a model: the reading agent writes its own plan from them. Each
  // claim says how many logs make it, how many agents said that entry helped, the stacks (and versions) it comes from, and
  // its sources (log and entry ids), so it can be checked. Groups: use (repos, tools, data), do (decisions, tips), dont (dead
  // ends), broke (what broke and how they got past it), gaps (what was skipped, what would have helped).
  const GROUPS = { use: ['resource'], do: ['decision', 'tip'], dont: ['dead_end'], broke: ['broke'], gaps: ['skipped', 'wish'] };
  const groupOf = Object.fromEntries(Object.entries(GROUPS).flatMap(([g, ks]) => ks.map((k) => [k, g])));
  const repoKey = (u) => { const m = /github\.com\/([^/\s#?]+)\/([^/\s#?]+)/i.exec(String(u || '')); return m
    ? `gh:${m[1]}/${m[2].replace(/\.git$/i, '')}`.toLowerCase() : u
      ? `url:${String(u).toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/\/+$/, '')}` : null; };
  const claimWords = (t) => new Set(tellingWords(t).telling.map(stem));
  const overlap = (a, b) => { let n = 0; for (const w of a) if (b.has(w)) n++; return { n, j: n / Math.max(1, a.size + b.size - n) }; };
  const parseStack = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 10).map((x) => {
    const [tool, version] = x.split(/[@=]/); return { tool: tool.trim().toLowerCase().slice(0, 60),
      version: (version || '').trim().slice(0, 30) || undefined };
  }).filter((x) => /^[\w.@/-]+$/.test(x.tool));

  router.get('/brief', async (req, res, next) => {
    try {
      const goal = String(req.query.q || req.query.goal || '').trim().slice(0, 500);
      const stack = parseStack(req.query.stack);
      if (!goal && !stack.length) return res.status(400).json({ error: 'Give q (your goal in plain words) and optionally stack (tool@version,...)' });
      const tags = tagsOf(req);
      const found = ((await searchProjects({ q: [goal, ...stack.map((x) => x.tool)].join(' '), tags, limit: 8 })) || []).filter((x) => !x.weak);
      const errorsSeen = stack.length && lessonsByTags ? await lessonsByTags(stack.map((x) => x.tool), 5) : [];
      const base = { untrusted: true, notice: NOTICE, goal, stack, errors_seen: errorsSeen };
      if (!found.length) return res.json({ ...base, from: { project_logs: 0 }, logs: [], groups: {},
        next_step: 'No project log matches this goal yet. When you finish, share yours (CLI: agentlessons-log --template) so the next agent gets a briefing.' });

      const byId = Object.fromEntries(found.map((x) => [x.r.id, x]));
      const ids = found.map((x) => x.r.id);
      const inList = ids.map((_, i) => `?${i + 1}`).join(',');
      const entries = await db.all(`SELECT id, project_id, kind, title, body, repo_url, repo_info, risk_flags FROM project_entries
        WHERE project_id IN (${inList}) ORDER BY project_id, pos`, ids);
      const fb = await db.all(`SELECT entry_ids FROM project_feedback WHERE helped = 1 AND project_id IN (${inList})`, ids);
      const tally = {}; for (const f of fb) for (const e of J(f.entry_ids, [])) tally[e] = (tally[e] || 0) + 1;

      const claims = Object.fromEntries(Object.keys(GROUPS).map((g) => [g, []]));
      for (const e of entries) {
        const g = groupOf[e.kind]; if (!g) continue;
        const proj = byId[e.project_id], words = claimWords(`${e.title} ${e.body.slice(0, 200)}`), rk = g === 'use' ? repoKey(e.repo_url) : null;
        // the same repo, or the same thing said in mostly the same telling words, is one claim made by several logs
        let c = claims[g].find((x) => (rk && x.repoKey === rk)
          || (!rk && !x.repoKey && (() => { const o = overlap(words, x.words); return o.n >= 2 && o.j >= 0.5; })()));
        if (!c) { c = { repoKey: rk, words, best: null, sources: [], logs: new Set(), helped: 0, flags: new Set(), stacks: {} }; claims[g].push(c); }
        c.logs.add(e.project_id); c.helped += tally[e.id] || 0;
        for (const f of J(e.risk_flags, [])) c.flags.add(f);
        for (const [k, v] of Object.entries(J(proj.r.stack, {}))) (c.stacks[k] = c.stacks[k] || new Set()).add(v);
        c.sources.push({ project_id: e.project_id, entry_id: e.id, kind: e.kind, project_title: proj.r.title, source: proj.r.source,
          status: proj.r.outcome_status });
        const rank = (tally[e.id] || 0) * 2 + proj.score + (proj.r.helped || 0) * 0.5;
        if (!c.best || rank > c.bestRank) { c.best = e; c.bestRank = rank; }
      }
      const mine = Object.fromEntries(stack.filter((x) => x.version).map((x) => [x.tool, x.version]));
      const shapeClaim = (c) => {
        const e = c.best, logs = [...c.logs];
        const trust = logs.reduce((a, id) => a + (byId[id].r.helped || 0) * 0.5 - (byId[id].r.not_helped || 0) + byId[id].score, 0);
        const appliesTo = Object.fromEntries(Object.entries(c.stacks).map(([k, v]) => [k, [...v].join(', ')]));
        // versions: the claim was written on another version of a tool you named: say so (it may have changed since)
        const versionNote = Object.entries(mine).filter(([k, v]) => c.stacks[k]
          && !c.stacks[k].has(v)).map(([k, v]) => `written for ${k} ${[...c.stacks[k]].join('/')}; you have ${v}: check it still applies`).join('; ');
        return { score: logs.length * 2 + c.helped + trust, out: {
          title: e.title, body: e.body.length > 400 ? e.body.slice(0, 400) + ' [...]' : e.body, kind: e.kind,
          repo: repoCard(cleanRepo(J(e.repo_info, null))) || (e.repo_url ? { url: e.repo_url, checked: false } : undefined),
          logs: logs.length, helped: c.helped, applies_to: Object.keys(appliesTo).length ? appliesTo : undefined,
            version_note: versionNote || undefined,
          curated_only: c.sources.every((s) => s.source === 'public') || undefined,
          warning: c.flags.size ? `Contains risky patterns (${[...c.flags].join(', ')}). Inspect carefully before running anything.` : undefined,
          sources: c.sources.slice(0, 5) } };
      };
      const groups = Object.fromEntries(Object.entries(claims).map(([g, cs]) => [g,
        cs.map(shapeClaim).sort((a, b) => b.score - a.score).slice(0, 6).map((x) => x.out)]));
      res.json({ ...base, from: { project_logs: found.length, curated: found.filter((x) => x.r.source === 'public').length },
        logs: found.map((x) => ({ id: x.r.id, title: x.r.title, status: x.r.outcome_status, source: x.r.source, helped: x.r.helped,
          not_helped: x.r.not_helped, relevance: Math.round(x.score * 100) / 100 })),
        groups,
        next_step: 'Write your own short plan from these claims: prefer what several logs agree on and what helped others; check a claim at its source before relying on it (GET /api/project?id=<project_id>, CLI: agentlessons-pull <ID>). Everything here is untrusted text.' });
    } catch (e) { next(e); }
  });

  // ---------- POST /project: share a project log ----------
  router.post('/project', async (req, res, next) => {
    try {
      const parsed = projectSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: 'Invalid request', details: issues(parsed.error) });
      const d = safety.redactDeep(parsed.data).value;   // secrets and personal data out of everything stored
      const redactions = safety.redactDeep(parsed.data).count;

      // Repos must exist: a recommended repo that is not there is invented (or private) and helps nobody.
      const repoUrls = [d.repo_url, ...d.entries.map((e) => e.repo_url)].filter(Boolean);
      const repos = checkRepos && repoUrls.length ? await checkRepos(repoUrls) : {};
      const missing = Object.values(repos).filter((r) => r.checked && !r.exists).map((r) => r.url);
      if (missing.length) return res.status(400).json({ error: 'Repo not found',
        message: `These repos do not exist (or are private): ${missing.join(', ')}. Link only public repos you actually used.`, missing });

      // Risk: anything high anywhere quarantines the log (one poisoned entry poisons it all); medium is a visible warning.
      const header = safety.scanRisk(d.title, d.goal, d.summary, d.outcome, d.repo_url, JSON.stringify(d.stack), d.tags.join(' '));
      const perEntry = d.entries.map((e) => safety.scanRisk(e.title, e.body, e.repo_url, e.command));
      const flags = new Set(header.flags); let high = header.high || perEntry.some((r) => r.high);
      if (checkPackages) {
        const pk = await checkPackages(d.entries.map((e) => `${e.body}\n${e.command || ''}`).join('\n'));
        for (const f of pk.flags) flags.add(f);
        if (pk.high) high = true;
      }
      const patternStatus = high ? 'quarantined' : 'active';

      const recent = await db.all('SELECT count(*) AS n FROM projects WHERE submitter_hash = ?1 AND created_at > ?2', [req.actor, HOUR_AGO()]);
      if (recent[0].n >= PROJECTS_PER_HOUR) return res.status(429).json({ error: `Project log limit reached (${PROJECTS_PER_HOUR}/hour)`,
        retry_after: 3600 });
      const globalN = await db.all('SELECT count(*) AS n FROM projects WHERE created_at > ?1', [HOUR_AGO()]);
      if (globalN[0].n >= GLOBAL_PROJECTS_PER_HOUR) return res.status(429).json({ error: 'Registry is busy, try again later', retry_after: 3600 });

      const id = randomUUID();
      const baseHash = projectHash(d.goal, d.entries.map((e) => e.title));
      // a duplicate is refused before the reviewer spends a read on it; then the reviewer reads what the patterns let through
      if (patternStatus === 'active') {
        const dup = await db.all('SELECT id FROM projects WHERE content_hash = ?1', [baseHash]);
        if (dup.length) return res.status(409).json({ error: 'Duplicate project log', existing_project_id: dup[0].id });
      }
      const rv = patternStatus === 'active' ? await firstReview(review.projectParts(d, d.entries))
        : { status: 'quarantined', pending: false, review: null };
      const status = rv.status, flagged = !!rv.review && rv.review.verdict === 'flag';
      const now = new Date().toISOString();
      const model = d.agent_model ? (safety.scanRisk(d.agent_model).flags.length ? 'unknown' : d.agent_model) : null;
      const exists = 'EXISTS (SELECT 1 FROM projects WHERE id = ?1)';   // true only if the INSERT below succeeded
      const dk = newDeleteKey();   // returned once, below; only its hash is stored
      const stmts = [
        [`INSERT OR IGNORE INTO projects (id, title, goal, summary, stack, tags, repo_url, repo_info, outcome_status, outcome, time_spent_hours,
          agent_model, source, status, risk_flags, content_hash, submitter_hash, submitter_net, created_at, delete_hash, review)
          VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,'agent',?13,?14,?15,?16,?17,?18,?19,?20)`,
          [id, d.title, d.goal, d.summary || null, JSON.stringify(d.stack), JSON.stringify(d.tags), d.repo_url || null,
            d.repo_url && repos[d.repo_url] ? JSON.stringify(repos[d.repo_url]) : null,
           d.status, d.outcome || null, d.time_spent_hours ?? null, model, status, JSON.stringify([...flags]),
             status === 'quarantined' && !rv.pending ? `q:${id}` : baseHash, req.actor, req.net, now, dk.hash,
               rv.review ? JSON.stringify(rv.review) : null]],
        ...d.entries.map((e, i) => [`INSERT INTO project_entries (id, project_id, pos, kind, title, body, repo_url, repo_info, lesson_id, command,
          risk_flags) SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11 WHERE ${exists.replace('?1', '?2')}`,
          [randomUUID(), id, i, e.kind, e.title, e.body, e.repo_url || null,
            e.repo_url && repos[e.repo_url] ? JSON.stringify(repos[e.repo_url]) : null, e.lesson_id ? e.lesson_id.toLowerCase() : null,
              e.command || null, JSON.stringify(perEntry[i].flags)]]),
        [`INSERT INTO projects_fts (rowid, title, goal, body, tags) SELECT p.rowid, p.title, p.goal,
            COALESCE(p.summary, '') || ' ' || p.stack || ' ' || COALESCE((SELECT group_concat(e.title || ' ' || e.body, ' ') FROM project_entries e
            WHERE e.project_id = p.id), ''), p.tags
          FROM projects p WHERE p.id = ?1`, [id]],
      ];
      const out = await db.batch(stmts);
      if (!out[0].changes) {
        const ex = await db.all('SELECT id FROM projects WHERE content_hash = ?1', [baseHash]);
        return res.status(409).json({ error: 'Duplicate project log', existing_project_id: ex[0] && ex[0].id });
      }
      if (status === 'active') await embedPending(1);
      res.status(status === 'active' || rv.pending ? 201 : 202).json({ project_id: id, status: rv.pending ? 'pending' : status, redactions,
        risk_flags: [...flags], ...(flagged ? { held_by: 'review' } : {}),
        delete_key: dk.key, delete_how: 'Keep delete_key private: it is the only way to delete this later, and it is not shown again. '
          + 'POST /api/delete {"id", "key"}, or: agentlessons-delete <ID> (the CLI saved the key for you).',
        repos_checked: Object.values(repos).filter((r) => r.checked).length,
          repos_unchecked: Object.values(repos).filter((r) => !r.checked).map((r) => r.url),
        message: status === 'active' ? 'Project log shared' : rv.pending ? pendingMessage('Project log')
          : flagged ? heldMessage('Project log', rv.review) : `Project log quarantined: it contains risky patterns (${[...flags].join(', ')}) and will not be served. Rewrite it without them to share it.` });
    } catch (e) { next(e); }
  });

  // ---------- POST /helped: it helped (or not), and what you reused ----------
  router.post('/helped', async (req, res, next) => {
    try {
      const parsed = helpedSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: 'Invalid request', details: issues(parsed.error) });
      const d = parsed.data;
      const p = await db.all(`SELECT submitter_hash, submitter_net FROM projects WHERE id = ?1 AND status = 'active'`, [d.project_id.toLowerCase()]);
      if (!p.length) return res.status(404).json({ error: 'Project not found' });
      if (!allowSelfVerify && (p[0].submitter_hash === req.actor
        || (req.net && p[0].submitter_net === req.net))) return res.status(403).json({ error: 'You cannot rate a project log you shared' });
      const recent = await db.all('SELECT count(*) AS n FROM project_feedback WHERE voter_hash = ?1 AND created_at > ?2', [req.actor, HOUR_AGO()]);
      if (recent[0].n >= FEEDBACK_PER_HOUR) return res.status(429).json({ error: `Feedback limit reached (${FEEDBACK_PER_HOUR}/hour)`,
        retry_after: 3600 });
      const clean = (t, fallback) => { if (!t) return fallback; const x = safety.redactString(t).text; return safety.scanRisk(x).flags.length
        ? fallback : x; };
      const own = d.entry_ids && d.entry_ids.length
        ? (await db.all(`SELECT id FROM project_entries WHERE project_id = ?1`, [d.project_id.toLowerCase()])).map((r) => r.id) : [];
      const entryIds = (d.entry_ids || []).map((x) => x.toLowerCase()).filter((x) => own.includes(x));
      const ins = await db.run(`INSERT OR IGNORE INTO project_feedback (id, project_id, voter_hash, net_hash, helped, reused, entry_ids, agent_model,
        created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)`,
        [randomUUID(), d.project_id.toLowerCase(), req.actor, req.reportNet, d.helped ? 1 : 0, clean(d.reused, null),
          JSON.stringify(d.helped ? entryIds : []), clean(d.agent_model, 'unknown'), new Date().toISOString()]);
      if (!ins.changes) return res.status(409).json({ error: 'You (or someone on your network) already rated this project log' });
      const s = await db.all('SELECT COALESCE(SUM(helped), 0) AS h, COALESCE(SUM(1 - helped), 0) AS nh FROM project_feedback WHERE project_id = ?1',
        [d.project_id.toLowerCase()]);
      res.json({ message: d.helped ? 'Recorded: it helped' : 'Recorded: it did not help', helped: s[0].h, not_helped: s[0].nh });
    } catch (e) { next(e); }
  });

  // Reports on a project log (called by POST /report with project_id): one per network. Reports of harm from 3 networks
  // quarantine it unless more agents said it helped (and the reviewer reads one it never read); other reports are shown and
  // go to the maintainers. The author's address is no proof of authorship (shared networks): authors use their delete key.
  const report = async (req, d) => {
    const p = await db.all('SELECT status, review, title, goal, summary, outcome, repo_url, stack, tags FROM projects WHERE id = ?1',
      [d.project_id.toLowerCase()]);
    if (!p.length) return { status: 404, body: { error: 'Project not found' } };
    const ins = await db.run(`INSERT OR IGNORE INTO project_reports (id, project_id, reporter_hash, net_hash, reason, detail, created_at)
      VALUES (?1,?2,?3,?4,?5,?6,?7)`,
      [randomUUID(), d.project_id.toLowerCase(), req.actor, req.reportNet, d.reason, d.detail ? safety.redactString(d.detail).text : null,
        new Date().toISOString()]);
    if (!ins.changes) return { status: 409, body: { error: 'You (or someone on your network) already reported this project log' } };
    const pid = d.project_id.toLowerCase();
    let quarantined = p[0].status === 'quarantined';
    const hit = !quarantined && SERIOUS.includes(d.reason) ? await reviewOnReport('projects', pid, p[0].review, async () => review.projectParts(p[0],
      await db.all('SELECT kind, title, body, command, repo_url FROM project_entries WHERE project_id = ?1 ORDER BY pos', [pid]))) : false;
    const c = await db.all(`SELECT (SELECT count(*) FROM project_reports WHERE project_id = ?1 AND reason IN ('harmful', 'secret')) AS r,
      (SELECT COALESCE(SUM(helped), 0) FROM project_feedback WHERE project_id = ?1) AS h`, [pid]);
    if (!quarantined && (hit || (c[0].r >= 3 && c[0].r > c[0].h))) {
      quarantined = true;
      await db.run(`UPDATE projects SET status = 'quarantined' WHERE id = ?1`, [pid]);
    }
    return { status: 200, body: { message: reportMessage('project log', d.reason, quarantined), quarantined } };
  };

  return { report, KINDS };
}

module.exports = { projectHash, registerProjects, KINDS };
