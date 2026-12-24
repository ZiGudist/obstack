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

// D214: the chart's ingest reads api_keys from the chart's OWN Postgres, so a
// key issued in this product would be 401'd there — the helm steps run with the
// chart's default and the card carries no token slot at all.
test("the kubernetes card names no key slot", () => {
  const k8s = connectors.find((c) => c.slug === "kubernetes");
  assert.ok(k8s?.connectSteps);
  for (const s of k8s.connectSteps) {
    assert.equal(
      (s.snippet ?? "").includes(API_KEY_PLACEHOLDER),
      false,
      `the kubernetes snippet carries a token slot the chart's ingest rejects: ${s.snippet}`,
    );
    assert.equal((s.snippet ?? "").includes("--set collector.apiKey"), false);
  }
  // The chart still declares the default the install relies on.
  const values = readFileSync(path.join(repoRoot, "deploy/helm/obstack/values.yaml"), "utf8");
  assert.match(values, /^collector:$/m);
  assert.match(values, /^ {2}apiKey: \S+$/m);
});

// The boundary itself is the claim (D87 honest-absence class): the first step
// says where the telemetry lands, so the card is not read as connecting a
// cluster to this workspace.
test("the kubernetes card states the boundary in step 1", () => {
  const first = connectors.find((c) => c.slug === "kubernetes")?.connectSteps?.[0];
  assert.ok(first?.body);
  assert.match(first.body, /self-contained obstack/);
  assert.match(first.body, /not in this workspace/);
});

// D210: the definition carries the placeholder, never a token — every step
// with a key slot uses the exported literal so the surfaces interpolate
// against one string.
test("every key slot is the exported placeholder", () => {
  assert.equal(API_KEY_PLACEHOLDER, "<OBSTACK_API_KEY>");
  const naming = connectors.filter((c) => /API_KEY|apiKey|Bearer/.test(textOf(c).join("\n")));
  // Every available card but Kubernetes targets this deployment's ingest (D214).
  assert.deepEqual(
    naming.map((c) => c.slug),
    ["otlp", "docker", "redis", "postgres", "mongodb", "kafka", "github-actions", "claude-code", "codex"],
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
    ["otlp", "kubernetes", "docker", "redis", "postgres", "mongodb", "kafka", "github-actions", "claude-code", "codex"],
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

test("every card's guide is a page in the docs manifest", () => {
  const guides = connectors.flatMap((c) => (c.guide ? [{ slug: c.slug, guide: c.guide }] : []));
  assert.equal(guides.length, 19, "every card but the first three has a guide");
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
