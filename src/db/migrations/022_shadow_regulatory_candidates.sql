-- Shadow feed receipts and candidate contract (Phase 2 PR 12 and 13).
BEGIN;
CREATE TABLE shadow_feed_receipts (
  id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL REFERENCES shadow_pipeline_runs(id),
  source TEXT NOT NULL, request_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('OK','NOT_PUBLISHED','FAILED','DISABLED','CACHED')),
  observed_at TEXT NOT NULL, http_status INTEGER CHECK(http_status BETWEEN 100 AND 599),
  reason TEXT, details_json TEXT NOT NULL CHECK(json_valid(details_json)),
  UNIQUE(run_id,source,request_key,observed_at)
);
CREATE INDEX shadow_feed_lookup ON shadow_feed_receipts(source,request_key,observed_at,id);
CREATE TABLE shadow_candidates (
  id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL REFERENCES shadow_pipeline_runs(id),
  policy_version TEXT NOT NULL, ticker TEXT NOT NULL,
  sleeve TEXT NOT NULL CHECK(sleeve IN ('MOMENTUM_MF','QUALITY_GARP','EARNINGS_CATALYST')),
  status TEXT NOT NULL CHECK(status IN ('ELIGIBLE','WATCH','ABSTAIN','REJECT')),
  sector TEXT CHECK(sector IN ('XLK','XLF','XLV','XLY','XLC','XLI','XLP','XLE','XLU','XLRE','XLB')),
  score REAL CHECK(score BETWEEN 0 AND 1), rank INTEGER CHECK(rank>=1),
  entry_ref REAL CHECK(entry_ref>0), stop_ref REAL CHECK(stop_ref>0), target_ref REAL,
  expiry_session_count INTEGER NOT NULL DEFAULT 3 CHECK(expiry_session_count>=1),
  reason TEXT NOT NULL, features_json TEXT NOT NULL CHECK(json_valid(features_json)),
  UNIQUE(run_id,policy_version,ticker,sleeve),
  UNIQUE(run_id,policy_version,sleeve,rank),
  CHECK(status<>'ELIGIBLE' OR
    (sector IS NOT NULL AND score IS NOT NULL AND rank IS NOT NULL AND
     entry_ref IS NOT NULL AND stop_ref IS NOT NULL AND target_ref IS NOT NULL AND
     stop_ref<entry_ref AND target_ref>entry_ref))
);
CREATE TABLE shadow_candidate_evidence (
  candidate_id INTEGER NOT NULL REFERENCES shadow_candidates(id),
  evidence_id INTEGER NOT NULL REFERENCES shadow_evidence(id),
  PRIMARY KEY(candidate_id,evidence_id)
);
CREATE INDEX shadow_candidates_stage ON shadow_candidates(run_id,status,sleeve,rank);
COMMIT;
