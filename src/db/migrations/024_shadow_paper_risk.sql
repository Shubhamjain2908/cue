-- Deterministic shadow allocator and paper lifecycle (Phase 2 PR 14).
BEGIN;
CREATE TABLE shadow_books (
  id INTEGER PRIMARY KEY, book_key TEXT NOT NULL UNIQUE, policy_version TEXT NOT NULL,
  initial_cash_cents INTEGER NOT NULL CHECK(initial_cash_cents>0),
  last_run_id INTEGER REFERENCES shadow_pipeline_runs(id)
);
CREATE TABLE shadow_risk_decisions (
  id INTEGER PRIMARY KEY, book_id INTEGER NOT NULL REFERENCES shadow_books(id),
  candidate_id INTEGER NOT NULL REFERENCES shadow_candidates(id), policy_version TEXT NOT NULL,
  decision TEXT NOT NULL CHECK(decision IN ('APPROVE','REJECT','ABSTAIN')),
  reason TEXT NOT NULL, quantity INTEGER NOT NULL CHECK(quantity>=0),
  risk_cents INTEGER NOT NULL CHECK(risk_cents>=0), notional_cents INTEGER NOT NULL CHECK(notional_cents>=0),
  checks_json TEXT NOT NULL CHECK(json_valid(checks_json)),
  UNIQUE(book_id,candidate_id,policy_version),
  CHECK((decision='APPROVE' AND quantity>0 AND risk_cents>0 AND notional_cents>0)
     OR (decision<>'APPROVE' AND quantity=0 AND risk_cents=0 AND notional_cents=0))
);
CREATE TABLE shadow_orders (
  id INTEGER PRIMARY KEY, risk_decision_id INTEGER NOT NULL UNIQUE REFERENCES shadow_risk_decisions(id),
  book_id INTEGER NOT NULL REFERENCES shadow_books(id), ticker TEXT NOT NULL, sector TEXT NOT NULL,
  eligible_after TEXT NOT NULL, event_key TEXT,
  status TEXT NOT NULL CHECK(status IN ('PENDING','FILLED','CANCELLED','EXPIRED')),
  quantity INTEGER NOT NULL CHECK(quantity>0), stop_ref REAL NOT NULL CHECK(stop_ref>0),
  reserved_cash_cents INTEGER NOT NULL CHECK(reserved_cash_cents>=0),
  reserved_risk_cents INTEGER NOT NULL CHECK(reserved_risk_cents>=0), reason TEXT,
  CHECK(status='PENDING' OR (reserved_cash_cents=0 AND reserved_risk_cents=0))
);
CREATE UNIQUE INDEX shadow_pending_ticker ON shadow_orders(book_id,ticker) WHERE status='PENDING';
CREATE UNIQUE INDEX shadow_order_event ON shadow_orders(book_id,ticker,event_key) WHERE event_key IS NOT NULL;
CREATE TABLE shadow_lots (
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL UNIQUE REFERENCES shadow_orders(id),
  book_id INTEGER NOT NULL REFERENCES shadow_books(id), ticker TEXT NOT NULL, sector TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('OPEN','CLOSED')), quantity INTEGER NOT NULL CHECK(quantity>0),
  entry_session TEXT NOT NULL, entry_price REAL NOT NULL CHECK(entry_price>0),
  initial_stop REAL NOT NULL CHECK(initial_stop>0 AND initial_stop<entry_price),
  trailing_stop REAL NOT NULL CHECK(trailing_stop>=initial_stop), peak_close REAL NOT NULL CHECK(peak_close>0),
  last_evaluated_session TEXT, exit_decision_session TEXT, exit_known_at TEXT,
  exit_reason TEXT CHECK(exit_reason IN ('TRAILING_STOP','MAX_HOLD')),
  exit_session TEXT, exit_price REAL CHECK(exit_price>0),
  CHECK((exit_decision_session IS NULL) = (exit_known_at IS NULL)),
  CHECK((exit_known_at IS NULL) = (exit_reason IS NULL)),
  CHECK((status='CLOSED' AND exit_session IS NOT NULL AND exit_price IS NOT NULL AND exit_known_at IS NOT NULL)
     OR (status='OPEN' AND exit_session IS NULL AND exit_price IS NULL))
);
CREATE UNIQUE INDEX shadow_open_ticker ON shadow_lots(book_id,ticker) WHERE status='OPEN';
CREATE TABLE shadow_fills (
  id INTEGER PRIMARY KEY, lot_id INTEGER NOT NULL REFERENCES shadow_lots(id),
  applied_run_id INTEGER NOT NULL REFERENCES shadow_pipeline_runs(id), session_date TEXT NOT NULL,
  side TEXT NOT NULL CHECK(side IN ('BUY','SELL')), price REAL NOT NULL CHECK(price>0),
  quantity INTEGER NOT NULL CHECK(quantity>0), cash_delta_cents INTEGER NOT NULL,
  UNIQUE(lot_id,side), CHECK((side='BUY' AND cash_delta_cents<0) OR (side='SELL' AND cash_delta_cents>0))
);
CREATE TABLE shadow_book_marks (
  book_id INTEGER NOT NULL REFERENCES shadow_books(id),
  run_id INTEGER NOT NULL REFERENCES shadow_pipeline_runs(id),
  cash_cents INTEGER NOT NULL CHECK(cash_cents>=0), equity_cents INTEGER CHECK(equity_cents>0),
  heat REAL CHECK(heat>=0), status TEXT NOT NULL CHECK(status IN ('OK','UNPRICED')),
  details_json TEXT NOT NULL CHECK(json_valid(details_json)), PRIMARY KEY(book_id,run_id),
  CHECK((status='OK' AND equity_cents IS NOT NULL AND heat IS NOT NULL)
     OR (status='UNPRICED' AND equity_cents IS NULL AND heat IS NULL))
);
COMMIT;
