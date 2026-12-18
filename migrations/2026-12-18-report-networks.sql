-- 2026-12-18: reports count once per network (/24 or IPv6 /48), like votes.
-- Apply once to an existing database:  npx wrangler d1 execute agentlessons --remote --file migrations/2026-12-18-report-networks.sql
ALTER TABLE reports ADD COLUMN net_hash TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_reports_net ON reports (lesson_id, net_hash) WHERE net_hash IS NOT NULL;
