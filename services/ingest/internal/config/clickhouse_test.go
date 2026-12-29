package config

import (
	"strings"
	"testing"
)

func TestAnUnreadableAddressIsNotRepeated(t *testing.T) {
	for _, dsn := range []string{
		"clickhouse://obstack:not%a-real-one@clickhouse:9000/obstack",
		"clickhouse://obstack:not/a-real-one@clickhouse:9000/obstack",
		"clickhouse://obstack:not a-real-one\n@clickhouse:9000/obstack",
	} {
		_, err := ClickHouseOptions(dsn)
		if err == nil || strings.Contains(err.Error(), "not") && strings.Contains(err.Error(), "a-real-one") {
			t.Errorf("ClickHouseOptions(%q) = %v, want an error without the password", dsn, err)
		}
	}
	opts, err := ClickHouseOptions("clickhouse://obstack:50%25%2F50@clickhouse:9000/obstack")
	if err != nil || opts.Auth.Password != "50%/50" {
		t.Errorf("a password written with percent codes: %v, %v", opts, err)
	}
}
