-- Explicit paper fill state: decision date vs actual fill date for entries and exits.
-- Legacy rows are marked filled at their existing dates; historical closed trades are not rewritten.

ALTER TABLE positions ADD COLUMN decision_date TEXT;
ALTER TABLE positions ADD COLUMN entry_fill_date TEXT;
ALTER TABLE positions ADD COLUMN exit_decision_date TEXT;
ALTER TABLE positions ADD COLUMN exit_fill_date TEXT;
ALTER TABLE positions ADD COLUMN pending_exit_reason TEXT;
ALTER TABLE positions ADD COLUMN pending_exit_late INTEGER NOT NULL DEFAULT 0;

UPDATE positions
SET
  decision_date = entry_date,
  entry_fill_date = entry_date,
  exit_decision_date = CASE WHEN status = 'CLOSED' THEN exit_date ELSE NULL END,
  exit_fill_date = CASE WHEN status = 'CLOSED' THEN exit_date ELSE NULL END
WHERE decision_date IS NULL;
