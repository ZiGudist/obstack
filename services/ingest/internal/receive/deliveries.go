package receive

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"go.opentelemetry.io/collector/pdata/plog"

	"github.com/ZiGudist/obstack/services/ingest/internal/auth"
	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/shape"
)

// What the Vercel and the CloudWatch route share. Their protocols have no word for "a
// part of this was refused": every answer but a 200 makes the sender bring the whole
// delivery again, the good entries with it, and an entry that cannot be stored now never
// can be. So a delivery that is JSON is a 200 whatever its entries are, and who learns of
// the refused ones is the owner of the key, on the Connections page.
//
// How often Vercel tries again, and after which statuses, is not in its documentation
// (vercel.com/docs/drains/using-drains, read on 2026-12-25). It says that there are
// automatic retries, that a delivery which failed after them counts against the drain,
// and that more than 80% and 50 failures in an hour mark it as errored. Lambda runs a
// forwarder that threw two more times.

// unreadEntries is the entries of one delivery that are not what the vendor documents.
type unreadEntries struct {
	count int
	field string // of the first one, a name from our own struct; empty when it is no object
	why   string // instead of field: what is wrong with the first
}

func (u unreadEntries) message() string {
	switch {
	case u.count == 0:
		return ""
	case u.why != "":
		return fmt.Sprintf("Log lines rejected. %d: %s.", u.count, u.why)
	case u.field == "":
		return fmt.Sprintf("Entries rejected. %d: the first is not a JSON object.", u.count)
	}
	return fmt.Sprintf("Entries rejected. %d (first field: %.100q): its type is not the one in the sender's documentation.", u.count, u.field)
}

// readEntries reads each entry by itself, so that one of a wrong type costs no other.
func readEntries[T any](raw []json.RawMessage) (entries []T, unread unreadEntries) {
	if over := len(raw) - shape.MaxRecords; over > 0 {
		unread = unreadEntries{count: over, why: fmt.Sprintf("one delivery can have at most %d", shape.MaxRecords)}
		raw = raw[:shape.MaxRecords]
	}
	entries = make([]T, 0, len(raw))
	for _, one := range raw {
		var entry T
		field, ok := "", bytes.HasPrefix(one, []byte("{")) // null would read as an empty entry
		if ok {
			err := json.Unmarshal(one, &entry)
			var wrongType *json.UnmarshalTypeError
			if errors.As(err, &wrongType) {
				field = wrongType.Field
			}
			ok = err == nil
		}
		if ok {
			entries = append(entries, entry)
			continue
		}
		if unread.count++; unread.count == 1 {
			unread.field = field
		}
	}
	return entries, unread
}

// deliver stores what could be read of a delivery and answers it.
func (s *Server) deliver(w http.ResponseWriter, r *http.Request, identity auth.Identity, ld plog.Logs, unread unreadEntries) {
	rejected, err := s.consumeLogRecords(auth.ContextWithIdentity(r.Context(), identity), identity, ld, unread)
	if err != nil {
		httpStatus, _, message := s.refuseStore(w, identity, err)
		writeJSONError(w, httpStatus, message)
		return
	}
	writeDelivered(w, unread.count+rejected.Total(), refusalOf(unread, rejected))
}

// refusalOf is one sentence, or two, for everything that one delivery lost.
func refusalOf(unread unreadEntries, rejected mapping.Rejected) string {
	return strings.TrimSpace(unread.message() + " " + rejected.Message())
}

// writeDelivered also says what was refused, for somebody who tries the route by hand.
func writeDelivered(w http.ResponseWriter, refused int, message string) {
	if refused == 0 {
		writeJSONOK(w)
		return
	}
	body, err := json.Marshal(struct {
		OK      bool   `json:"ok"`
		Refused int    `json:"refused"`
		Message string `json:"message"`
	}{true, refused, message})
	if err != nil {
		body = nil
	}
	w.Header().Set("Content-Type", contentTypeJSON)
	w.WriteHeader(http.StatusOK)
	w.Write(body)
}
