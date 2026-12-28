import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  INFRA_RECS_MIN_OBSERVED_HOURS,
  INFRA_RECS_WINDOW_HOURS,
  REC_CPU_NEAR_LIMIT_ABOVE,
  REC_MEMORY_NEAR_LIMIT_ABOVE,
  REC_MEMORY_OVERSIZED_BELOW,
} from "@/lib/infra-types";
import { readExploreUrl } from "@/lib/explore-query";
import { fmtUptime } from "@/lib/format";
import {
  CONTAINER_CHARTS,
  containerChartHref,
  containersLine,
  containersMemoryHref,
  countLine,
  minuteUtc,
  SERVER_CHARTS,
  serverChartHref,
} from "@/lib/infra-words";
import { parseLogsUrl } from "@/lib/logs-filter";
import { serverSeries } from "@/mock/servers";
import { compareContainers, compareServers } from "@/server/queries/infra";
import { resolvedImports } from "@/test-utils/import-specifiers";

// run with: npm test --workspace apps/web
//
// The D367/D459 guard for `/app/infra`, as a SOURCE-TEXT test (D391a): the rule
// is what these three files SAY, never what their transitive import graph
// resolves to — `@/server/data` statically imports `@/mock/*` for its own mock
// branch, so a graph-level claim is not one anybody can make. Source is also the
// only option available: importing the real modules here would pull `next/link`
// and `lucide-react` into a `--conditions react-server` process, where React
// exports no `createContext` (explore/page.test.ts, D54(iii)).
const HERE = path.dirname(fileURLToPath(import.meta.url));
const resolve = (file: string) => path.join(HERE, file);
const read = (file: string) => readFileSync(resolve(file), "utf8");

/**
 * Comments stripped, so every claim below is a claim about the CODE. All three
 * files explain themselves in prose that quotes the very things this test
 * forbids — the mock module path, the word `await`, the missing-metric glyph —
 * and a rule read off the raw text would be a rule against documenting the rule.
 */
const code = (src: string): string =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");

const PAGE_PATH = resolve("page.tsx");
const LIVE_PATH = resolve("../../../components/infra/InfraLive.tsx");
const PAGE = code(read("page.tsx"));
const MOCK = code(read("../../../components/infra/InfraMock.tsx"));
const LIVE = code(read("../../../components/infra/InfraLive.tsx"));
const SERVERS_PATH = resolve("../../../components/infra/Servers.tsx");
const SERVERS = code(read("../../../components/infra/Servers.tsx"));
const CONTAINERS_PATH = resolve("../../../components/infra/Containers.tsx");
const CONTAINERS = code(read("../../../components/infra/Containers.tsx"));

test("the page branches on dataMode and returns the demo's page first (D367)", () => {
  assert.match(
    PAGE,
    /if \(dataMode !== "live"\) return <InfraMock \/>;/,
    "the mock branch must return InfraMock with no props, and nothing else",
  );
  const branch = PAGE.indexOf('if (dataMode !== "live")');
  const firstAwait = PAGE.indexOf("await ");
  assert.ok(branch >= 0, "infra/page.tsx has no dataMode branch");
  assert.ok(firstAwait >= 0, "infra/page.tsx has no live-only await — the guard would pass vacuously");
  assert.ok(
    branch < firstAwait,
    "the page must return its mock component before the first await, so the mock render stays static",
  );
  // The scope is the SESSION's workspace, injected here and never taken from a
  // caller (run-goal condition 2) — and the snapshot is resolved on the server.
  // Only the two answers that read a whole day come into the page later.
  assert.match(
    PAGE,
    /const \{ snapshot, late \} = await readInfra\(forWorkspace\(session\.workspaceId\)\);\s*return <InfraLive snapshot=\{snapshot\} late=\{late\} \/>;/,
  );
  assert.match(PAGE, /if \(!session\) redirect\("\/login"\);/);
});

test("A2/D392: the page and the live component read no fixture and ship no client JS", () => {
  // Every ban below reads what an import RESOLVES to, never the alias someone
  // happened to type (`resolvedImports`, D448).
  for (const [label, src, filePath] of [
    ["infra/page.tsx", PAGE, PAGE_PATH],
    ["InfraLive.tsx", LIVE, LIVE_PATH],
    ["Servers.tsx", SERVERS, SERVERS_PATH],
    ["Containers.tsx", CONTAINERS, CONTAINERS_PATH],
  ] as const) {
    assert.equal(
      resolvedImports(src, filePath).some((spec) => /(^|\/)mock\//.test(spec)),
      false,
      `${label} must not depend on any mock module — InfraMock owns that import`,
    );
  }
  for (const [label, src] of [["InfraLive", LIVE], ["Servers", SERVERS], ["Containers", CONTAINERS]] as const) {
    assert.equal(
      src.includes('"use client"'),
      false,
      `${label} is a server component — every control on it is a <Link>, so there is no interactivity to ship JS for`,
    );
  }
  assert.ok(MOCK.includes('from "@/mock/infra"'), "the fixture import belongs to the mock half");
  assert.ok(
    LIVE.includes('from "@/lib/infra-types"'),
    "the live half reads the frozen contract's caps and types, not its own copies (D456)",
  );
});

test("the tables keep a number on its line, and a name that is cut can still be read", () => {
  for (const [label, src] of [["pods", LIVE], ["servers", SERVERS], ["containers", CONTAINERS]] as const) {
    assert.match(src, /<table className=\{`[^`]*\bwhitespace-nowrap\b[^`]*`\}>/, `${label}: a cell can break into several lines`);
    // The containers are inside the servers' table and scroll with it.
    if (label !== "containers") assert.match(src, /overflow-x-auto[^"]*">[\s\S]*?<table/, `${label}: what does not fit cannot be scrolled to`);
    for (const [tag] of src.matchAll(/<(?:span|Link)\s(?:(?!=>)[^>]|=>)*?\btruncate\b(?:(?!=>)[^>]|=>)*>/g)) {
      assert.match(tag, /title=/, `${label}: a cut name nobody can read: ${tag}`);
    }
  }
  // Without a width of its own the cell grows with the name, and pushes the numbers out.
  assert.match(LIVE, /<th className="w-full min-w-\[190px\][^"]*">pod<\/th>/);
  assert.match(LIVE, /<td className=\{`max-w-0 [^`]*`\}>\s*<span\s+className=\{`block truncate/);
});

test("on a phone every value stands behind the name of its column", () => {
  const PARTS = code(read("../../../components/infra/parts.tsx"));
  assert.match(PARTS, /cell: "[^"]*max-md:before:content-\[attr\(data-name\)\]/);
  for (const [label, src] of [["pods", LIVE], ["servers", SERVERS], ["containers", CONTAINERS]] as const) {
    const headings = [...src.matchAll(/<th className="[^"]*">([^<]+)<\/th>/g)].map(([, name]) => name);
    assert.equal(headings.at(-1), "logs", label);
    // The heading is gone there, so a cell that lost its name, or has another one, would mislead.
    const named = [...src.matchAll(/<td\s+data-name="([^"]+)"|"(net \w+)": s\.network/g)].map((found) => found[1] ?? found[2]);
    assert.deepEqual(named, headings.slice(1, -1), `${label}: between the name and the link to the logs`);
    assert.match(src, /<table className=\{`[^`]*\$\{STACK\.table\}`\}>\s*<thead className=\{STACK\.head\}>/, label);
    for (const [tag] of src.matchAll(/<td\s(?:(?!=>)[^>]|=>)*>/g)) {
      assert.match(tag, /STACK\.(?:name|cell|logs)\}|\$\{value\}|colSpan/, `${label}: a cell that is laid out as in a table: ${tag}`);
    }
  }
});

test("D459: the states of the cluster are on the live surface with their exact sentences", () => {
  // (a) no server and neither leg — the empty state, both guides, and no table at all.
  assert.ok(
    LIVE.includes(
      "No server and no cluster metrics yet. Start one collector on each server, or add one file to your cluster, and a minute later they are here. If obstack itself runs in the cluster from its Helm chart, the collector it brings sends them from chart 0.6.0.",
    ),
    "the D459(a) empty-state sentence is not on the live surface, verbatim",
  );
  for (const guide of [
    '{ href: "/app/docs/guides/linux-server", label: "How to monitor a Linux server" }',
    '{ href: "/app/docs/guides/monitor-kubernetes", label: "How to monitor a Kubernetes cluster" }',
  ]) {
    assert.ok(LIVE.includes(guide), `the empty page does not offer ${guide}`);
  }
  const EMPTY = "if (!hasServers && !hasCluster && clusterQuietSince === null) {";
  assert.ok(LIVE.includes(EMPTY), "the empty state must be its own early return — a table under that sentence would be the render it denies");
  const emptyState = LIVE.slice(LIVE.indexOf(EMPTY), LIVE.indexOf("\n  }\n", LIVE.indexOf(EMPTY)));
  assert.ok(emptyState.includes("return ("));
  assert.equal(emptyState.includes("<table"), false, "D459(a) renders no table");
  assert.equal(emptyState.includes("right-sizing"), false, "D459(a) renders no recs panel");

  // (b) kubelet only, (d) cluster only — one note each, above the tables, each
  // NAMING the leg that is missing (D13).
  assert.ok(
    LIVE.includes(
      "Readiness, pod phase, restarts, requests and limits come from the cluster collector (the obstack-cluster deployment; in the Helm chart, collector.cluster.enabled), which is off or not yet reporting — those cells show — until it does.",
    ),
    "the D459(b) kubelet-only note is not on the live surface, verbatim",
  );
  assert.ok(
    LIVE.includes(
      "CPU and memory usage come from the node collector (the DaemonSet's kubelet_stats receiver), which is not reporting — check its nodes/stats access; usage cells show — until it does.",
    ),
    "the D459(d) cluster-only note is not on the live surface, verbatim",
  );
  assert.match(
    LIVE,
    /const note = !hasClusterMetrics \? KUBELET_ONLY_NOTE : !hasKubeletMetrics \? CLUSTER_ONLY_NOTE : null;/,
    "(c) both legs reporting is the one state with no note",
  );

  // The header states the counts and the clock, and NOTHING the metric stream
  // does not carry — no cluster name, no provider, no "synced via". It is one
  // string, or the rendered HTML would carry Fizz's separators through it.
  assert.ok(LIVE.includes("{countLine(snapshot)}"));
  for (const invented of ["GKE", "prod-cluster", "synced via", "provider"]) {
    assert.equal(LIVE.includes(invented), false, `the live header invented "${invented}"`);
  }
});

test("each kind of workspace sees what it has: the line beside the title", async () => {
  const { infraSnapshot } = await import("@/mock/infra");
  const none = {
    ...infraSnapshot,
    nodes: [], totalNodes: 0, pods: [], totalPods: 0, recs: [], totalRecs: 0,
    hasKubeletMetrics: false, hasClusterMetrics: false,
    servers: [], totalServers: 0, quietServers: 0, hasUnnamedServers: false,
    asOf: "2026-08-09T13:39Z",
  };
  const cluster = { ...none, hasKubeletMetrics: true, totalNodes: 1, totalPods: 1 };
  assert.equal(countLine(cluster), "1 node · 1 pod · as of 13:39:00");
  assert.equal(countLine({ ...cluster, totalNodes: 3, totalPods: 12 }), "3 nodes · 12 pods · as of 13:39:00", "a cluster alone has no word about servers");
  assert.equal(countLine({ ...none, totalServers: 1 }), "1 server · as of 13:39:00", "servers alone have no word about a cluster");
  assert.equal(countLine({ ...cluster, totalServers: 4, quietServers: 2 }), "4 servers, 2 quiet · 1 node · 1 pod · as of 13:39:00");
  assert.equal(countLine({ ...none, totalServers: 2, quietServers: 2, asOf: null }), "2 servers, 2 quiet", "nothing was read now");
});

test("servers come first, each part only for who has it, and a silent cluster is not dropped without a word", () => {
  const order = ["{hasServers && <Servers snapshot={snapshot} late={late?.restarts} />}", "{clusterQuietSince !== null && (", "{hasCluster && <Cluster snapshot={snapshot} late={late?.rightsizing} />}"];
  const at = order.map((part) => LIVE.indexOf(part));
  assert.ok(at.every((i) => i > 0), `a part of the page is not behind its own test: ${order[at.indexOf(-1)]}`);
  assert.deepEqual([...at].sort((a, b) => a - b), at);
  // The nodes, the pods and the right-sizing panel are in the cluster's part and nowhere else.
  assert.equal(LIVE.slice(0, LIVE.indexOf("function Cluster(")).includes("<table"), false);
  assert.ok(LIVE.includes("No metrics from the cluster in the last ${INFRA_STALE_MINUTES} minutes. The last ones came at ${minuteUtc(clusterQuietSince)}."));
});

test("the servers' table: its columns, what it says about names and order, and where a click goes", () => {
  const headers = [...SERVERS.matchAll(/<th[^>]*>([^<]+)<\/th>/g)].map((m) => m[1].trim());
  assert.deepEqual(headers, ["server", "last seen", "uptime", "CPU", "memory", "fullest disk", "load / cores", "net in", "net out", "logs"]);
  assert.ok(
    SERVERS.includes(
      "Some server metrics arrive without a host.name. If more than one server sends them, obstack cannot tell them apart, so they are not in this list.",
    ),
  );
  assert.match(SERVERS, /\{hasUnnamedServers && \([\s\S]*?href="\/app\/docs\/guides\/linux-server"/, "the note leads nowhere");
  assert.ok(SERVERS.includes("A quiet one stays here for ${INFRA_SERVER_KEEP_DAYS} days."), "a server disappears after a time nobody is told");
  assert.ok(SERVERS.includes("{totalServers > INFRA_SERVER_CAP && ("));
  assert.ok(SERVERS.includes("`quiet since ${shortMinute(s.lastSeen)}`"));
  assert.match(SERVERS, /title=\{minuteUtc\(s\.lastSeen\)\}/, "the year of a quiet server is nowhere");
  assert.ok(SERVERS.includes("{s.hasLogs && ("), "a link to logs that are not there");
  assert.ok(SERVERS.includes("`/app/logs?host=${encodeURIComponent(s.name)}`"));
  assert.equal(parseLogsUrl({ host: "db-1.example" }).host, "db-1.example", "the logs page does not read what the link says");
  // Two hundred rows of links would all be fetched ahead.
  assert.equal(SERVERS.match(/<Link/g)?.length, (SERVERS.match(/prefetch=\{false\}/g)?.length ?? 0) + 1, "only the guide's link may be fetched ahead");
});

test("the containers under a server: their columns, what is said of a stopped or a silent one, and where a click goes", async () => {
  const headers = [...CONTAINERS.matchAll(/<th[^>]*>([^<]+)<\/th>/g)].map((m) => m[1].trim());
  assert.deepEqual(headers, ["container", "memory", "CPU", "restarts 24h", "uptime", "logs"]);
  assert.match(SERVERS, /containers !== null\) \? \([\s\S]*?\) : \([\s\S]*?href="\/app\/docs\/guides\/docker-containers"/, "who has none is not told that it exists");
  assert.ok(SERVERS.includes("{server.containers !== null && ("), "a row without Docker has an empty line under it");
  assert.ok(SERVERS.includes("<td colSpan={10}"), "the part is as wide as the servers' ten columns");
  assert.ok(CONTAINERS.includes("`stopped since ${minuteUtc(c.stoppedSince)}`"));
  assert.ok(CONTAINERS.includes("`No numbers about its containers since ${minuteUtc(containers.quietSince)}. Look at the collector that reads Docker.`"));
  assert.ok(CONTAINERS.includes("containers.total > containers.list.length &&"));
  assert.ok(CONTAINERS.includes("`showing the ${containers.list.length} biggest by memory of ${containers.total} containers · `"));
  assert.ok(CONTAINERS.includes("c.memoryLimitBytes !== null && <span"), "a limit is said where there is one, and nothing where there is none");
  assert.ok(CONTAINERS.includes("{c.hasLogs && ("), "a link to logs that are not there");
  assert.deepEqual([parseLogsUrl({ host: "web-1", service: "db" }).host, parseLogsUrl({ host: "web-1", service: "db" }).service], ["web-1", "db"]);
  assert.equal(CONTAINERS.match(/<Link/g)?.length, CONTAINERS.match(/prefetch=\{false\}/g)?.length, "a thousand rows of links would be fetched ahead");
  assert.equal(containersLine({ total: 1, stopped: 0, quietSince: null, list: [] }), "1 container");
  assert.equal(containersLine({ total: 14, stopped: 2, quietSince: null, list: [] }), "14 containers, 2 stopped");
});

test("a container's readings lead to its own charts, and the demo has every one of them", async () => {
  const { serverCatalog, servers } = await import("@/mock/servers");
  const having = servers.filter((s) => s.containers !== null);
  assert.ok(having.length > 0, "the demo has no containers to show");
  for (const server of having) {
    const { list, total, stopped } = server.containers!;
    assert.deepEqual([total, stopped], [list.length, list.filter((c) => c.stoppedSince !== null).length]);
    assert.deepEqual([...list].sort(compareContainers), list, `${server.name}: the page's query would answer in another order`);
    for (const container of list) {
      for (const [name, chart] of Object.entries(CONTAINER_CHARTS)) {
        const { query } = readExploreUrl(Object.fromEntries(new URL(containerChartHref(server.name, container, name as keyof typeof CONTAINER_CHARTS), "http://x").searchParams), serverCatalog);
        const range = name === "restarts" || container.stoppedSince !== null ? "24h" : "1h";
        assert.deepEqual(query, { ...chart, range, filters: { "host.name": server.name, "container.name": container.name } }, `${name} opens another chart`);
        const [{ points }] = serverSeries(query!).series;
        const read = { memory: container.memoryBytes, cpu: container.cpuPercent, uptime: container.uptimeSeconds, restarts: container.restarts }[name];
        const drawn = name === "restarts" ? points.reduce((sum, p) => sum + (p.v ?? 0), 0) : points.at(-1)!.v;
        assert.equal(drawn, read, `${container.name}: the ${name} chart does not end at the row's number`);
      }
    }
    const all = readExploreUrl(Object.fromEntries(new URL(containersMemoryHref(server.name), "http://x").searchParams), serverCatalog).query!;
    assert.deepEqual(serverSeries(all).series.map((s) => s.group), list.map((c) => c.name));
  }
});

test("a server's readings lead to its own charts, and Explore opens every one of them", async () => {
  const { serverCatalog, servers } = await import("@/mock/servers");
  for (const server of servers) {
    for (const [name, chart] of Object.entries(SERVER_CHARTS)) {
      const url = new URL(serverChartHref(server, name as keyof typeof SERVER_CHARTS), "http://x");
      assert.equal(url.pathname, "/app/explore");
      const { query } = readExploreUrl(Object.fromEntries(url.searchParams), serverCatalog);
      assert.deepEqual(query, { ...chart, range: server.quiet ? "24h" : "1h", filters: { "host.name": server.name } }, `${name} opens another chart`);
    }
  }
  assert.deepEqual(
    [minuteUtc("2026-12-24T09:05Z"), fmtUptime(59), fmtUptime(3 * 3600 + 20 * 60), fmtUptime(12 * 86400 + 4 * 3600)],
    ["2026-12-24 09:05 UTC", "0m", "3h 20m", "12d 4h"],
  );
});

test("D459: the pod table's columns are the ruled ones, and `age` is not among them", () => {
  const headers = [...LIVE.matchAll(/<th[^>]*>([^<]+)<\/th>/g)].map((m) => m[1].trim());
  assert.deepEqual(headers, ["pod", "node", "phase", "restarts", "memory", "CPU", "logs"]);
  // Scope fence (run-goal condition 10): the metric stream carries no pod age,
  // and "restarts" carries no window because the cluster collector reports the
  // container's lifetime count.
  assert.equal(LIVE.includes("restarts 24h"), false);
  assert.ok(LIVE.includes("{`${p.namespace}/${p.name}`}"), "the pod cell is `ns/name`");
  assert.ok(
    LIVE.includes("`/app/logs?${new URLSearchParams({ namespace: p.namespace, pod: p.name })}`"),
    "the pod row must deep-link to the logs surface's namespace and pod FILTERS with the whole names (D61)",
  );
  // Every null cell is the glyph, never a zero (D13).
  for (const cell of ["p.node ?? MISSING", "p.phase ?? MISSING", "p.restarts === null ? MISSING"]) {
    assert.ok(LIVE.includes(cell), `the pod table fabricates a value where the contract returned null: ${cell}`);
  }
  // A ratio needs both legs: the limit is stated only when the pod's limit is
  // COMPLETE (D457) and the percentage only when usage is there too.
  assert.ok(LIVE.includes("if (limit === null) return observed;"));
  assert.ok(LIVE.includes("used !== null && limit > 0 ? ` · ${Math.round((used / limit) * 100)}%` : \"\""));
  // Node cards: the bar is a percentage of allocatable, or the absolute value
  // when the cluster leg has not said what allocatable is.
  assert.ok(LIVE.includes("used !== null && allocatable !== null && allocatable > 0"));
  assert.match(
    LIVE,
    /n\.ready === null\s*\?\s*"var\(--color-faint\)"/,
    "the ready dot must be grey when readiness is unknown, not green",
  );
});

test("D458: the recs panel states its basis, its three sentences and its per-state bodies", () => {
  assert.ok(
    LIVE.includes(
      "Peak usage against each container's current limit over the last 24h; a limit is called oversized only after 12h of observation. No prices — obstack has no price input for compute.",
    ),
    "the D458 basis line is not on the panel, verbatim",
  );
  assert.ok(LIVE.includes("Nothing to right-size in the last 24h."));
  assert.ok(LIVE.includes("Right-sizing needs container limits from the cluster collector."));
  assert.ok(LIVE.includes("Right-sizing needs usage from the node collector."));
  // The basis line renders outside every branch of the panel's body, so it is
  // stated whether or not the panel has anything to say.
  assert.match(LIVE, /\)\}\s*<HowToRead[^>]*>\{RECS_BASIS\}<\/HowToRead>/);
  // The three sentences, with R and H rounded as ruled.
  assert.ok(
    LIVE.includes(
      "return `${target} peaked at ${pct}% of its ${fmtCores(r.limit)} CPU limit over the last ${span} — ${closeness}`;",
    ),
  );
  assert.ok(
    LIVE.includes(
      "return `${target} peaked at ${pct}% of its ${fmtBytes(r.limit)} memory limit over the last ${span} — ${verdict}`;",
    ),
  );
  assert.ok(LIVE.includes('r.kind === "memory-limit-oversized" ? "the limit is oversized" : closeness'));
  // "180% of its CPU limit — near its limit" is what this used to say.
  assert.ok(LIVE.includes('const closeness = pct > 100 ? "above its limit" : "near its limit";'));
  assert.ok(LIVE.includes("const pct = Math.round(r.ratio * 100);"));
  assert.ok(LIVE.includes("const span = observedSpan(r.observedHours);"));
  // Under an hour it is minutes: a container seen for ten of them read "over the last 0h".
  assert.ok(LIVE.includes("if (hours >= 1) return `${Math.round(hours)}h`;"));
});

test("what comes later has its place from the start, and says so when it does not come", () => {
  // Around the one cell: around a server's list, the list would close under the reader's hand.
  assert.match(CONTAINERS, /<td data-name="restarts 24h" className=\{`[^`]*text-right[^`]*`\}>\s*\{late \? \(\s*<Suspense fallback=\{<span className="text-faint">…<\/span>\}>\s*<LateRestarts [^>]*\/>\s*<\/Suspense>/);
  assert.equal(CONTAINERS.match(/<Suspense/g)?.length, 1);
  assert.equal(SERVERS.includes("Suspense"), false);
  assert.match(CONTAINERS, />\s*not read\s*<\/Link>/);
  // Nothing in the cell is wider than its heading, so the columns do not move.
  assert.ok("not read".length < "restarts 24h".length);
  assert.match(LIVE, /<Suspense fallback=\{<p [^>]*>\{RECS_READING\}<\/p>\}>\s*<LateRecommendations late=\{late\} \/>/);
  assert.ok(LIVE.includes("Not read: going through the last 24h of usage took too long. Load the page again to retry."));
});

test("D362: the live infra surface carries no price and no sample mark", () => {
  // The right-sizing answer has no dollar figure BY CONSTRUCTION — obstack has
  // no price input for compute (`RightsizingRec` carries no such field) — and a
  // `SampleMark` over a fabricated one would be the fence D362 forbids: the
  // figure is ABSENT, not labelled.
  assert.equal(/\$\d/.test(LIVE), false, "a currency figure reached the live infra surface");
  assert.equal(LIVE.includes("SampleMark"), false, "no fenced figure stands in for a price here");
  for (const word of ["savings", "save $", "apply"]) {
    assert.equal(LIVE.toLowerCase().includes(word), false, `the recs panel offers "${word}"`);
  }
});

test("D402: each cap sentence renders only when that cap cut something", () => {
  for (const [total, cap, sentence] of [
    ["totalNodes", "INFRA_NODE_CAP", "showing ${INFRA_NODE_CAP} of ${totalNodes} nodes"],
    ["totalPods", "INFRA_POD_CAP", "showing ${INFRA_POD_CAP} of ${totalPods} pods"],
    ["totalRecs", "INFRA_RECS_CAP", "showing ${INFRA_RECS_CAP} of ${totalRecs} recommendations"],
  ] as const) {
    assert.ok(LIVE.includes(`{${total} > ${cap} && (`), `the ${total} cap sentence is not behind its own truncation test`);
    assert.ok(LIVE.includes(sentence), `the ${total} cap sentence does not read as ruled`);
  }
});

test("the demo's page is the live component over the sample cluster", async () => {
  assert.match(MOCK, /export function InfraMock\(\)\s*\{/, "InfraMock must take no props");
  // The demo used to have a page of its own, with a machine type, a pod's age,
  // out-of-memory kills and CPU-request advice that no copy of obstack shows.
  // One component leaves it nothing of its own to say.
  assert.match(MOCK, /return <InfraLive snapshot=\{infraSnapshot\} \/>;/);
  assert.equal(/<(?!InfraLive)[A-Za-z]/.test(MOCK), false, "the demo's page renders markup of its own");

  // The sample cluster has to be one the queries could have answered with.
  const { infraSnapshot: s } = await import("@/mock/infra");
  assert.deepEqual([s.totalNodes, s.totalPods, s.totalRecs], [s.nodes.length, s.pods.length, s.recs.length]);
  for (const n of s.nodes) assert.equal(n.podCount, s.pods.filter((p) => p.node === n.name).length, `${n.name} counts other pods`);
  assert.equal(s.pods.reduce((sum, p) => sum + (s.nodes.some((n) => n.name === p.node) ? 1 : 0), 0), s.pods.length, "a pod runs on a node that is not there");
  for (const r of s.recs) {
    assert.ok(Math.abs(r.ratio - r.peak / r.limit) < 1e-9);
    assert.ok(
      r.kind === "memory-near-limit"
        ? r.ratio > REC_MEMORY_NEAR_LIMIT_ABOVE
        : r.kind === "cpu-near-limit"
          ? r.ratio > REC_CPU_NEAR_LIMIT_ABOVE
          : r.ratio < REC_MEMORY_OVERSIZED_BELOW && r.observedHours >= INFRA_RECS_MIN_OBSERVED_HOURS,
      `${r.pod}: the product would not have said ${r.kind}`,
    );
    assert.ok(r.observedHours <= INFRA_RECS_WINDOW_HOURS);
    const p = s.pods.find((x) => x.name === r.pod);
    assert.ok(p?.memLimitBytes === r.limit && (p.memWorkingSetBytes ?? 0) <= r.peak, `${r.pod}: the table and the advice disagree`);
  }

  // And so do the sample servers: in the page's own order, and a quiet one without numbers.
  assert.deepEqual([s.totalServers, s.quietServers], [s.servers.length, s.servers.filter((server) => server.quiet).length]);
  assert.deepEqual([...s.servers].sort(compareServers("2026-08-08T13:40Z")), s.servers, "the page would list them in another order");
  assert.ok(s.quietServers > 0 && s.servers.some((server) => !server.quiet), "the demo shows both kinds");
  for (const server of s.servers) {
    assert.equal(server.quiet, server.cpuUsed === null && server.fullestDisk === null && server.uptimeSeconds === null, `${server.name} is quiet and has readings`);
    assert.equal(s.nodes.some((n) => n.name === server.name), false);
    // A row's number is the end of the chart it leads to.
    const query = { metric: "system.cpu.utilization", type: "gauge", agg: "avg", range: "1h", groupBy: "state", filters: { "host.name": server.name } } as const;
    const idle = serverSeries(query).series.find((line) => line.group === "idle")?.points.at(-1)?.v ?? null;
    assert.equal(idle === null ? null : Number((1 - idle).toFixed(6)), server.cpuUsed, `${server.name}'s chart ends elsewhere`);
  }
});
