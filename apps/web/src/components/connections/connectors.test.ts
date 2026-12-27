import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  API_KEY_PLACEHOLDER,
  OTLP_GRPC_PLACEHOLDER,
  OTLP_HTTP_PLACEHOLDER,
  categories,
  connectors,
  guideHref,
  type Connector,
} from "./connectors";
import { GROUP_KINDS } from "@/lib/alert-groups";
import { findDocsEntry } from "@/lib/docs/docs";

const repoRoot = path.resolve(import.meta.dirname, "../../../../..");
const moduleSource = readFileSync(path.join(import.meta.dirname, "connectors.ts"), "utf8");
const composeFile = readFileSync(
  path.join(repoRoot, "deploy/compose/docker-compose.yml"),
  "utf8",
);

const stepText = (): string[] =>
  connectors.flatMap(textOf);
function textOf(c: Connector): string[] {
  return (c.connectSteps ?? []).flatMap((s) => [s.body ?? "", s.snippet ?? ""]);
}

/** A guide's page, as the text its author wrote. */
const guidePage = (guide: string) =>
  readFileSync(path.join(import.meta.dirname, "../../content", guide, "index.mdx"), "utf8");

// The T4 done-check, asserted rather than reviewed (S2.0 L1): the fabricated
// key and the three endpoints that never existed (a chart repo, a published
// collector image, a CloudFormation host) must not come back.
test("no fabricated key or endpoint anywhere in the definition", () => {
  for (const lie of ["ok_live_9f2e", "charts.obstack.dev", "obstack/collector:latest", "cf.obstack.dev"]) {
    assert.equal(moduleSource.includes(lie), false, `${lie} is back in the connector definition`);
  }
});

// "Every step command names an artifact that exists in-repo or in compose"
// (T4 done-check). Anything spelled like a repo path is resolved on disk —
// delete or rename `deploy/collector/up.sh` and this goes red.
test("every in-repo path a step names exists on disk", () => {
  const paths = new Set(
    stepText().flatMap((t) => t.match(/deploy\/[A-Za-z0-9._/-]+[A-Za-z0-9]/g) ?? []),
  );
  assert.ok(paths.size >= 4, "expected the steps to name the real artifacts");
  for (const p of paths) {
    assert.ok(existsSync(path.join(repoRoot, p)), `${p} named by a connect step does not exist`);
  }
});

// D281 changed the OTLP steps from baked literals to placeholders: the
// endpoint truth now lives in `@/lib/ingest-endpoint` (whose own test pins
// the loopback constants against compose) and reaches the modal as a
// server-resolved substitution. What THIS file must guarantee is that the
// snippets carry the slots — a snippet that spells an address literally is
// the regression D281 removed. The collector image stays a fact of
// docker-compose.yml, asserted against the file itself.
test("OTLP steps carry the endpoint placeholders, never literal addresses", () => {
  const text = stepText().join("\n");
  assert.ok(text.includes(OTLP_HTTP_PLACEHOLDER), "the OTLP HTTP step lost its endpoint slot");
  assert.ok(text.includes(OTLP_GRPC_PLACEHOLDER), "the OTLP gRPC step lost its endpoint slot");
  // Codex is the one card with a loopback address of its own: it is where Codex
  // reaches the reader's Collector, and the step before it publishes that port.
  // The Collector still gets obstack's address from the placeholder.
  for (const c of connectors.filter((x) => x.slug !== "codex")) {
    assert.equal(
      /127\.0\.0\.1:(4317|4318)/.test(textOf(c).join("\n")),
      false,
      `${c.slug}: a connect step spells a loopback OTLP address literally — D281 moved those to placeholders`,
    );
  }
  const codex = connectors.find((c) => c.slug === "codex")?.connectSteps?.map((s) => s.snippet ?? "") ?? [];
  assert.ok(codex[0].includes(`OBSTACK_INGEST_ENDPOINT="${OTLP_HTTP_PLACEHOLDER}"`), "the Codex card lost obstack's endpoint slot");
  assert.ok(codex[1].includes("-p 127.0.0.1:4318:4318"), "the Codex card no longer starts a Collector on the address it names");
  assert.equal(/127\.0\.0\.1/.test(codex[0]), false, "the Codex card sends the Collector to a loopback address");
  for (const port of ["4317", "4318"]) {
    assert.ok(composeFile.includes(`"127.0.0.1:${port}:${port}"`), `compose no longer publishes ${port}`);
  }
  const image = "otel/opentelemetry-collector-k8s:0.158.0";
  assert.ok(text.includes(image), "the collector steps must name the pinned image");
  assert.ok(composeFile.includes(`image: ${image}`), "compose no longer pins that image");
});

// The card used to install the Helm chart, a second obstack with keys of its own.
// It sends a cluster to THIS workspace now, so what it creates has to be what the
// file reads, name by name.
test("the kubernetes card creates the secret that its file reads", () => {
  const k8s = connectors.find((c) => c.slug === "kubernetes");
  const [secret, apply] = k8s?.connectSteps?.map((s) => s.snippet ?? "") ?? [];
  assert.ok(secret.includes(API_KEY_PLACEHOLDER) && secret.includes(OTLP_HTTP_PLACEHOLDER), "the card lost its key slot or its address slot");
  const file = readFileSync(path.join(repoRoot, "deploy/collector/connectors/kubernetes.yaml"), "utf8");
  assert.ok(apply.includes("/deploy/collector/connectors/kubernetes.yaml"));
  const [, name, namespace] = /create secret generic (\S+) --namespace (\S+)/.exec(secret) ?? [];
  assert.ok(secret.includes(`kubectl create namespace ${namespace}\n`));
  assert.ok(file.includes(`namespace: ${namespace}`), `the file does not run in ${namespace}`);
  for (const [, key] of secret.matchAll(/--from-literal=([a-z-]+)=/g)) {
    assert.ok(file.includes(`secretKeyRef: { name: ${name}, key: ${key} }`), `the file does not read ${key} from the secret ${name}`);
  }
  // Two of these collectors on one workspace store everything twice.
  assert.match(k8s?.connectSteps?.[0].body ?? "", /Helm chart, stop/);
});

// D210: the definition carries the placeholder, never a token — every step
// with a key slot uses the exported literal so the surfaces interpolate
// against one string.
// A metric that no step lets through is dropped without a word, and a rule on it never fires.
test("the kubernetes file sends every metric that its guide counts and names", () => {
  const file = readFileSync(path.join(repoRoot, "deploy/collector/connectors/kubernetes.yaml"), "utf8");
  const sent = [...file.matchAll(/metric_names:\n((?: +- \S+\n)+)/g)].flatMap(([, list]) => list.trim().split(/\s*- /).filter(Boolean));
  const page = guidePage("docs/guides/monitor-kubernetes");
  assert.equal(Number(page.match(/\*\*Explore\*\*: (\d+) metrics/)?.[1]), new Set(sent).size);
  const alerts = [...page.matchAll(/^\| [^|]+ \| `([a-z0-9_.]+)` \| ([^|]+) \| (?:min|max|avg|last) over /gm)];
  assert.equal(alerts.length, 4);
  assert.deepEqual(alerts.filter(([, metric]) => !sent.includes(metric)), []);
  const offered = ["everything together", ...GROUP_KINDS.map((kind) => kind.each)];
  assert.deepEqual(alerts.filter(([, , watch]) => !offered.includes(watch)), []);
});

// Kubernetes makes no event of a memory kill, so both of our collectors for a cluster make
// that line themselves, out of a pod's status. A pod's object can hold passwords.
test("both cluster collectors report a memory kill the same way, and send nothing else of a pod", () => {
  const read = (file: string) => readFileSync(path.join(repoRoot, file), "utf8");
  const files = ["deploy/collector/connectors/kubernetes.yaml", "deploy/helm/obstack/files/collector-cluster-config.yaml"].map(read);
  const [ours, chart] = files.map((file) => {
    const from = (key: string, next: RegExp) => {
      const body = file.slice(file.search(new RegExp(`^ +${key}:$`, "m")));
      return body.slice(0, body.search(next)).split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"));
    };
    return [...from("k8s_objects", /^ +k8s_cluster:$/m), ...from("transform/killed", /^ +(exporters|filter\/k8s):$|^exporters:$/m)];
  });
  assert.ok(ours.length > 30, "the rule is not found");
  assert.deepEqual(chart, ours);
  for (const file of files) {
    const steps = file.match(/receivers: \[k8s_objects\]\n +processors: \[(.+)\]/)?.[1].split(", ") ?? [];
    assert.deepEqual(steps.slice(0, 4), ["transform/killed", "filter/killed", "log_dedup", "transform/killed_time"]);
    assert.equal(file.match(/\[k8s_objects\]/g)?.length, 1, "the pods also go somewhere without the filter");
  }
  // `Find` is refused by this version of the collector without its switch.
  const chartRuns = read("deploy/helm/obstack/templates/collector/cluster-deployment.yaml");
  for (const file of [files[0], chartRuns]) assert.ok(file.includes('"--feature-gates", "ottl.functions.enableLambda"'));
});

// The share of the memory limit is made in two processors, because a rule cannot read what
// another rule of the same one made. A container without a limit is taken out before them.
test("the kubernetes file works out the memory limit before the share of it", () => {
  const file = readFileSync(path.join(repoRoot, "deploy/collector/connectors/kubernetes.yaml"), "utf8");
  const steps = file.match(/receivers: \[kubelet_stats\]\n +processors: \[(.+)\]/)?.[1].split(", ");
  assert.deepEqual(steps, [
    "filter/no_limit",
    "metricsgeneration/limit",
    "metricsgeneration/limit_percent",
    "filter/usage",
    "resource/usage",
    "batch",
  ]);
});

// Syslog has no password, so its ports may open on the address that the reader names and
// nowhere else. Docker opens a port with an empty address on all of them.
test("the syslog ports open on a named address, and the file listens on what is published", () => {
  const syslog = connectors.find((c) => c.slug === "syslog");
  const file = readFileSync(path.join(repoRoot, "deploy/collector/connectors/syslog.yaml"), "utf8");
  const run = syslog?.connectSteps?.map((s) => s.snippet ?? "").find((s) => s.includes("docker run")) ?? "";
  const ports = [...run.matchAll(/ -p "?([^\s"]+)"?/g)].map(([, port]) => port);
  assert.ok(run.includes('test -n "$SYSLOG_ADDRESS" && docker run '), "without an address the ports would open on all of them");
  assert.deepEqual(ports, [
    "$SYSLOG_ADDRESS:514:5514/udp",
    "$SYSLOG_ADDRESS:514:5514/tcp",
    "$SYSLOG_ADDRESS:601:5601/tcp",
  ]);
  // Each new sender waits for a DNS answer. With the usual timeouts that takes 20 seconds, and lines are lost.
  assert.ok(run.includes("--dns-opt timeout:1 --dns-opt attempts:1 "), "a DNS that does not answer costs lines");
  const listens = [...file.matchAll(/^  (?:  )?  listen_address: "0\.0\.0\.0:(\d+)"/gm)].map(([, port]) => port);
  assert.deepEqual(listens, ["5514", "5514", "5601"]);
  for (const [, name] of run.matchAll(/ -e (SYSLOG_[A-Z_]+)/g)) {
    assert.ok(file.includes(`\${env:${name}:-`), `the file does not read ${name}, or cannot start without it`);
  }
});

// The guide gives a pattern for each usual firewall. One that does not match drops nothing,
// and the reader learns it from the bill.
test("the patterns in the syslog guide match the lines of the firewalls they name", () => {
  const rows = [...guidePage("docs/guides/syslog").matchAll(/^\| ([^|]+) \| `([^`]+)` \|$/gm)].filter(([, , pattern]) => pattern !== "SYSLOG_DROP_LINES").map(([, from, pattern]) => [from, new RegExp(pattern)] as const);
  const lines: [string, string, string][] = [
    ["pfSense", "<134>Oct 11 22:14:15 filterlog[4711]: 5,,,1000000103,igb0,match,block,in,4", "<38>Oct 11 22:14:15 sshd[88]: Accepted publickey for admin"],
    ["pfSense", "<134>1 2026-10-11T22:14:15.003Z fw01 filterlog 4711 - - 5,,,1000000103,igb0,match,block,in,4", "<38>1 2026-10-11T22:14:15.003Z fw01 sshd 88 - - Accepted publickey for admin"],
    ["FortiGate", '<189>date=2026-10-11 time=22:14:15 devname="fw" logid="0000000013" type="traffic" subtype="forward"', '<189>date=2026-10-11 time=22:14:15 devname="fw" type="event" subtype="system"'],
    ["Linux and `ufw`", "<4>Oct 11 22:14:15 web01 kernel: [ 12.3] [UFW BLOCK] IN=eth0 OUT= MAC=00:00 SRC=192.0.2.7 DST=198.51.100.9", "<4>Oct 11 22:14:15 web01 kernel: [ 12.3] Out of memory: Killed process 88"],
    ["Cisco ASA", "<166>Oct 11 2026 22:14:15: %ASA-6-302013: Built inbound TCP connection 88", "<164>Oct 11 2026 22:14:15: %ASA-4-106023: Deny tcp src outside"],
    ["Cisco ASA", "<166>Oct 11 2026 22:14:15: %ASA-6-305011: Built dynamic TCP translation from inside", "<165>Oct 11 2026 22:14:15: %ASA-5-305013: Asymmetric NAT rules matched for forward and reverse flows"],
  ];
  assert.equal(rows.length, 4);
  for (const [name, dropped, kept] of lines) {
    const pattern = rows.find(([from]) => from.startsWith(name))?.[1];
    assert.ok(pattern?.test(dropped), `${name}: the pattern does not match a line about a connection`);
    assert.ok(!pattern?.test(kept), `${name}: the pattern drops another line too`);
  }
});

test("every key slot is the exported placeholder", () => {
  assert.equal(API_KEY_PLACEHOLDER, "<OBSTACK_API_KEY>");
  const naming = connectors.filter((c) => /API_KEY|apiKey|Bearer/.test(textOf(c).join("\n")));
  // Every available card targets this deployment's ingest.
  assert.deepEqual(
    naming.map((c) => c.slug),
    ["otlp", "linux-server", "kubernetes", "docker", "syslog", "nginx", "redis", "postgres", "mysql", "mongodb", "kafka", "github-actions", "claude-code", "codex", "n8n"],
  );
  for (const c of naming) {
    const snippets = (c.connectSteps ?? []).map((s) => s.snippet ?? "").filter((s) => /API_KEY|apiKey|Bearer/.test(s));
    // The first snippet that names a key is where the reader puts it. A later
    // one may pass that key on by name (`docker run -e`, a workflow's secret),
    // and then it holds no value at all.
    assert.ok(snippets[0].includes(API_KEY_PLACEHOLDER), `${c.slug}: a key slot without the placeholder: ${snippets[0]}`);
    for (const s of snippets) {
      for (const [, value] of s.matchAll(/API_KEY="?([^"\s]*)/g)) {
        assert.equal(value, API_KEY_PLACEHOLDER, `${c.slug}: a key is given a value that is not the placeholder: ${s}`);
      }
      for (const [, value] of s.matchAll(/Bearer(?:%20| )([^"\s]*)/g)) {
        assert.ok([API_KEY_PLACEHOLDER, "$OBSTACK_API_KEY"].includes(value), `${c.slug}: a bearer value that is not the key slot: ${s}`);
      }
    }
  }
  // The OTel env var carries it URL-encoded — a raw space drops the header (D78).
  assert.ok(stepText().some((t) => t.includes(`Authorization=Bearer%20${API_KEY_PLACEHOLDER}`)));
});

// D101/D208: a card is `available` once somebody ran it with the real software
// and read the stored data back. The others have a guide and no connect flow.
test("the available cards are the proven ones, and a coming-soon card has no connect flow", () => {
  assert.deepEqual(
    connectors.filter((c) => c.status === "available").map((c) => c.slug),
    ["otlp", "linux-server", "kubernetes", "docker", "syslog", "nginx", "redis", "postgres", "mysql", "mongodb", "kafka", "github-actions", "claude-code", "codex", "n8n"],
  );
  assert.deepEqual(
    connectors.filter((c) => c.status === "coming-soon").map((c) => c.slug),
    ["vercel", "aws-cloudwatch", "gcp-logging", "azure-monitor", "railway", "flyio", "render", "heroku", "supabase", "cloudflare-workers", "openrouter", "vercel-ai-gateway"],
  );
  for (const c of connectors) {
    if (c.status === "coming-soon") assert.equal(c.connectSteps, undefined, `${c.slug} is coming soon and has a connect flow`);
    else assert.ok(c.connectSteps && c.connectSteps.length >= 1 && c.connectSteps.length <= 3, `${c.slug} is available with no steps, or too many`);
  }
});

// Every card leads somewhere that works today, so none of them may say "soon".
test("a card with a guide is not called soon, on Connections or on the landing page", () => {
  assert.deepEqual(connectors.filter((c) => c.status === "coming-soon" && !c.guide).map((c) => c.slug), []);
  assert.ok(readFileSync(path.join(repoRoot, "apps/web/src/components/connections/ConnectionsHub.tsx"), "utf8").includes('{c.guide ? "GUIDE" : "SOON"}'));
  assert.doesNotMatch(readFileSync(path.join(repoRoot, "apps/web/src/app/page.tsx"), "utf8"), /<span> soon<|coming soon/);
});

test("every card's guide is a page in the docs manifest", () => {
  const guides = connectors.flatMap((c) => (c.guide ? [{ slug: c.slug, guide: c.guide }] : []));
  assert.equal(guides.length, 25, "every card but OpenTelemetry and Docker has a guide");
  for (const { slug, guide } of guides) {
    assert.ok(guide.startsWith("/docs/"), `${slug}: ${guide} is not written the way the docs write their links`);
    assert.ok(findDocsEntry(guide.slice("/docs/".length).split("/")), `${slug}: ${guide} is not in content/docs/manifest.ts`);
    assert.equal(guideHref(guide), `/app${guide}`);
  }
  assert.equal(new Set(guides.map((g) => g.guide)).size, guides.length, "two cards share a guide");
});

// The two states may not blur (D208). A coming-soon guide says on its own page,
// in its status paragraph, that no live account was used; a proven one does not.
test("a guide says it was not tried with a live account exactly when its card is coming soon", () => {
  const untried = /\bnot (?:been )?(?:tried|checked) (?:with|in) a live [A-Za-z. ]+ yet\b/i;
  for (const c of connectors) {
    if (!c.guide) continue;
    const status = /^\*\*Status[\s\S]*?(?=\n\n)/m.exec(guidePage(c.guide))?.[0].replace(/\s+/g, " ");
    if (c.status === "coming-soon") {
      assert.ok(status, `${c.guide} has no status paragraph`);
      assert.match(status, untried, `${c.guide} does not say that no live account was used`);
    } else {
      assert.doesNotMatch(status ?? "", untried, `${c.guide} says it was not tried, and its card says available`);
    }
  }
});

// One set of commands per connector. A line with a slot in it, or an example
// value, is checked by its variable's name; everything else is the guide's text.
test("the commands on a card are the commands in its guide", () => {
  for (const c of connectors) {
    if (!c.guide || !c.connectSteps) continue;
    const page = guidePage(c.guide);
    for (const { title, snippet } of c.connectSteps) {
      if (!snippet || page.includes(snippet)) continue;
      const lines = snippet.split("\n").filter((l) => !page.includes(l));
      for (const line of lines) {
        // n8n's lines are the guide's, with the reader's address and key in them.
        const own = line.replace(OTLP_HTTP_PLACEHOLDER, "<the HTTP address of your ingest>");
        if (["$OBSTACK_API_KEY", "<your API key>"].some((key) => page.includes(own.replace(API_KEY_PLACEHOLDER, key)))) continue;
        const [, name, value] = /^(?:export )?([A-Z_]+)="?([^"]*)"?$/.exec(line) ?? [];
        assert.ok(name, `${c.slug}, "${title}": this line is not in the guide: ${line}`);
        assert.ok(page.includes(name), `${c.slug}, "${title}": the guide never names ${name}`);
        assert.ok(
          value === OTLP_HTTP_PLACEHOLDER || value === API_KEY_PLACEHOLDER || page.includes(value),
          `${c.slug}, "${title}": the guide does not give ${name} the value ${value}`,
        );
      }
      // Only a list of variables may differ. A command may not, not even in order.
      assert.ok(snippet.includes(API_KEY_PLACEHOLDER), `${c.slug}, "${title}": the command is not the guide's, whole`);
    }
    // Everything a container is given by name is set, or explained, on the card.
    const text = textOf(c);
    text.forEach((t, i) => {
      for (const [, name] of t.matchAll(/ -e ([A-Z_]+)\b(?!=)/g)) {
        assert.ok(text.slice(0, i).some((earlier) => earlier.includes(name)), `${c.slug}: the container needs ${name}, and no earlier step mentions it`);
      }
    });
  }
});

test("every card's category is a rendered category", () => {
  for (const c of connectors) assert.ok(categories.includes(c.category), `${c.slug}: ${c.category}`);
});
