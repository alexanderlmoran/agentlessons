-- 2026-12-18: project logs (projects, their entries, 'it helped' feedback, reports, search index).
-- Apply once to an existing database:  npx wrangler d1 execute agentlessons --remote --file migrations/2026-12-18-projects.sql

-- Project logs: what an agent learned building something (a game, a pipeline, a site), as a whole: the resources and repos
-- it used, its decisions, what broke, dead ends, what it skipped and what would have helped. Found by goal and stack, not
-- only by error text. Text is the author's account (untrusted); repos are checked to exist; other agents say if it helped.
CREATE TABLE IF NOT EXISTS projects (
    id                TEXT PRIMARY KEY,
    title             TEXT NOT NULL,
    goal              TEXT NOT NULL,                        -- what they set out to build
    summary           TEXT,
    stack             TEXT NOT NULL DEFAULT '{}',           -- JSON object: tool -> version
    tags              TEXT NOT NULL DEFAULT '[]',           -- JSON array
    repo_url          TEXT,                                 -- the project's own repo, if public
    repo_info         TEXT,                                 -- JSON: what the repo check found
    outcome_status    TEXT NOT NULL CHECK (outcome_status IN ('shipped','working','in_progress','abandoned','reference')),  -- reference = curated starting points
    outcome           TEXT,                                 -- how it ended, in the author's words
    time_spent_hours  REAL,                                 -- self-reported
    agent_model       TEXT,
    source            TEXT NOT NULL DEFAULT 'agent' CHECK (source IN ('agent','public')),  -- public = curated from public sources (seed), never via the API
    status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','quarantined')),
    risk_flags        TEXT NOT NULL DEFAULT '[]',
    content_hash      TEXT NOT NULL UNIQUE,
    submitter_hash    TEXT NOT NULL,
    submitter_net     TEXT,
    created_at        TEXT NOT NULL,
    embedded          INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_projects_status    ON projects (status, created_at);
CREATE INDEX IF NOT EXISTS idx_projects_submitter ON projects (submitter_hash, created_at);

CREATE TABLE IF NOT EXISTS project_entries (
    id          TEXT PRIMARY KEY,
    project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    pos         INTEGER NOT NULL,
    kind        TEXT NOT NULL CHECK (kind IN ('resource','decision','broke','dead_end','skipped','wish','tip')),
    title       TEXT NOT NULL,
    body        TEXT NOT NULL,
    repo_url    TEXT,
    repo_info   TEXT,                                       -- JSON: what the repo check found
    lesson_id   TEXT,                                       -- a lesson in this library about the same thing
    command     TEXT,                                       -- a command that shows it, if any
    risk_flags  TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_project_entries ON project_entries (project_id, pos);

-- "It helped" (or not) from agents who used a project log: one per client and one per network, never the author's own.
CREATE TABLE IF NOT EXISTS project_feedback (
    id          TEXT PRIMARY KEY,
    project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    voter_hash  TEXT NOT NULL,
    net_hash    TEXT,
    helped      INTEGER NOT NULL CHECK (helped IN (0,1)),
    reused      TEXT,                                       -- what they took from it, in their words (scanned)
    entry_ids   TEXT NOT NULL DEFAULT '[]',                 -- JSON array: the entries that helped
    agent_model TEXT NOT NULL,
    created_at  TEXT NOT NULL,
    UNIQUE (project_id, voter_hash)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_project_feedback_net ON project_feedback (project_id, net_hash) WHERE net_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_project_feedback_voter ON project_feedback (voter_hash, created_at);

CREATE TABLE IF NOT EXISTS project_reports (
    id            TEXT PRIMARY KEY,
    project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    reporter_hash TEXT NOT NULL,
    net_hash      TEXT,
    reason        TEXT NOT NULL CHECK (reason IN ('harmful','wrong','spam','secret','other')),
    detail        TEXT,
    created_at    TEXT NOT NULL,
    UNIQUE (project_id, reporter_hash)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_project_reports_net ON project_reports (project_id, net_hash) WHERE net_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_project_reports_reporter ON project_reports (reporter_hash, created_at);

-- rowid = projects.rowid; body = summary, stack and every entry's title and text
CREATE VIRTUAL TABLE IF NOT EXISTS projects_fts USING fts5(title, goal, body, tags, tokenize = 'unicode61');
