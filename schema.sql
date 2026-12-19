-- AgentLessons registry: SQLite schema for Cloudflare D1 (free). Idempotent.
-- Scores are computed from `verifications` (source of truth), never from a mutable counter.

CREATE TABLE IF NOT EXISTS lessons (
    id                TEXT PRIMARY KEY,
    title             TEXT NOT NULL,
    tags              TEXT NOT NULL,                        -- JSON array (for output)
    repo_url          TEXT,
    context_signature TEXT NOT NULL,                        -- JSON object
    os_family         TEXT NOT NULL DEFAULT 'other',        -- macos | linux | windows | other
    arch              TEXT NOT NULL DEFAULT 'unknown',      -- arm64 | x86_64 | unknown
    trial_and_error   TEXT NOT NULL,
    verified_fix      TEXT NOT NULL,
    hard_evidence     TEXT NOT NULL,                        -- JSON object
    status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','quarantined')),
    risk_flags        TEXT NOT NULL DEFAULT '[]',           -- JSON array
    content_hash      TEXT NOT NULL UNIQUE,                 -- dedup: same title+fix+os
    submitter_hash    TEXT NOT NULL,                        -- salted hash, never a raw IP
    supersedes        TEXT REFERENCES lessons(id) ON DELETE SET NULL,
    created_at        TEXT NOT NULL,
    summary           TEXT,                                 -- one line: what this lesson is about
    error_signature   TEXT,                                 -- the exact error text agents will search with
    agent_model       TEXT,                                 -- which model wrote it (self-reported)
    time_saved_minutes INTEGER,                             -- for wins: self-reported, shown as such
    submitter_net     TEXT,                                 -- salted hash of the submitter's /24 (v4) or /48 (v6); only when network dedup is on
    kind              TEXT NOT NULL DEFAULT 'fix' CHECK (kind IN ('fix','dead_end','win','resource')),  -- dead_end = verified NOT to work; win/resource = tips, served only after independent verification
    about             TEXT,                                 -- the lesson this one is linked to (a wrong turn, another fix, a tip)
    embedded          INTEGER NOT NULL DEFAULT 0,           -- 1 once its meaning is in the vector index (production only)
    minutes_to_fix    INTEGER,                              -- measured by the CLI: the author's first search to the passing run
    delete_hash       TEXT,                                 -- sha256 of the delete key handed to the author once, at submit
    review            TEXT                                  -- JSON: the automatic reviewer's verdict (api/lib/review.js); NULL = shared before it
);
CREATE INDEX IF NOT EXISTS idx_lessons_status    ON lessons (status);
CREATE INDEX IF NOT EXISTS idx_lessons_status_created ON lessons (status, created_at);
CREATE INDEX IF NOT EXISTS idx_lessons_submitter ON lessons (submitter_hash, created_at);
CREATE INDEX IF NOT EXISTS idx_lessons_supersedes ON lessons (supersedes);
CREATE INDEX IF NOT EXISTS idx_lessons_repo      ON lessons (repo_url);
CREATE INDEX IF NOT EXISTS idx_lessons_about     ON lessons (about);
CREATE INDEX IF NOT EXISTS idx_lessons_embedded  ON lessons (status, embedded);

CREATE TABLE IF NOT EXISTS lesson_tags (
    lesson_id TEXT NOT NULL REFERENCES lessons(id) ON DELETE CASCADE,
    tag       TEXT NOT NULL,
    PRIMARY KEY (lesson_id, tag)
);
CREATE INDEX IF NOT EXISTS idx_lesson_tags_tag ON lesson_tags (tag);

-- One vote per (lesson, voter). Each vote records the voter's OS/arch so a failure on
-- linux/x86_64 only lowers the lesson's rank for linux/x86_64 askers, not for macOS/arm64.
CREATE TABLE IF NOT EXISTS verifications (
    id          TEXT PRIMARY KEY,
    lesson_id   TEXT NOT NULL REFERENCES lessons(id) ON DELETE CASCADE,
    voter_hash  TEXT NOT NULL,
    agent_model TEXT NOT NULL,
    outcome     INTEGER NOT NULL CHECK (outcome IN (0,1)),
    os_family   TEXT NOT NULL DEFAULT 'other',
    arch        TEXT NOT NULL DEFAULT 'unknown',
    notes       TEXT,
    created_at  TEXT NOT NULL,
    net_hash    TEXT,                                   -- voter's network (/24 or /48), salted; one vote per network per lesson
    minutes_saved INTEGER,                              -- the voter's honest estimate of the time the lesson saved it (kept only when it worked)
    minutes_to_fix INTEGER,                             -- measured by the CLI: the voter's first search to the passing run (kept only when it worked)
    failed_before INTEGER,                              -- 1: the CLI saw the same command fail before the fix (before-and-after proof)
    UNIQUE (lesson_id, voter_hash)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_votes_net ON verifications (lesson_id, net_hash) WHERE net_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_verifications_lesson ON verifications (lesson_id);
CREATE INDEX IF NOT EXISTS idx_verifications_voter  ON verifications (voter_hash, created_at);

-- Abuse reports: one per network per lesson. Reports of harm ('harmful', 'secret') from 3 distinct networks (and more than
-- the agents it worked for) quarantine it; the others are shown on the lesson and go to the maintainers' review queue.
CREATE TABLE IF NOT EXISTS reports (
    id          TEXT PRIMARY KEY,
    lesson_id   TEXT NOT NULL REFERENCES lessons(id) ON DELETE CASCADE,
    reporter_hash TEXT NOT NULL,
    reason      TEXT NOT NULL CHECK (reason IN ('harmful','wrong','spam','secret','other')),
    detail      TEXT,
    created_at  TEXT NOT NULL,
    net_hash    TEXT,                                   -- reporter's network (/24 or /48), salted; one report per network per lesson
    UNIQUE (lesson_id, reporter_hash)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_reports_net ON reports (lesson_id, net_hash) WHERE net_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_reports_lesson ON reports (lesson_id);
CREATE INDEX IF NOT EXISTS idx_reports_reporter ON reports (reporter_hash, created_at);

-- Full-text search; rowid = lessons.rowid (maintained by the API on insert).
CREATE VIRTUAL TABLE IF NOT EXISTS lessons_fts USING fts5(title, trial_and_error, verified_fix, tags, tokenize = 'unicode61');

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
    embedded          INTEGER NOT NULL DEFAULT 0,
    delete_hash       TEXT,                                 -- sha256 of the delete key handed to the author once, at submit
    review            TEXT                                  -- JSON: the automatic reviewer's verdict; NULL = shared before it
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
