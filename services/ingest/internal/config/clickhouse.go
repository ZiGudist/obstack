package config

import (
	"errors"
	"fmt"
	"net/url"

	"github.com/ClickHouse/clickhouse-go/v2"
)

// ClickHouseOptions reads CLICKHOUSE_DSN. What net/url says about an address that it
// cannot read repeats it, with the password, and this error ends up in a log.
func ClickHouseOptions(dsn string) (*clickhouse.Options, error) {
	opts, err := clickhouse.ParseDSN(dsn)
	var unreadable *url.Error
	if errors.As(err, &unreadable) {
		return nil, errors.New("CLICKHOUSE_DSN is not an address: in its password, % has to be written as %25, / as %2F, @ as %40 and # as %23")
	}
	if err != nil {
		return nil, fmt.Errorf("parse CLICKHOUSE_DSN: %w", err)
	}
	return opts, nil
}
