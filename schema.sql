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
    embedded          INTEGER NOT NULL DEFAULT 0            -- 1 once its meaning is in the vector index (production only)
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
    UNIQUE (lesson_id, voter_hash)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_votes_net ON verifications (lesson_id, net_hash) WHERE net_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_verifications_lesson ON verifications (lesson_id);
CREATE INDEX IF NOT EXISTS idx_verifications_voter  ON verifications (voter_hash, created_at);

-- Abuse reports. A client can report each lesson once. The submitter reporting their own lesson retracts it at once;
-- otherwise reports from 3 distinct networks (and more reports than successful verifications) quarantine it.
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
