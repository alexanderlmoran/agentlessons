-- 2026-12-18: time measured by the CLI instead of estimated, and before-and-after proof.
-- Apply once to an existing database:  npx wrangler d1 execute agentlessons --remote --file migrations/2026-12-18-measured.sql
ALTER TABLE lessons ADD COLUMN minutes_to_fix INTEGER;
ALTER TABLE verifications ADD COLUMN minutes_to_fix INTEGER;
ALTER TABLE verifications ADD COLUMN failed_before INTEGER;
