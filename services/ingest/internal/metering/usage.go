package metering

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

// Usage is what one export adds to the counts, for a store that keeps its rows in
// the same Postgres and writes both in one transaction. Nothing of it passes
// through a Meter, so nothing of it can be lost with the process.
type Usage struct {
	WorkspaceID, KeyID string

	Spans, Logs int64 // accepted, and billed
	Points      int64 // metric points accepted; never billed (D368)

	DroppedDecode, DroppedUnsupported, DroppedQuota, DroppedCardinality int64

	Refusal string // why, as RecordRefusal takes it
}

// Queue adds the counts to b as the UPSERTs a Meter's flush would write.
//
// Queue it after the rows. Every export of a workspace updates the same ledger
// row, which stays locked until the transaction ends; last in a batch, that is the
// time Postgres takes to commit, and no round trip to this process is part of it.
func (u Usage) Queue(b *pgx.Batch) {
	m := newMeter(nil) // for its buckets and its rules about blank ids
	m.RecordAccepted(u.WorkspaceID, u.KeyID, u.Spans, u.Logs)
	m.RecordAcceptedMetrics(u.WorkspaceID, u.KeyID, u.Points)
	m.RecordDropped(u.WorkspaceID, u.KeyID, DropDecode, u.DroppedDecode)
	m.RecordDropped(u.WorkspaceID, u.KeyID, DropUnsupported, u.DroppedUnsupported)
	m.RecordDropped(u.WorkspaceID, u.KeyID, DropQuota, u.DroppedQuota)
	m.RecordDropped(u.WorkspaceID, u.KeyID, DropCardinality, u.DroppedCardinality)
	m.RecordRefusal(u.WorkspaceID, u.KeyID, u.Refusal)
	m.take().upserts(func(_, sql string, args ...any) error { //nolint:errcheck // queueing cannot fail
		b.Queue(sql, args...)
		return nil
	})
}

// TrimWindows deletes the minute buckets past windowRetention. A flush does it on
// its way; where Usage carries the counts there is seldom anything to flush.
func (m *Meter) TrimWindows(ctx context.Context) error {
	cutoff := m.now().UTC().Add(-windowRetention).Truncate(time.Minute)
	if _, err := m.pool.Exec(ctx, windowTrimSQL, cutoff, refusalCutoff(cutoff)); err != nil {
		return fmt.Errorf("api key health window trim: %w", err)
	}
	return nil
}
