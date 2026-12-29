# The traces-list search contract (D44 / D45 / D50)

One contract, two implementations, written down exactly once — here. Both cite
this file and a fork between them is the parity bug T1 exists to close (D13):

- **live**: `queries/traces.ts` — `queryTraceSearch` and its SQL builders
- **mock**: `data.ts` — `mockMatches` / `mockSearchTraces`

## Free text (D45)

- **Terms**: the query is whitespace-split into terms (`splitSearchTerms` —
  both implementations tokenize through that one function); an empty query is
  no free-text constraint. Of a longer text the first 100 words are looked for.
- **Matching**: case-insensitive substring. A term matches a trace if ANY field
  in the trace's reach set contains it; **AND across terms** — every term must
  match, each on any field independently.
- **Reach set**: summary fields (root name, trace id, models, services) ∪ span
  `name` ∪ span `prompt`/`completion` ∪ log `body` ∪ log `prompt`/`completion`
  — **trace-carrying rows only** (`trace_id != ''`). Trace-less logs are
  unreachable from the traces list by construction; they belong to `/app/logs`
  search, where D42 carrier rows are additionally excluded from render, count
  AND match (D51 — that exclusion is documented at the logs query site).
- **D42 content-carrier rows ARE in the reach** (D45): D42(d) is a *display*
  rule — bodyless carriers never render as rail rows — but the carrier row is
  where event-form prompt content physically lives, and the UI displays that
  content folded into `LlmDetail`, so search must find it. Excluding carriers
  would make every event-form trace unfindable by its own visible prompt.
- **Row source vs reach** (PRD §7:94 / §8:115 as amended by D45): list rows,
  totals and every structured filter but the attributes come from
  `trace_summaries` alone. The span/log legs, and the attributes' one below, are
  trace-id **semi-joins** that return ids, never rows — "never scans spans" means
  "never builds list rows from spans". Two reads
  of the page's own ids add to its rows. A trace whose caller sent nothing has no
  root in its summary, so `queries/trace-roots.ts` reads its top span: that name
  is a span `name`, which the reach already holds. And `queries/missing-calls.ts`
  counts the calls that the row's tokens and cost leave out.
- **Mock mapping of the reach**: `Trace.rootName`/`id`/`models`/`services` ∪
  `spans[].name` ∪ `spans[].llm.prompt`/`.completion` ∪ trace-carrying
  `logs[].body`. The mock data model has no separate carrier rows — event-form
  content already lives on `llm`, which is exactly where the live read folds it
  (D42(d)) — so the two reaches are equivalent.
- **Case folding (D56)**: case-insensitivity is **Unicode simple case
  folding** in both modes — live via ClickHouse `positionCaseInsensitiveUTF8`
  in every free-text predicate, mock via JS `toLowerCase` — so `café` finds
  `CAFÉ` identically in both (probed live+mock in the integration parity
  suite). One agreed BOTH-mode limitation: locale-dependent mappings such as
  the Turkish dotted İ do not fold (`istanbul` matches `İSTANBUL` in neither
  mode); simple folding, not locale folding, is the contract. The Postgres
  store (`OBSTACK_TELEMETRY_STORE=postgres`, `ILIKE` over `pg_c_utf8`) folds
  the same letters and a few more: İ to i, the titlecase digraphs (ǅ), and
  the case pairs of Georgian and Cherokee that ClickHouse's older Unicode
  tables lack. There a search can find more, never less. Caveat: on
  invalid UTF-8 input ClickHouse's UTF8 functions have undefined match
  behavior (no crash); OTLP strings are protobuf-UTF-8, so valid input is the
  ingest contract.

## Structured filters (PRD §8, server-side in both modes)

`service` (exact membership in the trace's services), `status` (ok/error/all),
duration (`minMs`), `model` (exact membership in models), cost range
(`minCostUsd`/`maxCostUsd`; max absent or negative = unbounded), time range
(below). Never re-filtered client-side (D13) — one predicate, applied where the
data lives.

## Attributes

`attributes` holds names of span attributes and a value for each: `user.id` = `42`.

- **Matching**: a trace matches when a span of it carries that attribute with
  exactly that value: the same letters in the same case, blanks included, and never
  a part of it. With several, all have to match, each on any span.
- **Every value is text.** Ingest writes each attribute as its text, to both stores,
  so `42` finds the number 42, `true` the boolean and `0.41` the double. The mock
  compares `String(value)`.
- **An empty value is not a filter**, in the URL, in the tools and in the links.
  ClickHouse answers `''` for an attribute that is not there, so asking for an empty
  one would mean something else in each store.
- **Reach**: `spans.attributes`, which is what the span's detail shows, and nothing
  else. Resource attributes, log attributes and the content columns are out. A prompt or
  an answer that ingest moved off a model call to its own column cannot be asked for
  by its attribute's name.
- **Bounds**: at most 5 attributes (`MAX_ATTRIBUTE_FILTERS`), 200 characters for a
  name and 500 for a value. The page drops what is over them, and its bar shows the
  ones that apply. The tools refuse the call.
- **One leg for all of them**: one trace-id semi-join reads the window's spans once,
  however many attributes there are. The name is a bound parameter like the value,
  because a customer's code chose it.
- **The names on offer** in the bar, and in "cost by" on Costs, are those on the newest
  2,000 spans of the range (`queries/attribute-names.ts`), users and customers first.
  `suggestedNames` in `lib/attribute-names.ts` has the rule. It decides what is offered
  and never what matches: every name can be typed.

## Time bound (D50)

- Every traces-list query carries an **explicit time bound**: trace start
  (`min(min_start)` live, `startedAt` mock) within the last `rangeMs`, default
  6 hours (`DEFAULT_TRACE_RANGE_MS` — the one product-wide default, matching
  `getOverview`'s default range and the shipped header copy).
- **Reference clock per mode**: the query's execution time in live mode; the
  mock clock `NOW` (`mock/generate.ts`) in mock mode — mock traces are
  generated behind `NOW`, so a wall-clock reference would empty
  every mock surface (F6/F7).
- **How far back**: the page offers what the workspace keeps
  (`lib/look-back.ts`), and shows that much for an address that asks for more.
- **Too long**: the store stops a search after 30 seconds, and the page says so in
  its list, because an empty list would say that nothing matches. The names that the
  filters of the logs page offer get one second (`OPTIONS_TIMEOUT_S`,
  `queries/logs.ts`): they are in every line of the window, and the lines don't wait
  for them.
- **Text, on Postgres**: at most the last 7 days, for the page, the assistant and
  an MCP client alike. `searchedRangeMs` (`look-back.ts`) shortens a longer range
  before the search, and each of them says so: the page above its list,
  `query_traces` in `notes`. Attributes without a text keep the whole range: they
  read the spans, but no prompt and no log line.
- The reference clock is sampled **once per request** and bound into both the
  page and the count query, so the two always evaluate the same predicate.

## Totals, order, pages (D44)

- Offset/limit pages of `TRACE_PAGE_SIZE` rows; the page number is 1-based and
  lives in the URL.
- The total is the **exact FILTERED total**: a count over the same grouped,
  filtered predicate the page uses (`SELECT count() FROM (<grouped, filtered
  subquery>)` live, or `count(*) OVER ()` on the page itself for a text or
  attributes on Postgres; `matched.length` mock) — never the page length, never an
  unfiltered read.
- **Deterministic order**: trace start descending, then trace id ascending as
  the mandatory tie-break — offset paging over a tie-unstable sort returns
  overlapping pages after a merge. Mock compares ids by codepoint to match
  ClickHouse `String` order.
