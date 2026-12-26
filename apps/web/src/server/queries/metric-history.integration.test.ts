import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import type { Client } from "pg";
import { VALID_AGGS, type MetricRange } from "@/lib/metrics-types";
import { SERVER_RANGES, type ServerRange } from "@/lib/server-history";
import { forWorkspace } from "@/server/clickhouse";
import { ownDatabase } from "@/server/testing/own-database";

// run with: npm test --workspace apps/web -- metric-history
//
// Postgres keeps metrics by five minutes and by a quarter of an hour beside the minutes
// (telemetrymigrations/0004). Wherever that history ends, every reader has to say what it
// says from the minutes alone. This suite fills the history itself, with the plainest SQL
// that keeps the contract, and moves its end, so it has a database of its own. It is about
// Postgres in either run of the suites.

const DSN = process.env.OBSTACK_TEST_POSTGRES_DSN;

const MINUTE = 60;
const QUARTER = 15 * MINUTE;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Math.floor(Date.now() / 1000);
/** The clock of the charts, nine and a half minutes into a quarter: both kinds of interval are running. */
const CLOCK = Math.floor(NOW / QUARTER) * QUARTER + 9 * MINUTE + 30;

// ---- what was sent ----------------------------------------------------------

/** The same numbers in every run. */
let state = 7;
const random = () => (state = (state * 48271) % 2147483647) / 2147483647;
const upTo = (n: number) => Math.floor(random() * (n + 1));

type Type = "gauge" | "sum" | "histogram";
type Reading = { value: number } | { bounds: number[]; bucket_counts: number[]; h_sum: number; h_count: number };

/** Seconds as the store has them, for a statement. */
const ns = (atS: number) => `${atS}000000000`;
const newWorkspace = () => `ws_it_${randomBytes(4).toString("hex")}`;
const hashes = new Map<string, number>();
const points: object[] = [];

/** One point of a series at each of `at`, seconds since the epoch. */
function send(workspace_id: string, name: string, type: Type, attributes: Record<string, string>, at: number[], read: (atS: number) => Reading) {
  const series = JSON.stringify([workspace_id, name, type, attributes]);
  if (!hashes.has(series)) hashes.set(series, hashes.size + 1);
  for (const atS of at) {
    const timestamp = `${new Date(atS * 1000).toISOString().slice(0, 19).replace("T", " ")}.000000000`;
    points.push({ workspace_id, name, type, unit: "1", service: "it", series_hash: hashes.get(series), timestamp, attributes, ...read(atS) });
  }
}

/** Every so many minutes, from `from` up to `to`. */
const every = (minutes: number, from: number, to: number) => {
  const first = Math.ceil(from / MINUTE) * MINUTE;
  return Array.from({ length: Math.max(0, Math.ceil((to - first) / (minutes * MINUTE))) }, (_, i) => first + i * minutes * MINUTE);
};

const histogram = (bounds: number[], bucket_counts: number[]): Reading => {
  const h_count = bucket_counts.reduce((sum, n) => sum + n, 0);
  return { bounds, bucket_counts, h_sum: h_count * random(), h_count };
};
const ordinary = (bounds: number[]) => () => histogram(bounds, Array.from({ length: bounds.length + 1 }, () => upTo(9)));
const exponential = () => histogram([], Array.from({ length: 467 }, (_, i) => (i > 180 && i < 220 ? upTo(3) : 0)));

// ---- the history --------------------------------------------------------------

/** What ingest's job makes of the minutes: every interval that starts before `untilS`. */
async function fill(client: Client, untilS: number) {
  for (const step of [5, 15]) {
    const filled = Math.floor(untilS / (step * MINUTE)) * step * MINUTE;
    await client.query(`
      TRUNCATE telemetry.metric_points_${step}m;
      WITH minutes AS MATERIALIZED (
          SELECT *, telemetry.interval_start(bucket, ${step}) AS start
            FROM telemetry.metric_points_1m
           WHERE telemetry.interval_start(bucket, ${step}) < ${ns(filled)}
      ), kinds AS (
          SELECT DISTINCT ON (workspace_id, series_hash, start) *
            FROM (SELECT workspace_id, series_hash, start, cardinality(hist_counts) AS size, max(bounds) AS bounds,
                         telemetry.sum_counts(hist_counts) AS hist_counts, sum(h_count) AS samples
                    FROM minutes
                   GROUP BY workspace_id, series_hash, start, cardinality(hist_counts), bounds = '{}') AS every
           ORDER BY workspace_id, series_hash, start, size > 0 DESC, samples DESC, size
      ), sums AS (
          SELECT workspace_id, series_hash, start, sum(sum_delta) AS sum_delta, sum(points) AS points,
                 min(gauge_min) AS gauge_min, max(gauge_max) AS gauge_max,
                 (array_agg(gauge_last ORDER BY bucket DESC))[1] AS gauge_last, max(gauge_last_at) AS gauge_last_at,
                 sum(h_sum) AS h_sum, sum(h_count) AS h_count,
                 min(bucket) AS first_minute, max(bucket) AS last_minute, count(*) AS minutes
            FROM minutes
           GROUP BY workspace_id, series_hash, start
      )
      INSERT INTO telemetry.metric_points_${step}m (
          workspace_id, series_hash, bucket, sum_delta, points, gauge_min, gauge_max, gauge_last, gauge_last_at,
          h_sum, h_count, first_minute, last_minute, minutes, bounds, hist_counts)
      SELECT workspace_id, series_hash, start, sum_delta, points, gauge_min, gauge_max, gauge_last, gauge_last_at,
             h_sum, h_count, first_minute, last_minute, minutes, bounds, hist_counts
        FROM sums JOIN kinds USING (workspace_id, series_hash, start);
      UPDATE telemetry.metric_history SET filled_until = ${ns(filled)} WHERE step_minutes = ${step};
      ANALYZE telemetry.metric_points_${step}m`);
  }
}

/** The same answer, but for the last digits of a sum that was added up in another order. */
function same(actual: unknown, wanted: unknown, what: string) {
  if (typeof wanted === "number" && typeof actual === "number") {
    assert.ok(Math.abs(actual - wanted) <= 1e-9 * Math.abs(wanted), `${what}: ${actual}, want ${wanted}`);
  } else if (wanted !== null && typeof wanted === "object" && actual !== null && typeof actual === "object") {
    assert.deepEqual(Object.keys(actual), Object.keys(wanted), what);
    for (const [key, value] of Object.entries(wanted)) same((actual as Record<string, unknown>)[key], value, `${what}.${key}`);
  } else {
    assert.equal(actual, wanted, what);
  }
}

test("the readers of metrics say the same wherever the history on Postgres ends", async (t) => {
  if (!DSN) return t.skip("OBSTACK_TEST_POSTGRES_DSN is unset (CONTRIBUTING.md)");
  const own = await ownDatabase(DSN);
  process.env.OBSTACK_TEST_TELEMETRY_STORE = "postgres";
  process.env.OBSTACK_TEST_POSTGRES_DSN = own.dsn;
  const { seed } = await import("@/server/testing/telemetry");
  t.after(async () => {
    await seed.close();
    await own.drop();
  });
  const { queryMetricSeries } = await import("./metrics");
  const { queryInfraSnapshot } = await import("./infra");
  const { queryServerPage } = await import("./server-history");

  const store = async () => {
    for (let i = 0; i < points.length; i += 20_000) {
      await seed.insert({ table: "metric_points", format: "JSONEachRow", values: points.slice(i, i + 20_000) });
    }
    points.length = 0;
    await own.client.query("ANALYZE telemetry.metric_points_1m, telemetry.metric_series");
  };
  const deleteMinutes = async (beforeS: number) => {
    const { rowCount } = await own.client.query(`DELETE FROM telemetry.metric_points_1m WHERE bucket < ${ns(beforeS)}`);
    assert.ok(rowCount! > 0);
  };
  const again = async <Answer>(run: () => Promise<Answer>, ends: Record<string, number>, what: string): Promise<Answer> => {
    await fill(own.client, 0);
    const minutesAlone = await run();
    for (const [where, untilS] of Object.entries(ends)) {
      await fill(own.client, untilS);
      same(await run(), minutesAlone, `${what}, filled ${where}`);
    }
    return minutesAlone;
  };

  await t.test("charts: every type and aggregation, on every range", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: CLOCK * 1000 });
    const ws = newWorkspace();
    // Longer than a day, and on into the time that has not arrived yet.
    const all = (minutes: number) => every(minutes, CLOCK - 26 * HOUR, CLOCK + 5 * MINUTE);
    for (const [type, name] of [["gauge", "cpu"], ["sum", "bytes"]] as const) {
      const value = () => ({ value: random() * 100 });
      send(ws, name, type, { host: "a", disk: "1" }, all(1), value);
      send(ws, name, type, { host: "a", disk: "1" }, all(3).map((s) => s + 20), value);
      send(ws, name, type, { host: "a", disk: "2" }, all(4), value);
      send(ws, name, type, { host: "b" }, every(1, CLOCK - 20 * HOUR, CLOCK - 3 * HOUR), value);
      send(ws, name, type, { host: "c" }, all(37), value);
    }
    const few = [0.1, 0.5, 1, 5];
    const many = Array.from({ length: 20 }, (_, i) => i + 1);
    send(ws, "latency", "histogram", { host: "a", path: "/" }, all(1), ordinary(few));
    send(ws, "latency", "histogram", { host: "a", path: "/b" }, all(3), ordinary(few));
    send(ws, "latency", "histogram", { host: "b" }, all(2), ordinary(many));
    send(ws, "rpc", "histogram", { host: "a" }, all(4), exponential);
    send(ws, "rpc", "histogram", { host: "b" }, all(7), exponential);
    send(ws, "rpc", "histogram", { host: "b", old: "yes" }, all(9), ordinary(few));
    // One series that changes its kind, for good and back and forth.
    const change = CLOCK - 4 * HOUR;
    send(ws, "moved", "histogram", { host: "a" }, all(2), (s) => (s < change ? ordinary(few)() : ordinary(many)()));
    send(ws, "mixed", "histogram", { host: "a" }, all(1), (s) => (s % (5 * MINUTE) === 0 ? histogram([1, 2], [2, 2, 2]) : histogram(few, [1, 5, 9, upTo(4), 1])));
    send(ws, "mixed", "histogram", { host: "b" }, all(1), (s) => (s % (2 * MINUTE) === 0 ? { bounds: [], bucket_counts: [], h_sum: 90, h_count: 1000 } : ordinary(few)()));
    // And what a chart has to choose from, as in histogram-kinds.
    const cases: { name: string; histograms: { bounds: number[]; size: number; counts: Record<string, number>; values: number }[] }[] = JSON.parse(
      readFileSync(path.resolve(import.meta.dirname, "../../../../../services/ingest/internal/alerting/testdata/histogram-fixtures.json"), "utf8"),
    );
    for (const { name, histograms } of cases) {
      histograms.forEach(({ bounds, size, counts, values }, i) =>
        send(ws, name, "histogram", { host: String(i) }, all(6), () => ({
          bounds, bucket_counts: Array.from({ length: size }, (_, bucket) => counts[bucket] ?? 0), h_sum: 1, h_count: values,
        })),
      );
    }
    await store();

    const metrics: [string, Type][] = [["cpu", "gauge"], ["bytes", "sum"], ...["latency", "rpc", "moved", "mixed", ...cases.map((c) => c.name)].map((name) => [name, "histogram"] as [string, Type])];
    const asked = (["1h", "6h", "24h"] as MetricRange[]).flatMap((range) =>
      metrics.flatMap(([metric, type]) =>
        VALID_AGGS[type].flatMap((agg) => {
          const chart = (groupBy: string | null, filters: Record<string, string>) => ({ metric, type, range, agg, groupBy, filters });
          if (cases.some((c) => c.name === metric)) return [chart(null, {})];
          // Series that send two kinds each are only the same one by one: see the next test.
          return [...(metric === "mixed" ? [] : [chart(null, {})]), chart("host", {}), chart(null, { host: "a" })];
        }),
      ),
    );
    const charts = async () =>
      Object.fromEntries(await Promise.all(asked.map(async (chart) => [JSON.stringify(chart), await queryMetricSeries(forWorkspace(ws), chart)] as const)));
    const wanted = await again(
      charts,
      {
        "to before the ranges": CLOCK - 30 * HOUR,
        "to within the day": CLOCK - 9 * HOUR - 7 * MINUTE,
        "to within the six hours": CLOCK - 2 * HOUR - 4 * MINUTE,
        "to an interval that is not the last": CLOCK - 20 * MINUTE,
        "to the last interval that is over": CLOCK,
        "and the running interval too": CLOCK + QUARTER,
      },
      "charts",
    );
    for (const [chart, { series }] of Object.entries(wanted)) {
      assert.ok(series.some((s) => s.points.filter((p) => p.v !== null).length > 1), `${chart} shows something`);
    }

    await fill(own.client, CLOCK);
    await deleteMinutes(Math.floor(CLOCK / QUARTER) * QUARTER - HOUR);
    same(await charts(), wanted, "charts without the minutes of the history");
  });

  await t.test("the one thing a chart cannot know from the history: the smaller kind of a series that sent two in one interval", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: CLOCK * 1000 });
    const ws = newWorkspace();
    const start = Math.floor(CLOCK / QUARTER) * QUARTER - QUARTER;
    // Of four bounds 60 values and of two 40 in the first series, and 50 more of two in the second.
    send(ws, "both", "histogram", { host: "a" }, [start], () => histogram([10, 20, 30, 40], [0, 60, 0, 0, 0]));
    send(ws, "both", "histogram", { host: "a" }, [start + MINUTE], () => histogram([1, 2], [0, 40, 0]));
    send(ws, "both", "histogram", { host: "b" }, [start], () => histogram([1, 2], [0, 50, 0]));
    await store();
    const p50 = async () =>
      (await queryMetricSeries(forWorkspace(ws), { metric: "both", type: "histogram", range: "24h", agg: "p50", groupBy: null, filters: {} })).series[0].points.flatMap((p) => p.v ?? []);
    await fill(own.client, 0);
    assert.deepEqual(await p50(), [1.5], "90 values of two bounds");
    await fill(own.client, CLOCK);
    assert.deepEqual(await p50(), [15], "the 40 are not in the history, so it is 50 against 60, and not against 100");
  });

  await t.test("Infrastructure: which containers there are, their restarts and the peaks of the day", async () => {
    const ws = newWorkspace();
    // The day's first minutes. The two next to its start are left out: they could leave
    // the day while this runs.
    const start = Math.ceil((NOW - DAY) / MINUTE) * MINUTE;
    const minutes = (from: number, to: number) => every(1, from, to).filter((s) => s < start || s > start + MINUTE);
    const whole = minutes(start - 40 * MINUTE, NOW - MINUTE);
    const container = (name: string) => ({ "host.name": "docker-1", "container.name": name });
    const memory = "container.memory.usage.total";
    send(ws, "system.memory.utilization", "gauge", { "host.name": "docker-1", state: "used" }, whole.slice(-5), () => ({ value: 0.5 }));
    send(ws, memory, "gauge", container("runs"), whole, () => ({ value: 100 }));
    send(ws, "container.restarts", "sum", container("runs"), whole, () => ({ value: upTo(1) }));
    send(ws, memory, "gauge", container("stopped"), minutes(NOW - 5 * HOUR, NOW - 4 * HOUR), () => ({ value: 100 }));
    send(ws, "container.restarts", "sum", container("stopped"), minutes(NOW - 5 * HOUR, NOW - 4 * HOUR), () => ({ value: 1 }));
    send(ws, memory, "gauge", container("job"), minutes(NOW - 6 * HOUR, NOW - 6 * HOUR + 4 * MINUTE), () => ({ value: 100 }));
    // Ten minutes make a container that is listed. This one had nine of them in the day.
    send(ws, memory, "gauge", container("nine"), minutes(start - 5 * MINUTE, start + 11 * MINUTE), () => ({ value: 100 }));
    send(ws, memory, "gauge", container("ten"), minutes(start - 5 * MINUTE, start + 12 * MINUTE), () => ({ value: 100 }));
    for (const [name, at] of [["busy", whole], ["new", minutes(NOW - 11 * HOUR, NOW - MINUTE)], ["old", minutes(NOW - 13 * HOUR, NOW - MINUTE)]] as const) {
      const pod = { "k8s.namespace.name": "shop", "k8s.pod.name": name, "k8s.container.name": "app", "k8s.node.name": "node-a" };
      // The highest value of all was before the day began.
      send(ws, "container.memory.working_set", "gauge", pod, at, (s) => ({ value: s < start ? 999 : name === "busy" ? 80 + random() * 15 : 10 + random() }));
      send(ws, "container.cpu.usage", "gauge", pod, at, () => ({ value: 0.5 + random() / 2 }));
      send(ws, "k8s.container.memory_limit", "gauge", pod, at.slice(-3), () => ({ value: 100 }));
      send(ws, "k8s.container.cpu_limit", "gauge", pod, at.slice(-3), () => ({ value: 1 }));
    }
    await store();

    const page = () => queryInfraSnapshot(forWorkspace(ws));
    const wanted = await again(
      page,
      {
        "to before the day": NOW - 30 * HOUR,
        "to within the first quarter": NOW - DAY + MINUTE,
        "to within the day": NOW - 5 * HOUR,
        "to the last interval that is over": NOW,
      },
      "Infrastructure",
    );
    const listed = wanted.servers[0].containers!.list;
    assert.deepEqual(wanted.notRead, []);
    assert.deepEqual(listed.map((c) => c.name), ["runs", "stopped", "ten"]);
    assert.ok(listed[0].restarts! > 600 && listed[1].restarts === 60, `restarts ${listed.map((c) => c.restarts)}`);
    assert.deepEqual(
      wanted.recs.map((r) => `${r.pod}: ${r.kind}`).sort(),
      ["busy: cpu-near-limit", "busy: memory-near-limit", "new: cpu-near-limit", "old: cpu-near-limit", "old: memory-limit-oversized"],
    );

    // The minutes of the first quarter and of the last hour are still needed, and none between.
    await fill(own.client, NOW);
    await own.client.query(`DELETE FROM telemetry.metric_points_1m WHERE bucket BETWEEN ${ns(start + QUARTER)} AND ${ns(NOW - HOUR)}`);
    same(await page(), wanted, "Infrastructure without the minutes of the history");
  });

  await t.test("the page of a server, one that reports and ones that went quiet", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: CLOCK * 1000 });
    const ws = newWorkspace();
    const quiet: Record<string, number> = {
      reports: CLOCK + 2 * MINUTE,
      "quiet for three days": CLOCK - 3 * DAY,
      // Of its last hour the first half is more than seven days ago.
      "quiet for almost seven days": CLOCK - 7 * DAY + 32 * MINUTE,
      "quiet for ten days": CLOCK - 10 * DAY + 2 * MINUTE,
    };
    for (const [host, end] of Object.entries(quiet)) {
      const at = [...every(7, end - 8 * DAY, end - DAY), ...every(1, end - DAY, end)];
      const server = { "host.name": host };
      send(ws, "system.cpu.utilization", "gauge", { ...server, state: "idle" }, at, () => ({ value: random() }));
      send(ws, "system.cpu.load_average.5m", "gauge", server, at, () => ({ value: random() * 8 }));
      send(ws, "system.network.io", "sum", { ...server, device: "eth0", direction: "receive" }, at, () => ({ value: upTo(9000) }));
      send(ws, "container.memory.usage.total", "gauge", { ...server, "container.name": "api" }, at, () => ({ value: upTo(1000) }));
      send(ws, "container.memory.usage.total", "gauge", { ...server, "container.name": "worker" }, every(1, end - 6 * HOUR, end - 40 * MINUTE), () => ({ value: upTo(1000) }));
      send(ws, "container.restarts", "sum", { ...server, "container.name": "api" }, at.filter((_, i) => i % 50 === 0), () => ({ value: 1 }));
    }
    await store();

    const ranges = Object.keys(SERVER_RANGES) as ServerRange[];
    const pages = async () => {
      const answers: Record<string, Record<string, NonNullable<Awaited<ReturnType<typeof queryServerPage>>>>> = {};
      for (const host of Object.keys(quiet)) {
        answers[host] = Object.fromEntries(await Promise.all(ranges.map(async (range) => [range, (await queryServerPage(forWorkspace(ws), host, range))!] as const)));
      }
      return answers;
    };
    const wanted = await again(
      pages,
      {
        "to within the week": CLOCK - 4 * DAY - 7 * MINUTE,
        "to within the day": CLOCK - 5 * HOUR,
        "to the last interval that is over": CLOCK,
        "and the running interval too": CLOCK + QUARTER,
      },
      "servers",
    );

    await fill(own.client, CLOCK);
    await deleteMinutes(CLOCK - 7 * DAY);
    const left = await pages();
    same(left, wanted, "servers without the minutes of more than seven days ago");

    const widths = (host: string) => ranges.map((range) => [range, left[host][range].history.window.bucketMinutes, left[host][range].history.window.at.length]);
    const own_ = ranges.map((range) => [range, SERVER_RANGES[range].bucketMinutes, SERVER_RANGES[range].points]);
    assert.deepEqual(widths("reports"), own_);
    assert.deepEqual(widths("quiet for three days"), own_);
    assert.deepEqual(widths("quiet for ten days"), [["1h", 15, 4], ["6h", 15, 24], ["24h", 15, 96], ["7d", 60, 168]]);
    assert.deepEqual(widths("quiet for almost seven days").slice(0, 2), [["1h", 15, 4], ["6h", 15, 24]]);
    for (const range of ranges) {
      const { history, quiet: isQuiet } = left["quiet for ten days"][range];
      assert.ok(isQuiet && history.cpuUsed!.now !== null, `${range}: the last reading is there`);
      assert.ok(history.cpuUsed!.values.every((v) => v !== null), `${range}: and no point is missing`);
      assert.deepEqual(history.containers!.stopped, [{ name: "worker", sinceS: Math.floor((quiet["quiet for ten days"] - 40 * MINUTE) / MINUTE) * MINUTE }], range);
    }
  });
});
