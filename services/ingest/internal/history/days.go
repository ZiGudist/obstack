package history

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// dropTries is how often a drop asks for its lock, for a second each time. It needs the
// table for itself: it waits for the longest read, and everyone else waits behind it.
const dropTries = 6

// Day is the part of one of the three metric tables that holds the rows from Since up to
// Until. That is one day, except for metric_points_1m_before: the table of minutes as it
// was before it had days.
type Day struct {
	Table, Name  string
	Since, Until int64
}

// Days lists the days of the three tables, the oldest first.
func (f *Filler) Days(ctx context.Context) ([]Day, error) {
	rows, err := f.pool.Query(ctx, `SELECT d.of, name, since, until FROM telemetry.metric_days d ORDER BY since`)
	if err != nil {
		return nil, fmt.Errorf("list the days of the metric tables: %w", err)
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[Day])
}

// FilledUntil is up to when both tables are filled.
func (f *Filler) FilledUntil(ctx context.Context) (until int64, err error) {
	if err = f.pool.QueryRow(ctx, "SELECT min(filled_until) FROM telemetry.metric_history").Scan(&until); err != nil {
		err = fmt.Errorf("read up to when the metric history is filled: %w", err)
	}
	return until, err
}

// DropHistory removes a day of one of the two tables this package fills.
func (f *Filler) DropHistory(ctx context.Context, d Day) error {
	return f.drop(ctx, d.Table, func(tx pgx.Tx) error { return dropTable(ctx, tx, d.Name) })
}

// DropMinutes removes all minutes before until, the start of a day. It refuses while their
// history is not filled. A point that came late for them is added to it first, and one that
// comes after this finds in metric_minutes_kept that they are gone.
func (f *Filler) DropMinutes(ctx context.Context, until int64) error {
	if filled, err := f.FilledUntil(ctx); err != nil {
		return err
	} else if filled < until {
		return fmt.Errorf("the metric history is filled only until %s", time.Unix(0, filled).UTC().Format(time.DateTime))
	}
	// Those that have no day of their own go row by row, nearly all before anybody waits.
	for {
		tag, err := f.pool.Exec(ctx, `
			DELETE FROM telemetry.metric_points_1m_default WHERE ctid = ANY (ARRAY(
				SELECT ctid FROM telemetry.metric_points_1m_default WHERE bucket < $1 LIMIT 50000))`, until)
		if err != nil {
			return fmt.Errorf("delete the minutes that have no day: %w", err)
		}
		if tag.RowsAffected() < 50000 {
			break
		}
	}
	return f.drop(ctx, "metric_points_1m", func(tx pgx.Tx) error {
		var late bool
		if err := tx.QueryRow(ctx, "SELECT EXISTS (SELECT FROM telemetry.metric_late WHERE bucket < $1)", until).Scan(&late); err != nil {
			return err
		}
		if late {
			return errBusy
		}
		rows, err := tx.Query(ctx, "SELECT name FROM telemetry.metric_days d WHERE d.of = 'metric_points_1m' AND until <= $1", until)
		if err != nil {
			return err
		}
		names, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return err
		}
		for _, name := range names {
			if err := dropTable(ctx, tx, name); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, "DELETE FROM telemetry.metric_points_1m_default WHERE bucket < $1", until); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, "UPDATE telemetry.metric_minutes_kept SET since = greatest(since, $1)", until)
		return err
	})
}

// drop runs do while nobody reads, writes or fills the table, and with every late point
// filled that was stored before.
func (f *Filler) drop(ctx context.Context, table string, do func(tx pgx.Tx) error) (err error) {
	p := &pass{Filler: f, waits: true, filled: map[int64]int64{}}
	for try := range dropTries {
		if try > 0 {
			select {
			case <-time.After(time.Second):
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		if err = f.FillLate(ctx); err == nil {
			err = p.locked(ctx, func(tx pgx.Tx, _ map[int64]state) error {
				if _, err := tx.Exec(ctx, "SET LOCAL lock_timeout = '1s'"); err != nil {
					return err
				}
				if _, err := tx.Exec(ctx, "LOCK TABLE ONLY telemetry."+pgx.Identifier{table}.Sanitize()+" IN ACCESS EXCLUSIVE MODE"); err != nil {
					return err
				}
				return do(tx)
			})
		}
		var refused *pgconn.PgError
		if locked := errors.As(err, &refused) && refused.Code == "55P03"; !locked && !errors.Is(err, errBusy) {
			return err
		}
	}
	return err
}

func dropTable(ctx context.Context, tx pgx.Tx, name string) error {
	_, err := tx.Exec(ctx, "DROP TABLE IF EXISTS telemetry."+pgx.Identifier{name}.Sanitize())
	return err
}
