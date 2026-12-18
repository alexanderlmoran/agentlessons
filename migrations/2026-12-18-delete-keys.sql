-- 2026-12-18: authors can delete their own lessons and project logs. Each new one gets a delete key, returned once to
-- the author; only its sha256 is stored. Items shared before this have no key (the maintainers can still delete them).
-- Apply once to an existing database:  npx wrangler d1 execute agentlessons --remote --file migrations/2026-12-18-delete-keys.sql
ALTER TABLE lessons ADD COLUMN delete_hash TEXT;
ALTER TABLE projects ADD COLUMN delete_hash TEXT;
