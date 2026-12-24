package alerting

// eval_log.go — the log leg: how many log lines of one workspace match, over the
// condition's window.
//
// A line matches exactly as it does on the Logs screen, whose rule is `matching` in
// apps/web/src/server/queries/logs.ts: the severity rank from the number or else
// from the name, the exact service, every word of the text anywhere in the line and
// in any case, and never a row that only carries a prompt or a completion. Go
// cannot call it, so it is here a second time. `log-rule.parity.test.ts` compares
// the expressions, and testdata/log-fixtures.json holds lines that both sides have
// to judge alike on both stores.
//
// Unlike the other two legs this one has no empty window. Zero lines were counted
// and are zero, which is how a rule that fired comes back to ok when the lines stop.

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// logEvalTimeout is how long the store may count for one rule. A text has no
// index, so the count reads every line of the window. Only a test changes it.
var logEvalTimeout = 5 * time.Second

// logBudget is how long one tick keeps starting counts. A rule it did not get to
// is still due, and first in line at the next tick.
const logBudget = tickBudget(20 * time.Second)

// errLogsTooMany is a count that the store stopped at logEvalTimeout. The rule is
// too heavy; the store is well.
var errLogsTooMany = errors.New("counting the log lines took too long")

// claimLogsSQL is claimSQL for the rules on log lines, which is what keeps a slow
// one from taking the time or the place of any other rule. Within them the
// workspaces take turns: the first rule of each, then the second of each. One
// workspace with many slow rules delays its own.
//
// The two conditions on r repeat the ones inside, because it is r that is locked:
// a rule that another replica has just evaluated is looked at again there.
const claimLogsSQL = `
	SELECT r.id, r.workspace_id, r.name, r.severity, r.channel_id, r.state, r.condition
	  FROM alert_rules r
	  JOIN (SELECT id, row_number() OVER (PARTITION BY workspace_id ORDER BY next_eval_at, id) AS turn
	          FROM alert_rules
	         WHERE enabled AND next_eval_at <= now() AND condition ->> 'source' = 'log') due USING (id)
	 WHERE r.enabled AND r.next_eval_at <= now()
	 ORDER BY due.turn, r.next_eval_at
	 LIMIT $1
	   FOR UPDATE OF r SKIP LOCKED`

// loopClaimLogsSQL is the loop's. There this claim starts when the other rules are
// done, a little earlier or later in every tick. With `<= now()` a rule rescheduled
// 60 seconds ahead would not be due yet in an earlier one, and wait another minute.
var loopClaimLogsSQL = dueBy(claimLogsSQL, "<= now() + interval '10 seconds'")

// EvaluateDueLogs is EvaluateDue for the rules on log lines.
func (e *Evaluator) EvaluateDueLogs(ctx context.Context) error {
	_, err := e.evaluateDue(ctx, loopClaimLogsSQL, logBudget)
	return err
}

// logRow is the one row the log leg's SQL returns.
type logRow struct {
	Lines uint64 `ch:"lines"`
	// Now is the store's clock in Unix seconds, which the window ends at.
	Now int64 `ch:"now"`
}

// severityRankSQL is the place of a line's severity in debug, info, warn, error,
// fatal, counted from 0.
const severityRankSQL = `multiIf(
        severity_number >= 21, 4,
        severity_number >= 17, 3,
        severity_number >= 13, 2,
        severity_number >= 9, 1,
        severity_number >= 1, 0,
        lower(severity_text) IN ('fatal', 'critical'), 4,
        lower(severity_text) = 'error', 3,
        lower(severity_text) IN ('warn', 'warning'), 2,
        lower(severity_text) IN ('debug', 'trace'), 0,
        1)`

const pgSeverityRankSQL = `CASE
        WHEN severity_number >= 21 THEN 4
        WHEN severity_number >= 17 THEN 3
        WHEN severity_number >= 13 THEN 2
        WHEN severity_number >= 9 THEN 1
        WHEN severity_number >= 1 THEN 0
        WHEN lower(severity_text COLLATE "C") IN ('fatal', 'critical') THEN 4
        WHEN lower(severity_text COLLATE "C") = 'error' THEN 3
        WHEN lower(severity_text COLLATE "C") IN ('warn', 'warning') THEN 2
        WHEN lower(severity_text COLLATE "C") IN ('debug', 'trace') THEN 0
        ELSE 1
    END`

const notContentCarrierSQL = `NOT ((prompt != '' OR completion != '') AND body = '')`

// logLinesSQL builds the count. The window ends with the second it is counted in, as
// the link's does: a line from a clock that runs ahead waits for its time. Only the
// number of words varies the text; every value is bound (D11). The limit is in the
// statement because the driver replaces the one of a context that has a deadline
// with that deadline and five seconds.
func logLinesSQL(terms int) string {
	return `
SELECT count() AS lines, toInt64(toUnixTimestamp(now())) AS now
  FROM obstack.logs
 WHERE workspace_id = ?
   AND timestamp >= now() - toIntervalSecond(?)
   AND timestamp < now() + toIntervalSecond(1)
   AND ` + notContentCarrierSQL + `
   AND ` + severityRankSQL + ` >= ?
   AND (? = '' OR service = ?)` + strings.Repeat(`
   AND positionCaseInsensitiveUTF8(body, ?) > 0`, terms) + fmt.Sprintf(`
SETTINGS max_execution_time = %f`, logEvalTimeout.Seconds())
}

func pgLogLinesSQL(terms int) string {
	var b strings.Builder
	b.WriteString(`
SELECT count(*), telemetry.seconds_ago(0) / 1000000000
  FROM telemetry.logs
 WHERE workspace_id = $1
   AND timestamp >= telemetry.seconds_ago($2)
   AND timestamp < telemetry.seconds_ago(-1)
   AND ` + notContentCarrierSQL + `
   AND ` + pgSeverityRankSQL + ` >= $3
   AND ($4::text = '' OR service = $4)`)
	for i := range terms {
		fmt.Fprintf(&b, "\n   AND body ILIKE telemetry.containing($%d)", 5+i)
	}
	return b.String()
}

// logFilters is what the two statements bind for a condition: the rank its lines
// need, its service or an empty text, and its words.
func logFilters(c Condition) (rank int64, service string, terms []string) {
	if c.Service != nil {
		service = *c.Service
	}
	// Not in the list is -1, and so rank 0: every line.
	return int64(slices.Index(logSeverities, c.MinSeverity) + 1), service, searchTerms(c.Text)
}

func (s clickhouseStore) logLines(ctx context.Context, workspaceID string, c Condition, window uint32) (row logRow, err error) {
	rank, service, terms := logFilters(c)
	args := []any{workspaceID, window, rank, service, service}
	for _, term := range terms {
		args = append(args, term)
	}
	err = s.conn.QueryRow(ctx, logLinesSQL(len(terms)), args...).ScanStruct(&row)
	if exception := (*clickhouse.Exception)(nil); errors.As(err, &exception) && exception.Code == 159 { // TIMEOUT_EXCEEDED
		return row, fmt.Errorf("%w: %w", errLogsTooMany, err)
	}
	return row, err
}

// pgLogSettings are those of the app's own reads (BEGIN_READ, apps/web/src/server/
// clickhouse.ts, with the reasons) and the limit of this one. They need a
// transaction, because a pooler hands the connection to someone else after it.
const pgLogSettings = `
SET LOCAL statement_timeout = %d;
SET LOCAL jit = off;
SET LOCAL max_parallel_workers_per_gather = 0;
SET LOCAL random_page_cost = 1.1`

func (s postgresStore) logLines(ctx context.Context, workspaceID string, c Condition, window uint32) (row logRow, err error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return row, err
	}
	defer tx.Rollback(ctx) //nolint:errcheck // it only read
	if _, err := tx.Exec(ctx, fmt.Sprintf(pgLogSettings, logEvalTimeout.Milliseconds())); err != nil {
		return row, err
	}
	rank, service, terms := logFilters(c)
	args := []any{workspaceID, int64(window), rank, service}
	for _, term := range terms {
		args = append(args, term)
	}
	err = tx.QueryRow(ctx, pgLogLinesSQL(len(terms)), args...).Scan(&row.Lines, &row.Now)
	if refused := (*pgconn.PgError)(nil); errors.As(err, &refused) && refused.Code == "57014" { // query_canceled
		return row, fmt.Errorf("%w: %w", errLogsTooMany, err)
	}
	return row, err
}

// evalLog runs the log leg.
func (e *Evaluator) evalLog(ctx context.Context, workspaceID string, c Condition) (observation, error) {
	window, err := windowSeconds(c.Window)
	if err != nil {
		return observation{}, err
	}
	row, err := e.store.logLines(ctx, workspaceID, c, window)
	if err != nil {
		return observation{}, fmt.Errorf("count log lines: %w", err)
	}
	return observation{value: float64(row.Lines), hasData: true, at: time.Unix(row.Now, 0)}, nil
}

// logsLink is the Logs screen with the condition's filters and the window that was
// counted at `at`, in the names of apps/web/src/lib/logs-filter.ts. It is a path:
// the deliverer knows where the app is. Nil for the other sources.
func logsLink(c Condition, at time.Time) *string {
	if c.Source != SourceLog {
		return nil
	}
	seconds, err := windowSeconds(c.Window)
	if err != nil {
		return nil
	}
	q := url.Values{}
	if c.Service != nil {
		q.Set("service", *c.Service)
	}
	if c.MinSeverity != "" {
		q.Set("sev", c.MinSeverity)
	}
	if c.Text != "" {
		q.Set("q", c.Text)
	}
	// The store's clock has whole seconds, and the lines of the one it was counted
	// in belong to it.
	q.Set("from", at.Add(-time.Duration(seconds)*time.Second).UTC().Format(time.RFC3339))
	q.Set("to", at.Add(time.Second).UTC().Format(time.RFC3339))
	link := "/app/logs?" + q.Encode()
	return &link
}
