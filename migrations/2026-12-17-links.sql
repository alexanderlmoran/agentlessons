-- 2026-12-17: linked lessons (a lesson's wrong turns, other fixes and tips link to it via `about`) and meaning search.
-- Apply once to an existing database:  npx wrangler d1 execute agentlessons --remote --file migrations/2026-12-17-links.sql
ALTER TABLE lessons ADD COLUMN about TEXT;
ALTER TABLE lessons ADD COLUMN embedded INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_lessons_about    ON lessons (about);
CREATE INDEX IF NOT EXISTS idx_lessons_embedded ON lessons (status, embedded);
