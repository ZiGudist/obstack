# Vercel log-drain fixtures — provenance

Captured 2026-12-24 from the vendor's own published reference, verbatim. Not
hand-typed, not paraphrased (D254's bar), and not yet wire captures: a real
delivery requires a drain on a paid Vercel team. **D285 registers the upgrade:
these fixtures are re-validated against the first real delivery before any SOON
card flips, and a divergence is fixed before activation.**

| file | source | retrieved |
|---|---|---|
| `logs.json` | https://vercel.com/docs/drains/reference/logs — "JSON" format example | 2026-12-24 (page `lastUpdated: 2026-12-14`) |
| `logs.ndjson` | https://vercel.com/docs/drains/reference/logs — "NDJSON" format example | 2026-12-24 (page `lastUpdated: 2026-12-14`) |

Both examples are the same two entries: a `build`-source line with no trace
context, and a `lambda`-source line carrying `traceId`/`spanId` — which is
exactly the pair the correlation posture needs to be tested against (D254:
extract from the measured fields, infer nothing).

**What changed since the first capture (2026-08-23).** The JSON example is now a
bracketed array, as the page's prose always said; before, it was an unbracketed
sequence of objects. The dotted `trace.id`/`span.id` duplicates are gone from both
examples: the page now says that only some older drains to New Relic send them.
The receiver still reads both. The schema table also lists fields that neither
example carries, such as `customEnvironment`, `invocationId` and `proxy.wafAction`;
`vercel_test.go` covers those with a payload written from the table.

The signature check the receiver implements when `OBSTACK_VERCEL_DRAIN_SECRET`
is set (HMAC-SHA1 hex over the raw body) is the vendor's documented algorithm
from https://vercel.com/docs/drains/security, retrieved the same day (page
`lastUpdated: 2026-11-08`).
