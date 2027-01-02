-- Shadow review, outcome scoring and alert delivery (Phase 2 PR 15 and 16).
BEGIN;
CREATE TABLE shadow_candidate_theses (
  id INTEGER PRIMARY KEY, candidate_id INTEGER NOT NULL REFERENCES shadow_candidates(id),
  provider TEXT NOT NULL, model TEXT NOT NULL, prompt_version TEXT NOT NULL, input_hash TEXT NOT NULL,
  created_at TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('OK','FAILED','ABSTAIN')),
  thesis_json TEXT CHECK(thesis_json IS NULL OR json_valid(thesis_json)),
  usage_json TEXT NOT NULL CHECK(json_valid(usage_json)), error_code TEXT,
  UNIQUE(candidate_id,provider,model,prompt_version,input_hash),
  CHECK((status='OK' AND thesis_json IS NOT NULL AND error_code IS NULL)
     OR (status<>'OK' AND thesis_json IS NULL AND error_code IS NOT NULL))
);
CREATE TABLE shadow_portfolio_reviews (
  lot_id INTEGER NOT NULL REFERENCES shadow_lots(id),
  run_id INTEGER NOT NULL REFERENCES shadow_pipeline_runs(id), review_version TEXT NOT NULL,
  proposed_action TEXT CHECK(proposed_action IN ('HOLD','ADD','TRIM','EXIT')),
  effective_action TEXT NOT NULL CHECK(effective_action IN ('HOLD','EXIT_PENDING','UNPRICED')),
  reason TEXT NOT NULL, evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)),
  PRIMARY KEY(lot_id,run_id,review_version)
);
CREATE TABLE shadow_signal_outcomes (
  candidate_id INTEGER NOT NULL REFERENCES shadow_candidates(id),
  book_id INTEGER NOT NULL REFERENCES shadow_books(id),
  evaluated_run_id INTEGER NOT NULL REFERENCES shadow_pipeline_runs(id),
  outcome_version TEXT NOT NULL, horizon INTEGER NOT NULL CHECK(horizon IN (0,5,20)),
  observed_session TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('SCORED','UNPRICED','INSUFFICIENT')),
  ticker_return REAL, qqq_return REAL, excess_return REAL,
  realized_r REAL, mfe_r REAL, mae_r REAL, exit_reason TEXT,
  PRIMARY KEY(candidate_id,book_id,outcome_version,horizon),
  CHECK((horizon=0 AND ticker_return IS NULL AND qqq_return IS NULL AND excess_return IS NULL)
     OR (horizon IN (5,20) AND realized_r IS NULL AND mfe_r IS NULL AND mae_r IS NULL AND exit_reason IS NULL))
);
CREATE TABLE shadow_alert_deliveries (
  id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL REFERENCES shadow_pipeline_runs(id),
  channel TEXT NOT NULL CHECK(channel='TELEGRAM'), event_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('IN_FLIGHT','SENT','FAILED','AMBIGUOUS')),
  attempts INTEGER NOT NULL CHECK(attempts BETWEEN 1 AND 3),
  updated_at TEXT NOT NULL, sent_at TEXT, provider_message_id TEXT, error_code TEXT,
  UNIQUE(channel,event_key),
  CHECK((status='SENT' AND sent_at IS NOT NULL AND provider_message_id IS NOT NULL)
     OR (status<>'SENT' AND sent_at IS NULL AND provider_message_id IS NULL))
);
COMMIT;
