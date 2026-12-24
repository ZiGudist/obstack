package remotewrite

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// A metric whose type is not known waits for it. Prometheus sends the types once a
// minute, the first time a minute after it starts, so two minutes are enough for a new
// metric to get one. What has none by then is a gauge, as it is for Prometheus itself:
// the results of recording rules, for example, never get a type.
//
// A type that comes later than that is taken from then on, and nothing that is stored
// changes. The metric is then in the product's list twice, as a gauge until that
// minute and as a counter since, until retention has removed the gauge.
//
// The two minutes begin with first_seen and are read by the clock of the database, so
// every receiver sees them end at the same time.
const loadSQL = `
	SELECT name, type,
	       type = '' AND first_seen > now() - interval '2 minutes',
	       last_seen < now() - interval '1 hour'
	  FROM metric_types WHERE workspace_id = $1`

// The two writes. Each leaves a row alone that says the same already, unless it is
// more than an hour old and has to be kept from the retention sweep.
const (
	seenSQL = `
	INSERT INTO metric_types AS have (workspace_id, name, type)
	SELECT $1, name, '' FROM unnest($2::text[]) AS name
	    ON CONFLICT (workspace_id, name) DO UPDATE SET last_seen = now()
	 WHERE have.last_seen < now() - interval '1 hour'`

	learnSQL = `
	INSERT INTO metric_types AS have (workspace_id, name, type)
	SELECT $1, name, type FROM unnest($2::text[], $3::text[]) AS new (name, type)
	    ON CONFLICT (workspace_id, name) DO UPDATE SET type = excluded.type, last_seen = now()
	 WHERE have.type <> excluded.type OR have.last_seen < now() - interval '1 hour'`
)

const (
	// refresh is how often a receiver reads what the others have learned, and retry how
	// often it does while a metric in its hands waits.
	refresh = time.Minute
	retry   = 10 * time.Second

	// queryTimeout is well under the 30 seconds that Prometheus waits for an answer.
	queryTimeout = 5 * time.Second

	// maxNameBytes is what a name may have to be kept: the key's index takes 2,704
	// bytes for a row.
	maxNameBytes = 1024
)

// Types knows the type of every metric that the workspaces send by remote write. It
// keeps them in Postgres, and what it has read of them in memory.
type Types struct {
	pool *pgxpool.Pool
	// maxNames is how many names a workspace may have here, so that a sender with a new
	// name in every request does not fill the table. Metrics past it do not wait: they
	// are what their name says, or a gauge.
	maxNames int
	// Now is the clock that says how old what is in memory is. A field for the tests.
	Now func() time.Time

	mu         sync.Mutex
	workspaces map[string]*workspaceTypes
}

// workspaceTypes is one workspace's rows. Who holds turn owns the rest.
type workspaceTypes struct {
	turn   chan struct{}
	readAt time.Time
	names  map[string]metricType
}

type metricType struct {
	is      string // as in the table
	waiting bool   // it is empty, and has been for less than two minutes
	stale   bool   // the row has to be written again, to stay
}

// NewTypes returns the types that are kept in the accounts' Postgres.
func NewTypes(pool *pgxpool.Pool, maxNames int) *Types {
	return &Types{pool: pool, maxNames: maxNames, Now: time.Now, workspaces: map[string]*workspaceTypes{}}
}

// Learn keeps the types that a request names.
func (t *Types) Learn(ctx context.Context, workspaceID string, types map[string]string) error {
	if len(types) == 0 {
		return nil
	}
	ws, release, err := t.take(ctx, workspaceID)
	if err != nil {
		return err
	}
	defer release()
	if err := t.read(ctx, workspaceID, ws, refresh); err != nil {
		return err
	}
	var names []string
	for name, is := range types {
		if have, listed := ws.names[name]; !listed || have.is != is || have.stale {
			names = append(names, name)
		}
	}
	names = t.keepable(ws, names)
	if len(names) == 0 {
		return nil
	}
	values := make([]string, len(names))
	for i, name := range names {
		values[i] = types[name]
	}
	if err := t.write(ctx, learnSQL, workspaceID, names, values); err != nil {
		return err
	}
	for i, name := range names {
		ws.names[name] = metricType{is: values[i]}
	}
	return nil
}

// Kinds says what each of the names is stored as.
func (t *Types) Kinds(ctx context.Context, workspaceID string, names []string) (map[string]Kind, error) {
	ws, release, err := t.take(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	defer release()

	kinds, waiting := t.kinds(ws, names)
	maxAge := refresh
	if waiting {
		maxAge = retry
	}
	// With the database away, what has a type goes on without it.
	if err := t.read(ctx, workspaceID, ws, maxAge); err == nil {
		kinds, _ = t.kinds(ws, names)
	} else if waiting {
		return nil, err
	}

	var seen []string
	for _, name := range names {
		if have, listed := ws.names[name]; have.stale || !listed && kinds[name] == Waiting {
			seen = append(seen, name)
		}
	}
	if seen = t.keepable(ws, seen); len(seen) == 0 {
		return kinds, nil
	}
	if err := t.write(ctx, seenSQL, workspaceID, seen); err != nil {
		return nil, err
	}
	for _, name := range seen {
		have, listed := ws.names[name]
		ws.names[name] = metricType{is: have.is, waiting: have.waiting || !listed}
	}
	return kinds, nil
}

func (t *Types) kinds(ws *workspaceTypes, names []string) (kinds map[string]Kind, waiting bool) {
	kinds = make(map[string]Kind, len(names))
	for _, name := range names {
		kind := t.kind(ws, name)
		kinds[name] = kind
		waiting = waiting || kind == Waiting
	}
	return kinds, waiting
}

// kind goes by the type of the metric itself first: pg_stat_activity_count is a gauge.
func (t *Types) kind(ws *workspaceTypes, name string) Kind {
	own, listed := ws.names[name]
	switch {
	case own.is == typeCounter:
		return Counter
	case own.is != "" && own.is != typeUnknown:
		return Gauge
	case strings.HasSuffix(name, "_total"):
		return Counter
	case own.is == typeUnknown:
		return Gauge
	}
	for _, suffix := range []string{"_count", "_sum"} {
		if family, ok := strings.CutSuffix(name, suffix); ok {
			switch ws.names[family].is {
			case typeHistogram, typeSummary:
				return Counter
			}
		}
	}
	if listed && !own.waiting || !listed && len(t.keepable(ws, []string{name})) == 0 {
		return Gauge
	}
	return Waiting
}

// keepable is which of the names the table can take, in the order that every receiver
// writes them in, so that two never wait for each other.
func (t *Types) keepable(ws *workspaceTypes, names []string) []string {
	room := t.maxNames - len(ws.names)
	slices.Sort(names)
	return slices.DeleteFunc(names, func(name string) bool {
		if _, listed := ws.names[name]; listed {
			return false
		}
		if name == "" || len(name) > maxNameBytes || !utf8.ValidString(name) || strings.ContainsRune(name, 0) || room <= 0 {
			return true
		}
		room--
		return false
	})
}

func (t *Types) take(ctx context.Context, workspaceID string) (ws *workspaceTypes, release func(), err error) {
	t.mu.Lock()
	ws = t.workspaces[workspaceID]
	if ws == nil {
		ws = &workspaceTypes{turn: make(chan struct{}, 1)}
		t.workspaces[workspaceID] = ws
	}
	t.mu.Unlock()
	select {
	case ws.turn <- struct{}{}:
		return ws, func() { <-ws.turn }, nil
	case <-ctx.Done():
		return nil, nil, fmt.Errorf("wait for the types of the workspace's metrics: %w", ctx.Err())
	}
}

// read reads the workspace's rows if what is in memory is older than maxAge.
func (t *Types) read(ctx context.Context, workspaceID string, ws *workspaceTypes, maxAge time.Duration) error {
	// Round strips the monotonic reading, which may not advance while an instance is
	// paused.
	now := t.Now().Round(0)
	if ws.names != nil && now.Sub(ws.readAt) < maxAge {
		return nil
	}
	names, err := t.load(ctx, workspaceID)
	if err != nil {
		// The next try is after retry, so that not every request waits for a database
		// that does not answer.
		ws.readAt = now.Add(retry - refresh)
		return fmt.Errorf("read the types of the workspace's metrics: %w", err)
	}
	ws.names, ws.readAt = names, now
	return nil
}

func (t *Types) load(ctx context.Context, workspaceID string) (map[string]metricType, error) {
	ctx, cancel := context.WithTimeout(ctx, queryTimeout)
	defer cancel()
	rows, err := t.pool.Query(ctx, loadSQL, workspaceID)
	if err != nil {
		return nil, err
	}
	names := map[string]metricType{}
	var name string
	var have metricType
	_, err = pgx.ForEachRow(rows, []any{&name, &have.is, &have.waiting, &have.stale}, func() error {
		names[name] = have
		return nil
	})
	return names, err
}

func (t *Types) write(ctx context.Context, sql, workspaceID string, columns ...[]string) error {
	ctx, cancel := context.WithTimeout(ctx, queryTimeout)
	defer cancel()
	args := []any{workspaceID}
	for _, column := range columns {
		args = append(args, column)
	}
	if _, err := t.pool.Exec(ctx, sql, args...); err != nil {
		return fmt.Errorf("keep the types of the workspace's metrics: %w", err)
	}
	return nil
}
