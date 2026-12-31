-- Shadow run provenance, frozen inputs, universe membership and US macro regime (Phase 2 PR 10 and 11).
BEGIN;
CREATE TABLE shadow_universe_snapshots (
  id INTEGER PRIMARY KEY, universe_key TEXT NOT NULL, effective_from TEXT NOT NULL,
  known_at TEXT NOT NULL, source TEXT NOT NULL, fingerprint TEXT NOT NULL,
  UNIQUE(universe_key,effective_from,known_at), UNIQUE(universe_key,effective_from,fingerprint)
);
CREATE TABLE shadow_universe_membership (
  snapshot_id INTEGER NOT NULL REFERENCES shadow_universe_snapshots(id),
  ticker TEXT NOT NULL CHECK(length(ticker)>0 AND ticker=upper(ticker)),
  sector TEXT CHECK(sector IN ('XLK','XLF','XLV','XLY','XLC','XLI','XLP','XLE','XLU','XLRE','XLB')),
  PRIMARY KEY(snapshot_id,ticker)
);
CREATE TABLE shadow_pipeline_runs (
  id INTEGER PRIMARY KEY, run_key TEXT NOT NULL UNIQUE,
  mode TEXT NOT NULL CHECK(mode IN ('rebalance','stop')),
  session_date TEXT NOT NULL, started_at TEXT NOT NULL, decision_at TEXT,
  universe_snapshot_id INTEGER REFERENCES shadow_universe_snapshots(id),
  git_sha TEXT NOT NULL, contract_version TEXT NOT NULL,
  entry_eligible INTEGER NOT NULL CHECK(entry_eligible IN (0,1)),
  input_hash TEXT, notes_json TEXT NOT NULL CHECK(json_valid(notes_json)),
  CHECK((decision_at IS NULL) = (input_hash IS NULL))
);
CREATE INDEX shadow_runs_session ON shadow_pipeline_runs(session_date,decision_at,id);
CREATE TABLE shadow_stage_attempts (
  run_id INTEGER NOT NULL REFERENCES shadow_pipeline_runs(id), stage TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK(attempt>=1),
  status TEXT NOT NULL CHECK(status IN ('RUNNING','OK','NOOP','STALE','DEGRADED','SKIPPED','FAILED')),
  started_at TEXT NOT NULL, finished_at TEXT, reason TEXT,
  details_json TEXT NOT NULL CHECK(json_valid(details_json)),
  PRIMARY KEY(run_id,stage,attempt),
  CHECK((status='RUNNING') = (finished_at IS NULL))
);
CREATE TABLE shadow_evidence (
  id INTEGER PRIMARY KEY, source TEXT NOT NULL, source_key TEXT NOT NULL, revision TEXT NOT NULL,
  kind TEXT NOT NULL, subject TEXT NOT NULL, session_date TEXT NOT NULL,
  available_at TEXT NOT NULL, observed_at TEXT NOT NULL, source_url TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  UNIQUE(source,source_key,revision)
);
CREATE INDEX shadow_evidence_asof ON shadow_evidence(kind,subject,session_date,available_at,observed_at,id);
CREATE TABLE shadow_run_evidence (
  run_id INTEGER NOT NULL REFERENCES shadow_pipeline_runs(id),
  evidence_id INTEGER NOT NULL REFERENCES shadow_evidence(id),
  PRIMARY KEY(run_id,evidence_id)
);
CREATE TABLE shadow_run_bars (
  run_id INTEGER NOT NULL REFERENCES shadow_pipeline_runs(id),
  ticker TEXT NOT NULL, session_date TEXT NOT NULL,
  open REAL NOT NULL CHECK(open>0), high REAL NOT NULL CHECK(high>0),
  low REAL NOT NULL CHECK(low>0), close REAL NOT NULL CHECK(close>0),
  volume REAL NOT NULL CHECK(volume>=0),
  CHECK(low<=min(open,close) AND high>=max(open,close)),
  PRIMARY KEY(run_id,ticker,session_date)
) WITHOUT ROWID;
CREATE TABLE shadow_regime_daily (
  run_id INTEGER NOT NULL REFERENCES shadow_pipeline_runs(id), policy_version TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('RISK_ON','NEUTRAL','DEFENSIVE','UNKNOWN')),
  score INTEGER CHECK(score BETWEEN -5 AND 5),
  breadth_coverage REAL NOT NULL CHECK(breadth_coverage BETWEEN 0 AND 1),
  metrics_json TEXT NOT NULL CHECK(json_valid(metrics_json)),
  reasons_json TEXT NOT NULL CHECK(json_valid(reasons_json)),
  PRIMARY KEY(run_id,policy_version), CHECK((state='UNKNOWN') = (score IS NULL))
);
COMMIT;
