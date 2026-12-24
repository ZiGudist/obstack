// Package wake waits for a ClickHouse that pauses when nobody is using it. A
// managed service in that state fails or stalls the first connections, and those
// connections are what wakes it, so the scheduled jobs of the serverless mode ask
// here before their first statement. Without it a job that runs rarely could meet
// a paused server every time and never do its work.
package wake

import (
	"context"
	"fmt"
	"time"
)

const (
	// Limit is how long a job waits before it reports ClickHouse unreachable.
	Limit = time.Minute

	attemptTimeout = 10 * time.Second
	pause          = 2 * time.Second
)

// Pinger is the part of a ClickHouse connection this needs.
type Pinger interface {
	Ping(ctx context.Context) error
}

// ClickHouse pings until the server answers, limit passes, or ctx ends.
func ClickHouse(ctx context.Context, conn Pinger, limit time.Duration) error {
	ctx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	for {
		attemptCtx, cancelAttempt := context.WithTimeout(ctx, attemptTimeout)
		err := conn.Ping(attemptCtx)
		cancelAttempt()
		if err == nil {
			return nil
		}
		select {
		case <-time.After(pause):
		case <-ctx.Done():
			return fmt.Errorf("clickhouse did not answer within %s: %w", limit, err)
		}
	}
}
