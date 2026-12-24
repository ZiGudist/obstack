package cron

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
)

const secret = "0123456789abcdef"

func call(h http.Handler, method, path, authorization string) int {
	req := httptest.NewRequest(method, path, nil)
	if authorization != "" {
		req.Header.Set("Authorization", authorization)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec.Code
}

func TestHandler(t *testing.T) {
	runs := 0
	jobs := []Job{
		{Name: "works", Run: func(context.Context) error { runs++; return nil }},
		{Name: "fails", Run: func(context.Context) error { return errors.New("clickhouse is asleep") }},
	}
	h := Handler(secret, jobs...)

	for _, header := range []string{"", secret, "Bearer", "Bearer ", "bearer " + secret, "Bearer " + secret + "x", "Bearer 0123456789abcdeF"} {
		if got := call(h, "GET", "/cron/works", header); got != http.StatusUnauthorized {
			t.Errorf("Authorization %q = %d, want 401", header, got)
		}
	}
	// Unconfigured is shut, including to whoever sends the empty secret back.
	for _, header := range []string{"", "Bearer ", "Bearer " + secret} {
		if got := call(Handler("", jobs...), "GET", "/cron/works", header); got != http.StatusUnauthorized {
			t.Errorf("no secret configured, Authorization %q = %d, want 401", header, got)
		}
	}
	if runs != 0 {
		t.Fatalf("refused calls ran the job %d times", runs)
	}

	if got := call(h, "GET", "/cron/works", "Bearer "+secret); got != http.StatusOK || runs != 1 {
		t.Errorf("authorized call = %d after %d runs, want 200 after 1", got, runs)
	}
	if got := call(h, "GET", "/cron/fails", "Bearer "+secret); got != http.StatusInternalServerError {
		t.Errorf("failed tick = %d, want 500", got)
	}
	if got := call(h, "GET", "/cron/other", "Bearer "+secret); got != http.StatusNotFound {
		t.Errorf("unknown job = %d, want 404", got)
	}
}
