// Package cron serves the service's loops as routes, for the serverless mode
// where no process lives long enough to hold a ticker. A scheduler calls each
// route on its own cadence with `Authorization: Bearer <secret>`; one call is one
// tick. The scheduler is Vercel Cron, whose three habits shape this: it sends
// GET, it does not retry a failed run, and it may deliver the same run twice.
package cron

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"log/slog"
	"net/http"
	"time"
)

// Prefix is where the routes live, outside /v1: they are not part of the API an
// exporter sees.
const Prefix = "/cron/"

// Timeout bounds one tick. It is under the platform's default limit of 300
// seconds so that a tick ends by its own decision, with its transaction rolled
// back or committed, rather than by the instance going away.
const Timeout = 270 * time.Second

// Job is one route: Prefix+Name runs Run once.
type Job struct {
	Name string
	Run  func(ctx context.Context) error
}

// Handler serves the jobs behind secret. An empty secret refuses every caller.
// The answer to a missing secret, a wrong one and an unconfigured one is the
// same 401.
func Handler(secret string, jobs ...Job) http.Handler {
	mux := http.NewServeMux()
	for _, job := range jobs {
		mux.HandleFunc("GET "+Prefix+job.Name, func(w http.ResponseWriter, r *http.Request) {
			if !authorized(secret, r.Header.Get("Authorization")) {
				answer(w, http.StatusUnauthorized, `{"error":"unauthorized"}`)
				return
			}
			ctx, cancel := context.WithTimeout(r.Context(), Timeout)
			defer cancel()
			start := time.Now()
			if err := job.Run(ctx); err != nil {
				slog.Error("cron tick failed", "job", job.Name, "took", time.Since(start), "error", err)
				answer(w, http.StatusInternalServerError, `{"error":"tick failed"}`)
				return
			}
			slog.Info("cron tick done", "job", job.Name, "took", time.Since(start))
			answer(w, http.StatusOK, `{"ok":true}`)
		})
	}
	return mux
}

// authorized compares digests, so neither the secret's bytes nor its length can
// be read off the timing.
func authorized(secret, header string) bool {
	if secret == "" {
		return false
	}
	want := sha256.Sum256([]byte("Bearer " + secret))
	got := sha256.Sum256([]byte(header))
	return subtle.ConstantTimeCompare(want[:], got[:]) == 1
}

func answer(w http.ResponseWriter, status int, body string) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	w.Write([]byte(body))
}
