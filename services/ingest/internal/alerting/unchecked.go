package alerting

// unchecked.go — a rule whose evaluation fails keeps the state it had (D480), and looks
// on the Alerts page as if all were well. What is written here is what the page says
// instead: since when the rule has not been checked, and why. No message is sent. The
// next evaluation that works takes it away (fireSQL and the two after it).

import (
	"context"
	"errors"
	"fmt"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// Why a rule was not checked. The page has a sentence for each
// (`uncheckedText`, apps/web/src/lib/alert-types.ts).
const (
	becauseSlow      = "slow"      // reading its data took longer than it may
	becauseUnread    = "unread"    // the store did not answer, or refused
	becauseCondition = "condition" // this version cannot read the rule
	becauseUnwritten = "unwritten" // whom it had to name could not be stored
)

const uncheckedSQL = `
	UPDATE alert_rules
	   SET unchecked_since = coalesce(unchecked_since, now()), unchecked_because = $3,
	       next_eval_at = now() + make_interval(secs => $2::double precision)
	 WHERE id = $1`

// unchecked notes that a rule could not be evaluated. It is due again as always.
func unchecked(ctx context.Context, tx pgx.Tx, ruleID, because string) error {
	if _, err := tx.Exec(ctx, uncheckedSQL, ruleID, EvalInterval.Seconds(), because); err != nil {
		return fmt.Errorf("update alert rule %s: %w", ruleID, err)
	}
	return nil
}

// whyUnread is the reason that a read failed for.
func whyUnread(err error) string {
	exception, refused := (*clickhouse.Exception)(nil), (*pgconn.PgError)(nil)
	switch {
	case errors.Is(err, errLogsTooMany),
		errors.Is(err, context.DeadlineExceeded),
		errors.As(err, &exception) && exception.Code == 159, // TIMEOUT_EXCEEDED
		errors.As(err, &refused) && refused.Code == "57014": // query_canceled
		return becauseSlow
	}
	return becauseUnread
}
