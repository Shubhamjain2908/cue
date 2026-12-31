-- Explicit catch-up marker for exits decided retrospectively from earlier bars.
-- Suppresses SELL alerts for missed breaches whose first fill lands on the run session.

ALTER TABLE positions ADD COLUMN pending_exit_late INTEGER NOT NULL DEFAULT 0;
