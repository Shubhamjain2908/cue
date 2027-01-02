# Cue shadow stack — operations and promotion readiness

Status: **research only. No sleeve is promoted. No real orders.**
Phase 2 code is merged through migration `025_shadow_review`. All shadow flags
default off. Promotion requires the checklist at the end of this document and
explicit owner approval in a separate change.

## Toggles

Flags accept only literal `"0"` or `"1"`. Unset means off. A malformed value
disables that flag and logs a bounded warning. Malformed values never break
legacy config or startup.

| Variable | Default | Effect |
|---|---|---|
| `CUE_SHADOW_ENABLED` | off | Appends the single non-critical `shadow-run` pipeline step after `brief`. |
| `CUE_SHADOW_MACRO` | off | Captures CBOE VIX and US Treasury CSV evidence. |
| `CUE_SHADOW_VOL_DIAGNOSTICS` | off | Adds optional volatility diagnostics to macro capture. |
| `CUE_SHADOW_SEC` | off | Captures SEC EDGAR events and filing metadata. |
| `CUE_SHADOW_SEC_FACTS` | off | Captures SEC company facts. |
| `CUE_SHADOW_FINRA` | off | Captures FINRA Reg SHO short volume. |
| `CUE_SHADOW_CANDIDATES` | off | Builds sleeve candidates (`MOMENTUM_MF`, `QUALITY_GARP`, `EARNINGS_CATALYST`). |
| `CUE_SHADOW_SECTORS` | off | Enables sector features for candidates. |
| `CUE_SHADOW_PAPER` | off | Runs `paper-mark`, `paper-allocate`, `review`, and `outcomes`. |
| `CUE_SHADOW_INITIAL_CASH_USD` | `25000` | Initial paper book cash; parsed to cents. |
| `CUE_SHADOW_LLM` | off | Runs `theses` for top approved candidates. Model text is private. |
| `CUE_SHADOW_PUBLIC_DASHBOARD` | off | Adds the optional `shadow` namespace and panel to `dist/dashboard.html`. |
| `CUE_SHADOW_TELEGRAM_DIGEST` | off | Runs `publish` digest delivery. |
| `CUE_SHADOW_TELEGRAM_CHAT_ID` | unset | Separate digest destination. Never defaults to the legacy chat. |

To disable every shadow feature: set each `CUE_SHADOW_*` flag to `0` (or remove
it). Legacy signals, fills, alerts, schedule, and the locked backtest are not
changed by any shadow flag.

## Shadow run workflow

Stages run in this order:

`capture -> macro -> sec -> finra -> seal -> paper-mark -> regime -> candidates -> paper-allocate -> theses -> review -> outcomes -> publish`

Manual runs:

```sh
pnpm run cue -- shadow:run --mode rebalance
pnpm run cue -- shadow:run --mode stop --through outcomes
pnpm run cue -- shadow:run --mode rebalance --resume <run-key>
pnpm run cue -- shadow:universe-import --file <snapshot.json>
```

Optional flags gate their stages. Disabled or failed optional stages are recorded
as `SKIPPED` or `FAILED` with a bounded reason. No shadow failure changes legacy
criticality.

## Backup and migration

Migration head: `025_shadow_review` (constant `HEAD_MIGRATION` in
`src/agents/scheduler.ts`). The scheduler exits with code 2 when the database is
behind head.

Before any deploy that adds migrations:

1. Stop the scheduler worker so no write races the copy.
2. Back up SQLite with a consistent copy (for example `sqlite3 db/cue.db ".backup 'db/cue.backup-<utc>.db'"`).
3. Record the backup path and file size.
4. Run `pnpm run cue -- db:migrate`.
5. Verify:
   - `sqlite3 db/cue.db "SELECT id FROM _migrations ORDER BY id DESC LIMIT 1;"` returns `025_shadow_review`.
   - `sqlite3 db/cue.db "PRAGMA foreign_key_check;"` returns no rows.
6. Start the scheduler and check `pnpm run cue -- doctor`.

Migrations are forward-only. There are no down migrations.

## Rollback

1. Stop the scheduler worker (`pm2 stop cue` or stop the systemd unit).
2. Restore the previous SQLite backup to `DB_PATH`. Keep the failed copy aside.
3. Check out the previous application commit and install dependencies if needed.
4. Start the scheduler and verify the scheduler migration check and healthcheck.
5. If only a shadow feature is misbehaving, set its `CUE_SHADOW_*` flag to `0`
   instead of rolling back the database. Legacy paths keep running.

## Dashboard and digest

- Dashboard render: `pnpm run cue -- brief:dashboard` writes `dist/dashboard.html`.
  The shadow panel appears only when `CUE_SHADOW_PUBLIC_DASHBOARD=1`, the shadow
  review tables exist, and a sealed run exists. A panel failure leaves the
  legacy snapshot unchanged.
- Public projection excludes account values, quantities, contacts, raw model
  text, FINRA-derived fields, and non-allowlisted URLs. Citations allowlist:
  `www.sec.gov`, `data.sec.gov`, `cdn.cboe.com`, `home.treasury.gov`.
- Digest: `publish` calls the shadow Telegram sender only when both
  `CUE_SHADOW_TELEGRAM_DIGEST=1` and `CUE_SHADOW_TELEGRAM_CHAT_ID` are set.
  One digest per ET session and mode, max 3500 characters.
- Delivery rows live in `shadow_alert_deliveries`: `IN_FLIGHT`, `SENT`,
  `FAILED`, `AMBIGUOUS`. Definite no-send can retry up to three attempts and
  respects cooldown. Timeout, lost response, 5xx, and orphaned `IN_FLIGHT`
  become `AMBIGUOUS` and are not resent automatically.

Useful read-only checks:

```sql
-- Latest runs and stage results
SELECT run_id, stage, status, reason FROM shadow_stage_attempts
ORDER BY run_id DESC, rowid DESC LIMIT 20;

-- Open paper lots
SELECT id, ticker, status, entry_session, trailing_stop FROM shadow_lots
WHERE status = 'OPEN' ORDER BY id;

-- Digest delivery state
SELECT event_key, status, attempts, provider_message_id, error_code
FROM shadow_alert_deliveries ORDER BY id DESC LIMIT 10;
```

## Feed and data boundaries

Shadow evidence uses existing approved Cue feeds plus public CSV/EDGAR endpoints.
Terms and redistribution review must be recorded before any promotion:

| Source | Used for | Public dashboard exposure |
|---|---|---|
| Massive.com (Polygon-compatible) | Daily OHLCV bars, captured frozen run bars | Aggregated only |
| Yahoo Finance | Fundamentals, splits, enrichment context (legacy) | Not exposed by shadow panel |
| SEC EDGAR | Filings, events, company facts | Allowlisted public URLs only |
| FINRA Reg SHO | Short volume evidence | Excluded from public projection |
| CBOE | VIX/VIX3M CSV | Sanitized reason codes only |
| US Treasury | UST CSV | Sanitized reason codes only |

No shadow feature changes legacy stop processing or SELL routing.

## Promotion checklist (not yet met)

All items are required before any sleeve leaves shadow. Current status is
**NOT MET** for every item. Do not promote a sleeve, add brokers, or send real
orders on the current evidence.

| # | Gate | Required evidence | Status |
|---|---|---|---|
| 1 | Correctness | Paper/replay parity on frozen inputs, including late discovery, holidays, missing bars, split on fill day, gap-through, and final-window boundary. | NOT MET — implementation and unit tests landed; replay parity report not recorded. |
| 2 | Data and reproducibility | ≥95% usable QQQ/held coverage over 60 scheduled sessions; 100 reruns of sampled sealed evidence reproduce decisions; fail-closed on missing mandatory input. | NOT MET — forward window not collected. |
| 3 | Out-of-sample | ≥3 held-out windows over ≥3 years PIT history and ≥100 closed trades per sleeve; CAGR ≥12%, MaxDD ≤20%, Sharpe ≥1, expectancy ≥0, positive excess vs QQQ after 10/25/50 bps costs. | NOT MET — PIT evidence not produced for these sleeves. |
| 4 | Paper-forward | ≥60 consecutive sessions and ≥30 closed lots per sleeve; zero unpriced/corrupt entries or limit violations; uncertainty and turnover reported. | NOT MET — forward sample not started. |
| 5 | Ops and signoff | This runbook, feed terms review, disabled-flag parity check, and explicit owner approval for each sleeve. | PARTIAL — runbook and parity test exist; approvals below are unsigned. |

### Owner signoff (unsigned)

| Scope | Owner | Decision |
|---|---|---|
| `MOMENTUM_MF` sleeve | _PENDING_ | _NOT APPROVED_ |
| `QUALITY_GARP` sleeve | _PENDING_ | _NOT APPROVED_ |
| `EARNINGS_CATALYST` sleeve | _PENDING_ | _NOT APPROVED_ |
| SEC feed | _PENDING_ | _NOT APPROVED_ |
| FINRA feed | _PENDING_ | _NOT APPROVED_ |
| CBOE feed | _PENDING_ | _NOT APPROVED_ |
| US Treasury feed | _PENDING_ | _NOT APPROVED_ |

A promotion PR must replace the pending cells with recorded approvals and link
the evidence for gates 1–4. Until then, keep every `CUE_SHADOW_*` flag off or
keep the stack in paper-only shadow mode.
