-- 2026-12-19: a language model reads each new lesson and project log before it is served (api/lib/review.js); its verdict
-- is kept here. NULL = shared before the reviewer existed. A pending entry (the reviewer could not run) stays quarantined
-- until it is read.
-- Apply once to an existing database, BEFORE deploying the code that uses it (back up first: npm run backup):
--   npx wrangler d1 execute agentlessons --remote --file migrations/2026-12-19-review.sql
ALTER TABLE lessons ADD COLUMN review TEXT;
ALTER TABLE projects ADD COLUMN review TEXT;
