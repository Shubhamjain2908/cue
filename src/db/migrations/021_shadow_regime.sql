-- Shadow US macro and breadth regime (Phase 2 PR 11).
BEGIN;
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
