// Under the obstack Commercial Licence, not the MIT licence: see ee/LICENSE at the root of the repository.
import assert from "node:assert/strict";
import { createHash, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test, { after, before, beforeEach } from "node:test";
import { PatchRefusal } from "@/server/fixes/patch";
import { FixRefusal, type CodeHost, type PullRequestDraft } from "@/server/fixes/types";
import { createGitHub } from "./github";

// run with: npx tsx --conditions react-server --test src/ee/fixes/github.test.ts
//
// GitHub is played by a small server on this machine that keeps real trees and commits, and that
// refuses what a key does not allow. No account, app or key of anyone's is involved.

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PKCS8 = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const PKCS1 = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const CLIENT_SECRET = "client-secret-for-the-test";

function configure(changes: Record<string, string | undefined> = {}) {
  const settings: Record<string, string | undefined> = {
    ID: "77",
    SLUG: "obstack-test",
    CLIENT_ID: "Iv-test-client",
    CLIENT_SECRET,
    PRIVATE_KEY: PKCS8,
    ...changes,
  };
  for (const [name, value] of Object.entries(settings)) {
    if (value === undefined) delete process.env[`OBSTACK_GITHUB_APP_${name}`];
    else process.env[`OBSTACK_GITHUB_APP_${name}`] = value;
  }
}

// ---------------------------------------------------------- the fake GitHub

interface Entry {
  path: string;
  mode: string;
  type: "blob" | "tree" | "commit";
  sha: string;
  size?: number;
}
interface Repo {
  id: number;
  full_name: string;
  private: boolean;
  default_branch: string;
  archived?: boolean;
  pushed_at?: string;
  /** Whose account it is in. Absent: octo-org's. */
  owner?: { id: number };
  /** What the person who connects may do there. Absent: they cannot see it. */
  person?: { push: boolean };
}
interface Pull {
  number: number;
  html_url: string;
  state: string;
  draft: boolean;
  merged_at: string | null;
  head: { ref: string; sha: string; repo: { id: number } | null };
  base: { ref: string };
  title: string;
  body: string;
}
interface Key {
  kind: "app" | "person";
  repository: number | null;
  permissions: Record<string, string>;
  alive: boolean;
}
type Reply = [status: number, body?: unknown, headers?: Record<string, string>];
type Interfere = (method: string, path: string, body: Record<string, unknown>) => Reply | "hang" | "drop" | undefined;

const sha1 = (text: string) => createHash("sha1").update(text).digest("hex");

class FakeGitHub {
  blobs = new Map<string, Buffer>();
  trees = new Map<string, Entry[]>();
  commits = new Map<string, { tree: string; parents: string[]; message: string }>();
  refs = new Map<string, string>();
  pulls: Pull[] = [];
  keys = new Map<string, Key>();
  asked: { method: string; path: string; permissions: Record<string, string> | null }[] = [];
  repositories: Repo[] = [];
  /** The installations that the person who connects sees. The app is this server's when its number is 77. */
  seen: { id: number; app_id: number; account: { login?: string; slug?: string } | null }[] = [
    { id: 500, app_id: 12, account: { login: "octo-org" } },
    { id: 501, app_id: 77, account: { login: "octo-org" } },
  ];
  /** Names by number. The person who connects is number 7. */
  people = new Map([[7, "ann"], [8, "bob"]]);
  suspended = false;
  installed = true;
  interfere: Interfere | null = null;
  private made = 0;

  blob(content: string | Buffer) {
    const bytes = Buffer.from(content);
    const sha = sha1(`blob ${bytes.toString("hex")}`);
    this.blobs.set(sha, bytes);
    return sha;
  }
  tree(entries: Entry[]) {
    const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : 1));
    const sha = sha1(`tree ${JSON.stringify(sorted.map(({ path, mode, sha }) => [path, mode, sha]))}`);
    this.trees.set(sha, sorted);
    return sha;
  }
  commit(tree: string, parents: string[], message: string) {
    this.made += 1;
    const sha = sha1(`commit ${tree} ${parents} ${message} ${this.made}`);
    this.commits.set(sha, { tree, parents, message });
    return sha;
  }
  file(path: string, content: string | Buffer, mode = "100644"): Entry {
    return { path, mode, type: "blob", sha: this.blob(content), size: Buffer.byteLength(content) };
  }
  folder(path: string, entries: Entry[]): Entry {
    return { path, mode: "040000", type: "tree", sha: this.tree(entries) };
  }
  /** The files at a commit, flat, with their modes. */
  files(commit: string): Record<string, string> {
    const found: Record<string, string> = {};
    const walk = (tree: string, prefix: string) => {
      for (const entry of this.trees.get(tree) ?? []) {
        if (entry.type === "tree") walk(entry.sha, `${prefix}${entry.path}/`);
        else found[prefix + entry.path] = `${entry.mode} ${this.blobs.get(entry.sha)?.toString() ?? entry.sha}`;
      }
    };
    walk(this.commits.get(commit)!.tree, "");
    return found;
  }
  /** What `POST git/trees` does with a path: walks down from the base and writes every folder on the way again. */
  private changed(tree: string | null, parts: string[], leaf: { mode: string; sha: string | null }): string {
    const entries = [...((tree && this.trees.get(tree)) || [])];
    const at = entries.findIndex((entry) => entry.path === parts[0]);
    if (parts.length === 1) {
      if (at >= 0) entries.splice(at, 1);
      if (leaf.sha) entries.push({ path: parts[0], mode: leaf.mode, type: "blob", sha: leaf.sha, size: this.blobs.get(leaf.sha)!.length });
    } else {
      const inner = this.changed(at >= 0 ? entries[at].sha : null, parts.slice(1), leaf);
      if (at >= 0) entries.splice(at, 1);
      if (this.trees.get(inner)!.length > 0) entries.push({ path: parts[0], mode: "040000", type: "tree", sha: inner });
    }
    return this.tree(entries);
  }

  key(kind: Key["kind"], repository: number | null, permissions: Record<string, string>) {
    this.made += 1;
    const value = `${kind === "app" ? "ghs" : "ghu"}_secret${this.made}`;
    this.keys.set(value, { kind, repository, permissions, alive: true });
    return value;
  }
  /** A repository as GitHub answers it. */
  private shown = (repository: Repo) => ({ owner: { id: 900 }, ...repository, person: undefined });
  living = () => [...this.keys.values()].filter((key) => key.alive).length;

  answer(method: string, url: URL, authorization: string, body: Record<string, unknown>): Reply {
    const path = url.pathname;
    const page = Number(url.searchParams.get("page") ?? 1);
    const per = Number(url.searchParams.get("per_page") ?? 30);
    const paged = <T,>(all: T[]) => all.slice((page - 1) * per, page * per);
    const route = (pattern: RegExp) => pattern.exec(`${method} ${path}`);

    if (route(/^POST \/web\/login\/oauth\/access_token$/)) {
      if (body.client_id !== "Iv-test-client" || body.client_secret !== CLIENT_SECRET) return [200, { error: "incorrect_client_credentials" }];
      if (body.code !== "good-code") return [200, { error: "bad_verification_code", error_description: `The code ${body.code} is incorrect.` }];
      return [200, { access_token: this.key("person", null, {}), token_type: "bearer" }];
    }
    if (route(/^DELETE \/api\/applications\/Iv-test-client\/token$/)) {
      if (authorization !== `Basic ${Buffer.from(`Iv-test-client:${CLIENT_SECRET}`).toString("base64")}`) return [401, { message: "Requires authentication" }];
      this.keys.get(String(body.access_token))!.alive = false;
      return [204];
    }
    const made = route(/^POST \/api\/app\/installations\/(\d+)\/access_tokens$/);
    if (made) {
      const [head, claims, signature] = authorization.replace("Bearer ", "").split(".");
      const { iat, exp, iss } = JSON.parse(Buffer.from(claims, "base64url").toString());
      const now = Date.now() / 1000;
      const good = verify("RSA-SHA256", Buffer.from(`${head}.${claims}`), createPublicKey(publicKey.export({ type: "spki", format: "pem" })), Buffer.from(signature, "base64url"));
      if (!good || iss !== "Iv-test-client" || iat > now - 30 || exp > now + 600) return [401, { message: "A JSON web token could not be decoded" }];
      if (!this.installed || !(made[1] === "501" || this.seen.some(({ id, app_id }) => app_id === 77 && String(id) === made[1]))) return [404, { message: "Not Found" }];
      if (this.suspended) return [403, { message: "This installation has been suspended" }];
      const ids = body.repository_ids as number[] | undefined;
      if (ids && !ids.every((id) => this.repositories.some((repository) => repository.id === id))) {
        return [422, { message: "There is at least one repository that does not exist or is not accessible to the parent installation." }];
      }
      const token = this.key("app", ids?.[0] ?? null, body.permissions as Record<string, string>);
      return [201, { token, expires_at: new Date(Date.now() + 3_600_000).toISOString(), permissions: body.permissions }];
    }

    const key = this.keys.get(authorization.replace("Bearer ", ""));
    if (!key?.alive) return [401, { message: "Bad credentials" }];
    if (route(/^DELETE \/api\/installation\/token$/)) {
      key.alive = false;
      return [204];
    }
    if (route(/^GET \/api\/user$/) && key.kind === "person") return [200, { id: 7, login: this.people.get(7) }];
    const known = route(/^GET \/api\/user\/(\d+)$/);
    if (known && key.kind === "app") {
      const login = this.people.get(Number(known[1]));
      return login ? [200, { id: Number(known[1]), login }] : [404, { message: "Not Found" }];
    }
    const may = route(/^GET \/api\/repos\/([^/]+\/[^/]+)\/collaborators\/([^/]+)\/permission$/);
    if (may && key.kind === "app") {
      const there = this.repositories.find(({ id, full_name }) => full_name === may[1] && (key.repository === null || key.repository === id));
      const [person] = [...this.people].find(([, login]) => login === may[2]) ?? [];
      if (!there || !person || (person === 7 && !there.person)) return [404, { message: "Not Found" }];
      // Anybody but the one who connects may do everything, so a wrong person is noticed.
      return [200, { permission: person !== 7 ? "admin" : there.person?.push ? "write" : "read", role_name: "x", user: { id: person, login: may[2] } }];
    }
    if (route(/^GET \/api\/user\/installations$/) && key.kind === "person") {
      return [200, { total_count: this.seen.length, installations: paged(this.seen) }];
    }
    if (route(/^GET \/api\/user\/installations\/\d+\/repositories$/) && key.kind === "person") {
      const mine = this.repositories.filter(({ person }) => person).map((repository) => ({ ...this.shown(repository), permissions: { pull: true, ...repository.person } }));
      return [200, { total_count: mine.length, repositories: paged(mine) }];
    }
    if (route(/^GET \/api\/installation\/repositories$/) && key.kind === "app") {
      const all = this.repositories.filter((repository) => key.repository === null || repository.id === key.repository);
      return [200, { total_count: all.length, repositories: paged(all).map(this.shown) }];
    }

    const inside = route(/^(GET|POST) \/api\/repos\/([^/]+\/[^/]+)\/(.+)$/);
    const repository = this.repositories.find((candidate) => candidate.full_name === inside?.[2]);
    if (!inside || !repository || key.repository !== repository.id) return [404, { message: "Not Found" }];
    const rest = `${method} ${inside[3]}`;
    const needs = inside[3].startsWith("pulls") ? "pull_requests" : "contents";
    const granted = key.permissions[needs];
    if (granted !== "write" && !(granted === "read" && method === "GET")) return [403, { message: "Resource not accessible by integration" }];

    const commit = /^GET git\/commits\/(\w+)$/.exec(rest);
    if (commit) {
      const found = this.commits.get(commit[1]);
      return found ? [200, { sha: commit[1], tree: { sha: found.tree }, parents: found.parents.map((sha) => ({ sha })) }] : [404, { message: "Not Found" }];
    }
    const tree = /^GET git\/trees\/(\w+)$/.exec(rest);
    if (tree) return [200, { sha: tree[1], truncated: false, tree: this.trees.get(tree[1]) }];
    const blob = /^GET git\/blobs\/(\w+)$/.exec(rest);
    // GitHub breaks its base64 into lines.
    if (blob) return [200, { sha: blob[1], encoding: "base64", content: this.blobs.get(blob[1])!.toString("base64").replace(/(.{60})/g, "$1\n") }];
    const ref = /^GET git\/ref\/heads\/(.+)$/.exec(rest);
    if (ref) {
      const name = `refs/heads/${decodeURIComponent(ref[1])}`;
      const sha = this.refs.get(name);
      return sha ? [200, { ref: name, object: { type: "commit", sha } }] : [404, { message: "Not Found" }];
    }
    if (rest === "POST git/blobs") return [201, { sha: this.blob(Buffer.from(String(body.content), "base64")) }];
    if (rest === "POST git/trees") {
      let sha = String(body.base_tree);
      for (const entry of body.tree as { path: string; mode: string; sha: string | null }[]) sha = this.changed(sha, entry.path.split("/"), entry);
      return [201, { sha }];
    }
    if (rest === "POST git/commits") return [201, { sha: this.commit(String(body.tree), body.parents as string[], String(body.message)) }];
    if (rest === "POST git/refs") {
      if (this.refs.has(String(body.ref))) return [422, { message: "Reference already exists" }];
      this.refs.set(String(body.ref), String(body.sha));
      return [201, { ref: body.ref, object: { type: "commit", sha: body.sha } }];
    }
    if (rest === "GET pulls") {
      const [owner, branch] = url.searchParams.get("head")!.split(":");
      assert.equal(url.searchParams.get("state"), "all");
      return [200, owner === repository.full_name.split("/")[0] ? this.pulls.filter((pull) => pull.head.ref === branch) : []];
    }
    const pull = /^GET pulls\/(\d+)$/.exec(rest);
    if (pull) {
      const found = this.pulls.find((candidate) => candidate.number === Number(pull[1]));
      return found ? [200, found] : [404, { message: "Not Found" }];
    }
    if (rest === "POST pulls") {
      if (this.pulls.some((candidate) => candidate.head.ref === body.head && candidate.state === "open")) {
        return [422, { message: "Validation Failed", errors: [{ message: `A pull request already exists for octo-org:${body.head}.` }] }];
      }
      return [201, this.pull(String(body.head), String(body.base), { draft: body.draft === true, title: String(body.title), body: String(body.body) })];
    }
    return [404, { message: "Not Found" }];
  }

  pull(branch: string, base: string, more: Partial<Pull> = {}): Pull {
    const number = this.pulls.length + 41;
    const made: Pull = {
      number,
      html_url: `https://github.com/octo-org/shop/pull/${number}`,
      state: "open",
      draft: true,
      merged_at: null,
      head: { ref: branch, sha: this.refs.get(`refs/heads/${branch}`)!, repo: { id: 9001 } },
      base: { ref: base },
      title: "",
      body: "",
      ...more,
    };
    this.pulls.push(made);
    return made;
  }

  async handle(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString();
    const body = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
    const url = new URL(request.url!, "http://github.test");
    const authorization = request.headers.authorization ?? "";
    const method = request.method!;
    this.asked.push({ method, path: url.pathname, permissions: this.keys.get(authorization.replace("Bearer ", ""))?.permissions ?? null });
    if (url.pathname.startsWith("/api/")) assert.match(String(request.headers["x-github-api-version"]), /^\d{4}-\d\d-\d\d$/);
    const reply = this.interfere?.(method, url.pathname, body) ?? this.answer(method, url, authorization, body);
    if (reply === "hang") return;
    if (reply === "drop") return void request.socket.destroy();
    const [status, answer, headers] = reply;
    response.writeHead(status, { "content-type": "application/json", "x-github-request-id": "REQ:1", ...headers });
    response.end(answer === undefined ? undefined : JSON.stringify(answer));
  }
}

// ------------------------------------------------------------------- set-up

let server: Server;
let github: FakeGitHub;
let host: CodeHost;
let base: string;
const logged: string[] = [];
const refused: string[] = [];
/** Every request of the whole file, for the last test. */
const everything: FakeGitHub["asked"] = [];
const printError = console.error;

before(async () => {
  console.error = (...parts: unknown[]) => void logged.push(parts.join(" "));
  server = createServer((request, response) => void github.handle(request, response));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  host = createGitHub({ api: `${address}/api`, web: `${address}/web`, timeoutMs: 400 });
});

after(() => {
  console.error = printError;
  server.closeAllConnections();
  server.close();
});

beforeEach(() => {
  configure();
  if (github) everything.push(...github.asked);
  github = new FakeGitHub();
  github.repositories = [
    { id: 9001, full_name: "octo-org/shop", private: true, default_branch: "main", person: { push: true } },
    { id: 9002, full_name: "octo-org/site", private: false, default_branch: "trunk", person: { push: true } },
  ];
  const tree = github.tree([
    github.file("README.md", "# Shop\n"),
    github.file("run.sh", "#!/bin/sh\necho hi\n", "100755"),
    github.file("logo.png", Buffer.from([0x89, 0x50, 0xff, 0x00])),
    github.file("big.json", "x".repeat(1024 * 1024 + 1)),
    { path: "link", mode: "120000", type: "blob", sha: github.blob("src"), size: 3 },
    { path: "vendored", mode: "160000", type: "commit", sha: "c".repeat(40) },
    github.folder("src", [
      github.file("cart.ts", "export const total = 0;\n"),
      github.file("bom.txt", "\uFEFFhé\r\n"),
      github.folder("old", [github.file("gone.ts", "x\n")]),
    ]),
  ]);
  base = github.commit(tree, [], "first");
  github.refs.set("refs/heads/main", base);
  github.refs.set("refs/heads/release/1.x", base);
});

const draft = (changes: Partial<PullRequestDraft> = {}): PullRequestDraft => ({
  repositoryId: "9001",
  repository: "octo-org/shop",
  baseBranch: "main",
  baseSha: base,
  branch: "obstack/fix-1a2b",
  title: "Count the cart again",
  body: "What was wrong and what this changes.",
  files: [
    { path: "src/cart.ts", content: "export const total = 1;\n" },
    { path: "run.sh", content: "#!/bin/sh\necho hello\n" },
    { path: "src/cart.test.ts", content: "// new\n" },
    { path: "src/old/gone.ts", content: null },
  ],
  ...changes,
});

/** The sentence a call is refused with. Anything but a FixRefusal fails the test. */
async function sentence(call: () => Promise<unknown>): Promise<string> {
  try {
    await call();
  } catch (error) {
    assert.ok(error instanceof FixRefusal, `not a refusal: ${error}`);
    refused.push(error.message);
    return error.message;
  }
  assert.fail("it was not refused");
}

const writes = () => github.asked.filter(({ method, path }) => method === "POST" && path.startsWith("/api/repos/")).map(({ path }) => path.split("/shop/")[1]);
const count = (what: string) => writes().filter((path) => path === what).length;

// -------------------------------------------------------- settings and keys

test("it is available only when every setting is there", () => {
  assert.equal(host.available(), true);
  for (const name of ["ID", "SLUG", "CLIENT_ID", "CLIENT_SECRET", "PRIVATE_KEY"]) {
    configure({ [name]: undefined });
    assert.equal(host.available(), false, name);
    configure({ [name]: "  " });
    assert.equal(host.available(), false, name);
  }
});

test("the private key may come in both formats and on one line", async () => {
  for (const PRIVATE_KEY of [PKCS8, PKCS1, PKCS1.replaceAll("\n", "\\n"), PKCS8.replaceAll("\n", "\\r\\n")]) {
    configure({ PRIVATE_KEY });
    assert.match(await host.readKey("501", "9001"), /^ghs_/);
  }
  configure({ PRIVATE_KEY: PKCS8.slice(0, 200) });
  assert.match(await sentence(() => host.readKey("501", "9001")), /private key .* cannot be read/);
});

test("the read key opens one repository, reads only, and can be cancelled twice", async () => {
  const key = await host.readKey("501", "9001");
  assert.deepEqual(github.keys.get(key), { kind: "app", repository: 9001, permissions: { metadata: "read", contents: "read" }, alive: true });
  await host.cancelKey(key);
  assert.equal(github.living(), 0);
  await host.cancelKey(key);
});

test("a key that could not be cancelled is said, so that it can be tried again", async () => {
  const key = await host.readKey("501", "9001");
  github.interfere = () => [502];
  assert.match(await sentence(() => host.cancelKey(key)), /not answering/);
});

// --------------------------------------------------------------- connecting

test("a person is asked who they are, with the state and the way back to this app", () => {
  const before = process.env.BETTER_AUTH_URL;
  try {
    process.env.BETTER_AUTH_URL = "https://app.example.test/";
    const url = new URL(host.authorizeUrl("a b&c=d"));
    assert.equal(url.pathname, "/web/login/oauth/authorize");
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      client_id: "Iv-test-client",
      state: "a b&c=d",
      redirect_uri: "https://app.example.test/api/fixes/connected",
    });
    for (const unknown of [undefined, "", "not an address"]) {
      if (unknown === undefined) delete process.env.BETTER_AUTH_URL;
      else process.env.BETTER_AUTH_URL = unknown;
      assert.equal(createGitHub().authorizeUrl("x"), "https://github.com/login/oauth/authorize?client_id=Iv-test-client&state=x");
    }
  } finally {
    if (before === undefined) delete process.env.BETTER_AUTH_URL;
    else process.env.BETTER_AUTH_URL = before;
  }
  assert.equal(createGitHub().installUrl(), "https://github.com/apps/obstack-test/installations/new");
});

test("a person gets the installations of this app that they see, and their key is cancelled", async () => {
  // 500 is another app's.
  assert.deepEqual(await host.installations("good-code"), [{ installationId: "501", account: "octo-org", hostUserId: "7", problem: null }]);
  assert.equal(github.living(), 0);
  assert.equal([...github.keys.values()].filter((key) => key.kind === "person").length, 1);
  github.seen = [];
  assert.deepEqual(await host.installations("good-code"), []);
  assert.equal(github.living(), 0);
});

test("one that is asked for by its number is found on any page, and only if it is theirs", async () => {
  github.seen = Array.from({ length: 150 }, (_, at) => ({ id: 501 + at, app_id: 77, account: { login: `org-${at}` } }));
  assert.deepEqual(await host.installations("good-code", "640"), [{ installationId: "640", account: "org-139", hostUserId: "7", problem: null }]);
  assert.equal(github.asked.filter(({ path }) => path.endsWith("/access_tokens")).length, 1);
  for (const forged of ["999", "500", "501/../../user", ""]) assert.deepEqual(await host.installations("good-code", forged), [], forged);
  assert.equal(github.living(), 0);
});

test("no more than twenty are checked, a few at a time", async () => {
  github.seen = Array.from({ length: 30 }, (_, at) => ({ id: 501 + at, app_id: 77, account: { login: `org-${at}` } }));
  let most = 0;
  github.interfere = () => void (most = Math.max(most, github.living()));
  const found = await host.installations("good-code");
  assert.deepEqual(found.map(({ account }) => account), Array.from({ length: 20 }, (_, at) => `org-${at}`));
  assert.equal(github.asked.filter(({ path }) => path.endsWith("/access_tokens")).length, 20);
  assert.ok(most <= 1 + 4, `the person's key and ${most - 1} of the app's at once`);
  assert.equal(github.living(), 0);
});

test("a person who can only read one of the repositories cannot connect them all", async () => {
  github.repositories[1].person = { push: false };
  const why = async () => {
    const [{ problem }, ...others] = await host.installations("good-code");
    assert.equal(others.length, 0);
    assert.equal(github.living(), 0);
    refused.push(problem ?? "");
    return problem ?? "";
  };
  assert.match(await why(), /repositories of octo-org that your GitHub account cannot write to/);
  delete github.repositories[1].person;
  assert.match(await why(), /cannot write to/);
});

test("more repositories than are read is more than anybody can vouch for", async () => {
  // The last one is the one they cannot write to, and it is not on any page that is read.
  github.repositories = Array.from({ length: 1001 }, (_, at) => ({ id: at + 1, full_name: `octo-org/r${at}`, private: true, default_branch: "main", person: { push: at < 1000 } }));
  const [{ problem }] = await host.installations("good-code");
  assert.match(problem ?? "", /more repositories of octo-org than obstack can check, which is 1,000/);
  github.repositories.pop();
  assert.equal((await host.installations("good-code"))[0].problem, null);
});

test("an installation that cannot be checked says why, and does not hide the others", async () => {
  github.seen = [
    { id: 501, app_id: 77, account: { login: "octo-org" } },
    { id: 502, app_id: 77, account: { login: "paused" } },
    { id: 503, app_id: 77, account: { login: "slow" } },
    { id: 504, app_id: 77, account: { slug: "a-whole-company" } },
    { id: 505, app_id: 77, account: null },
  ];
  github.interfere = (_method, path) => {
    if (path.includes("/installations/502/")) return [403, { message: "This installation has been suspended" }];
    return path.includes("/installations/503/") ? "hang" : undefined;
  };
  const found = await host.installations("good-code");
  assert.deepEqual(found.map(({ account }) => account), ["octo-org", "paused", "slow", "a-whole-company", "GitHub"]);
  const problems = found.map(({ problem }) => problem ?? "");
  refused.push(...problems.filter(Boolean));
  for (const [at, why] of [/^$/, /suspended/, /not answering/, /neither/, /neither/].entries()) assert.match(problems[at], why);
  assert.equal(github.living(), 0);
});

test("a code that is used or made up names nobody, and a person's key does not outlive a failure", async () => {
  assert.match(await sentence(() => host.installations("old-code")), /did not confirm who you are/);
  assert.deepEqual(github.asked.map(({ path }) => path), ["/web/login/oauth/access_token"]);
  github.interfere = (_method, path) => (path === "/api/user/installations" ? [502] : undefined);
  assert.match(await sentence(() => host.installations("good-code")), /not answering/);
  assert.equal(github.living(), 0);
});

// ------------------------------------------------------------------ reading

test("all pages of repositories are read, without the archived ones, and the ones in use are asked about", async () => {
  github.repositories = Array.from({ length: 150 }, (_, at) => ({
    id: at + 1, full_name: `octo-org/r${at}`, private: at % 2 === 0, default_branch: "main", archived: at === 3, person: { push: true },
  }));
  const found = await host.repositories("501", "7");
  assert.equal(found.length, 149);
  assert.deepEqual(found[1], { id: "2", name: "octo-org/r1", isPublic: true, defaultBranch: "main" });
  assert.deepEqual([...github.keys.values()][0].permissions, { metadata: "read" });
  assert.equal(github.living(), 0);

  github.repositories = Array.from({ length: 450 }, (_, at) => ({
    id: at + 1, full_name: `octo-org/r${at}`, private: true, default_branch: "main", person: { push: true }, pushed_at: new Date(at * 1000).toISOString(),
  }));
  github.asked = [];
  const last = await host.repositories("501", "7");
  assert.deepEqual([last.length, last[0].name, last.at(-1)!.name], [200, "octo-org/r449", "octo-org/r250"]);
  assert.equal(github.asked.length, 1 + 5 + 1 + 200 + 1, "a key, the pages, a name, the questions, and the end of the key");
});

test("somebody who lost their access gets nothing through the app, which has kept its own", async () => {
  const names = async () => (await host.repositories("501", "7")).map(({ name }) => name);
  const one = async (id = "9001") => (await host.repository("501", id, "7"))?.name ?? null;
  assert.deepEqual([await names(), await one()], [["octo-org/shop", "octo-org/site"], "octo-org/shop"]);
  // One that was given to the app after they connected it.
  github.repositories.push({ id: 9003, full_name: "octo-org/payroll", private: true, default_branch: "main" });
  assert.deepEqual([await names(), await one("9003")], [["octo-org/shop", "octo-org/site"], null]);
  github.repositories[0].person = { push: false };
  assert.deepEqual([await names(), await one()], [["octo-org/site"], null]);
  delete github.repositories[1].person;
  assert.deepEqual([await names(), await one("9002")], [[], null]);
  // Their own account, where nobody else decides.
  github.repositories.push({ id: 9004, full_name: "ann/tools", private: true, default_branch: "main", owner: { id: 7 } });
  assert.deepEqual([await names(), await one("9004")], [["ann/tools"], "ann/tools"]);
  github.repositories.at(-1)!.archived = true;
  assert.deepEqual([await names(), await one("9004")], [[], null]);
  assert.equal(await one("4242"), null, "one that the app may not use");
  assert.equal(github.living(), 0);
  for (const { permissions } of github.keys.values()) assert.deepEqual(permissions, { metadata: "read" });
});

test("a person is known by their number, whoever has their name now", async () => {
  github.people.set(7, "ann-renamed");
  assert.equal((await host.repository("501", "9001", "7"))?.name, "octo-org/shop");
  // Somebody else took the name between the two questions, and may do everything there.
  github.interfere = (_method, path) => (path === "/api/user/7" ? [200, { id: 7, login: "bob" }] : undefined);
  assert.equal(await host.repository("501", "9001", "7"), null);
  github.interfere = null;
  github.people.delete(7);
  assert.equal(await host.repository("501", "9001", "7"), null);
  assert.deepEqual(await host.repositories("501", "7"), []);
  assert.match(await sentence(() => host.repository("501", "9001", "../orgs/octo-org")), /does not know/);
});

test("when GitHub does not say what somebody may do, the answer is not a yes", async () => {
  const replies: [Reply | "hang" | "drop", RegExp | null][] = [
    [[403, { message: "Resource not accessible by integration" }], null],
    [[451], null],
    [[503], /not answering/],
    [[429, {}, { "retry-after": "120" }], /Try again in 2 minutes/],
    [[200, { permission: "admin" }], /does not understand/],
    [[200, { permission: "maintain", user: { id: 7 } }], null],
    ["drop", /not answering/],
    ["hang", /not answering/],
  ];
  for (const [reply, why] of replies) {
    github.interfere = (_method, path) => (path.endsWith("/shop/collaborators/ann/permission") ? reply : undefined);
    if (why) {
      assert.match(await sentence(() => host.repository("501", "9001", "7")), why);
      assert.match(await sentence(() => host.repositories("501", "7")), why);
    } else {
      assert.equal(await host.repository("501", "9001", "7"), null);
      assert.deepEqual((await host.repositories("501", "7")).map(({ id }) => id), ["9002"], "the others are still there");
    }
  }
  github.interfere = (_method, path) => (path === "/api/user/7" ? [502] : undefined);
  assert.match(await sentence(() => host.repository("501", "9001", "7")), /not answering/);
  assert.equal(github.living(), 0);
});

test("the head of a branch, also one with a slash in its name, by the repository's name of today", async () => {
  github.repositories[0].full_name = "octo-org/store";
  assert.equal(await host.head("501", "9001", "main"), base);
  assert.equal(await host.head("501", "9001", "release/1.x"), base);
  assert.match(await sentence(() => host.head("501", "9001", "nope")), /no branch nope/);
  assert.equal(github.living(), 0);
});

test("files are read as they are at the commit, and one that is not there is null", async () => {
  const files = await host.readFiles("501", "9001", base, ["src/cart.ts", "src/bom.txt", "src/none.ts", "nowhere/at/all.ts"]);
  assert.deepEqual([...files], [
    ["src/cart.ts", "export const total = 0;\n"],
    ["src/bom.txt", "\uFEFFhé\r\n"],
    ["src/none.ts", null],
    ["nowhere/at/all.ts", null],
  ]);
  assert.deepEqual([...github.keys.values()].map(({ repository, permissions }) => ({ repository, permissions })), [
    { repository: 9001, permissions: { metadata: "read", contents: "read" } },
  ]);
  assert.equal(github.living(), 0);
});

test("links, other repositories, large files and pictures are not read", async () => {
  // A PatchRefusal, because it is about the change: asking again would not help.
  const read = (path: string) => sentence(() => host.readFiles("501", "9001", base, [path]).catch((error) => (assert.ok(error instanceof PatchRefusal), Promise.reject(error))));
  assert.match(await read("link"), /symbolic link/);
  assert.match(await read("link/cart.ts"), /symbolic link/);
  assert.match(await read("vendored"), /another repository/);
  assert.match(await read("vendored/x.ts"), /another repository/);
  assert.match(await read("src"), /where the repository has a folder/);
  assert.match(await read("README.md/x"), /where the repository has a folder/);
  assert.match(await read("../secrets"), /outside the repository/);
  assert.match(await read("logo.png"), /not text/);
  github.asked = [];
  assert.match(await read("big.json"), /larger than 1 MB/);
  assert.ok(!github.asked.some(({ path }) => path.includes("/git/blobs/")), "it was refused by its size, not after the download");
  assert.equal(github.living(), 0);
});

test("the state of a pull request, read with a key for pull requests only", async () => {
  github.pull("obstack/a", "main", { head: { ref: "obstack/a", sha: base, repo: { id: 9001 } } });
  github.pull("obstack/b", "main", { state: "closed", merged_at: "2026-12-01T10:00:00Z", head: { ref: "obstack/b", sha: base, repo: null } });
  github.pull("obstack/c", "main", { state: "closed", head: { ref: "obstack/c", sha: base, repo: null } });
  assert.deepEqual(await host.pullRequestState("501", "9001", 41), { state: "open", mergedAt: null });
  assert.deepEqual(await host.pullRequestState("501", "9001", 42), { state: "merged", mergedAt: new Date("2026-12-01T10:00:00Z") });
  assert.deepEqual(await host.pullRequestState("501", "9001", 43), { state: "closed", mergedAt: null });
  assert.ok([...github.keys.values()].every(({ permissions }) => JSON.stringify(permissions) === '{"metadata":"read","pull_requests":"read"}'));
  assert.equal(github.living(), 0);
});

// ----------------------------------------------------------- pull requests

test("a change becomes one commit on a new branch and a draft", async () => {
  assert.deepEqual(await host.openPullRequest("501", draft()), { number: 41, url: "https://github.com/octo-org/shop/pull/41" });
  const head = github.refs.get("refs/heads/obstack/fix-1a2b")!;
  assert.deepEqual(github.commits.get(head)!.parents, [base]);
  const before = github.files(base);
  const expected: Record<string, string> = {
    ...before,
    "src/cart.ts": "100644 export const total = 1;\n",
    "run.sh": "100755 #!/bin/sh\necho hello\n",
    "src/cart.test.ts": "100644 // new\n",
  };
  delete expected["src/old/gone.ts"];
  assert.deepEqual(github.files(head), expected);
  const [pull] = github.pulls;
  assert.deepEqual([pull.draft, pull.base.ref, pull.title, pull.body], [true, "main", "Count the cart again", "What was wrong and what this changes."]);
  assert.equal(github.refs.get("refs/heads/main"), base, "the base branch is where it was");
  assert.deepEqual([...github.keys.values()].map(({ repository, permissions, alive }) => ({ repository, permissions, alive })), [
    { repository: 9001, permissions: { metadata: "read", contents: "write", pull_requests: "write" }, alive: false },
  ]);
});

test("a branch name that is free is no failure in the log, and a branch that should be there is one", async () => {
  const reading = () => logged.filter((line) => line.includes("reading a branch: status 404")).length;
  const before = reading();
  await host.openPullRequest("501", draft());
  assert.equal(reading(), before);
  await sentence(() => host.head("501", "9001", "nope"));
  assert.equal(reading(), before + 1);
});

test("an attempt that broke off anywhere is finished, and nothing is there twice", async () => {
  for (const step of ["git/blobs", "git/trees", "git/commits", "git/refs", "pulls"]) {
    for (const lost of ["before", "after"] as const) {
      const branch = `obstack/${step.replace("/", "-")}-${lost}`;
      const pullsBefore = github.pulls.length;
      github.interfere = (method, path, body) => {
        if (method !== "POST" || !path.endsWith(`/shop/${step}`)) return undefined;
        // "after": GitHub did it, and the answer never came.
        if (lost === "after") github.answer(method, new URL(path, "http://github.test"), `Bearer ${[...github.keys.keys()].at(-1)}`, body);
        return "drop";
      };
      const attempt = () => host.openPullRequest("501", draft({ branch }));
      // Whether there is a pull request now is known only for the steps before it, so only those are a refusal.
      if (step === "pulls") await assert.rejects(attempt, (error) => !(error instanceof FixRefusal) && /did not say whether/.test(String(error)));
      else assert.match(await sentence(attempt), /not answering/);
      github.interfere = null;
      const { number } = await host.openPullRequest("501", draft({ branch }));
      assert.equal(github.pulls.length, pullsBefore + 1, branch);
      assert.deepEqual(await host.openPullRequest("501", draft({ branch })), { number, url: `https://github.com/octo-org/shop/pull/${number}` });
      assert.equal(github.pulls.length, pullsBefore + 1, branch);
    }
  }
  assert.equal(github.living(), 0);
});

test("two attempts at once end with one branch and one pull request", async () => {
  const [one, two] = await Promise.all([host.openPullRequest("501", draft()), host.openPullRequest("501", draft())]);
  assert.deepEqual(one, two);
  assert.equal(github.pulls.length, 1);
});

test("a pull request that was merged or closed meanwhile is found, also when its branch is gone", async () => {
  await host.openPullRequest("501", draft());
  Object.assign(github.pulls[0], { state: "closed", merged_at: "2026-12-01T10:00:00Z", draft: false });
  github.refs.delete("refs/heads/obstack/fix-1a2b");
  assert.equal((await host.openPullRequest("501", draft())).number, 41);
  assert.equal(github.refs.has("refs/heads/obstack/fix-1a2b"), false);
});

test("a branch or a pull request with something else in it is left alone", async () => {
  const other = github.commit(github.tree([github.file("a", "b")]), [base], "somebody's");
  github.refs.set("refs/heads/obstack/fix-1a2b", other);
  assert.match(await sentence(() => host.openPullRequest("501", draft())), /exists already with something else/);
  assert.equal(github.refs.get("refs/heads/obstack/fix-1a2b"), other);
  github.pull("obstack/fix-1a2b", "main");
  assert.match(await sentence(() => host.openPullRequest("501", draft())), /Pull request #41 .* does not open a second one/);
  assert.equal(count("pulls"), 0);
  // The same files on another starting point are not the same change either.
  github.pulls = [];
  github.refs.delete("refs/heads/obstack/fix-1a2b");
  await host.openPullRequest("501", draft());
  const later = github.commit(github.commits.get(base)!.tree, [base], "later");
  assert.match(await sentence(() => host.openPullRequest("501", draft({ baseSha: later }))), /Pull request #41/);
});

test("where there are no drafts, no other kind is opened", async () => {
  github.interfere = (method, path) =>
    method === "POST" && path.endsWith("/pulls") ? [422, { message: "Draft pull requests are not supported in this repository." }] : undefined;
  assert.match(await sentence(() => host.openPullRequest("501", draft())), /no draft pull requests .* on the branch obstack\/fix-1a2b/);
  assert.equal(count("pulls"), 1, "it was not tried again as a normal one");

  github.interfere = (method, path) => (method === "POST" && path.endsWith("/pulls") ? [201, { ...github.pull("obstack/fix-1a2b", "main"), draft: false }] : undefined);
  assert.match(await sentence(() => host.openPullRequest("501", draft())), /as a normal one instead of a draft/);
});

test("obstack only makes its own branches, and never the one it started from", async () => {
  for (const branch of ["main", "fix-1", "obstack", "obstack/", "/obstack/x", "obstack/../main", "obstack/a..b", "obstack/a b", "obstack/x.lock", "obstack/x/", "refs/heads/obstack/x", "obstack/-x"]) {
    assert.match(await sentence(() => host.openPullRequest("501", draft({ branch }))), /whose name starts with obstack\//, branch);
  }
  assert.match(await sentence(() => host.openPullRequest("501", draft({ branch: "obstack/next", baseBranch: "obstack/next" }))), /never writes to the branch/);
  assert.match(await sentence(() => host.openPullRequest("501", draft({ baseSha: "main" }))), /not a commit/);
  assert.equal(github.asked.length, 0, "all of it before anything is sent");
});

test("a change that cannot be made is refused before anything is written", async () => {
  const refuse = (files: PullRequestDraft["files"]) => sentence(() => host.openPullRequest("501", draft({ files })));
  assert.match(await refuse([]), /empty/);
  assert.match(await refuse([{ path: "none.ts", content: null }]), /deletes a file that is not/);
  assert.match(await refuse([{ path: "link/x.ts", content: "x" }]), /symbolic link/);
  assert.match(await refuse([{ path: "a", content: "x" }, { path: "a", content: "y" }]), /same file twice/);
  assert.match(await refuse([{ path: ".github/workflows/ci.yml", content: "x" }]), /what your CI runs/);
  assert.match(await refuse([{ path: ".git/config", content: "x" }]), /outside the repository/);
  assert.match(await refuse([{ path: "new.txt", content: "x".repeat(1024 * 1024 + 1) }]), /larger than 1 MB/);
  assert.match(await refuse(Array.from({ length: 51 }, (_, at) => ({ path: `f${at}`, content: "x" }))), /more files/);
  assert.deepEqual(writes(), []);
  assert.match(await refuse([{ path: "README.md", content: "# Shop\n" }]), /leaves every file as it is/);
  assert.equal(github.living(), 0);
});

// ----------------------------------------------------------------- failures

test("each way GitHub can say no has its own sentence", async () => {
  const head = () => sentence(() => host.head("501", "9001", "main"));
  github.suspended = true;
  assert.match(await head(), /suspended/);
  github.suspended = false;
  github.installed = false;
  assert.match(await head(), /no longer installed/);
  github.installed = true;
  assert.match(await sentence(() => host.head("501", "4242", "main")), /did not give obstack a key for this repository/);
  configure({ CLIENT_ID: "another" });
  assert.match(await head(), /did not accept this server's GitHub App/);
  configure({ SLUG: undefined });
  assert.match(await head(), /no GitHub App set up/);
  configure();

  const inside = async (reply: Reply | "hang" | "drop") => {
    github.interfere = (_method, path) => (path.includes("/git/ref/") ? reply : undefined);
    const text = await head();
    github.interfere = null;
    assert.equal(github.living(), 0, "the key is cancelled after a failure too");
    return text;
  };
  assert.match(await inside([401, { message: "Bad credentials" }]), /no longer accepts the key/);
  assert.match(await inside([403, { message: "Resource not accessible by integration" }]), /does not allow obstack/);
  assert.match(await inside([403, { message: "Repository was archived so is read-only." }]), /archived/);
  assert.match(await inside([403, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 600) }]), /Try again in (10|11) minutes/);
  assert.match(await inside([403, { message: "You have exceeded a secondary rate limit" }]), /Try again in a minute/);
  assert.match(await inside([429, {}, { "retry-after": "120" }]), /Try again in 2 minutes/);
  assert.match(await inside([409, { message: "Git Repository is empty." }]), /empty or not ready/);
  assert.match(await inside([503]), /not answering/);
  assert.match(await inside([200, { ref: 5 }]), /does not understand/);
  assert.match(await inside([302, {}, { location: "http://127.0.0.1:1/elsewhere" }]), /did not accept/);
  assert.match(await inside("drop"), /not answering/);
  assert.match(await inside("hang"), /not answering/);
});

test("a branch and a pull request that GitHub does not accept are said", async () => {
  github.interfere = (method, path) => (method === "POST" && path.endsWith("/git/refs") ? [422, { message: "Repository rule violations found" }] : undefined);
  assert.match(await sentence(() => host.openPullRequest("501", draft())), /did not accept the branch .* rule/);
  github.interfere = (method, path) => (method === "POST" && path.endsWith("/pulls") ? [422, { message: "Validation Failed", errors: [{ field: "base", code: "invalid" }] }] : undefined);
  assert.match(await sentence(() => host.openPullRequest("501", draft())), /did not accept a pull request .* into main/);
  for (const reply of [[502], [201, { number: "?" }]] as Reply[]) {
    github.interfere = (method, path) => (method === "POST" && path.endsWith("/pulls") ? reply : undefined);
    await assert.rejects(host.openPullRequest("501", draft()), (error) => !(error instanceof FixRefusal));
  }
  github.interfere = (_method, path) => (path.endsWith("/git/blobs") ? [403, { message: "Resource not accessible by integration" }] : undefined);
  assert.match(await sentence(() => host.openPullRequest("501", draft())), /does not allow obstack/);
  assert.equal(github.living(), 0);
});

test("a key that cannot be cancelled does not hide what happened", async () => {
  github.interfere = (method) => (method === "DELETE" ? [500] : undefined);
  assert.equal(await host.head("501", "9001", "main"), base);
  assert.match(await sentence(() => host.head("501", "9001", "nope")), /no branch nope/);
});

// -------------------------------------------------------------- everything

test("no key, code or secret is in a sentence or in the log", () => {
  const text = [...logged, ...refused].join("\n");
  assert.ok(logged.length > 20 && refused.length > 40);
  assert.doesNotMatch(text, /gh[su]_|Bearer|Basic|eyJ|good-code|old-code|BEGIN|secret\d/);
  assert.ok(!text.includes(CLIENT_SECRET));
  assert.doesNotMatch(logged.join("\n"), /octo-org|cart/, "nor a name of the customer's in the log");
});

test("these are all the requests obstack ever sends to GitHub", () => {
  everything.push(...github.asked);
  const plain = (path: string) =>
    path
      .replace(/^\/api\/repos\/[^/]+\/[^/]+/, "/api/repos/{repository}")
      .replace(/\/(commits|trees|blobs)\/\w+$/, "/$1/{sha}")
      .replace(/\/ref\/heads\/.+$/, "/ref/heads/{branch}")
      .replace(/\/pulls\/\d+$/, "/pulls/{number}")
      .replace(/\/collaborators\/[^/]+\//, "/collaborators/{name}/")
      .replace(/^\/api\/user\/\d+$/, "/api/user/{id}")
      .replace(/\/installations\/\d+/, "/installations/{id}");
  assert.deepEqual([...new Set(everything.map(({ method, path }) => `${method} ${plain(path)}`))].sort(), [
    "DELETE /api/applications/Iv-test-client/token",
    "DELETE /api/installation/token",
    "GET /api/installation/repositories",
    "GET /api/repos/{repository}/collaborators/{name}/permission",
    "GET /api/repos/{repository}/git/blobs/{sha}",
    "GET /api/repos/{repository}/git/commits/{sha}",
    "GET /api/repos/{repository}/git/ref/heads/{branch}",
    "GET /api/repos/{repository}/git/trees/{sha}",
    "GET /api/repos/{repository}/pulls",
    "GET /api/repos/{repository}/pulls/{number}",
    "GET /api/user",
    "GET /api/user/installations",
    "GET /api/user/installations/{id}/repositories",
    "GET /api/user/{id}",
    "POST /api/app/installations/{id}/access_tokens",
    "POST /api/repos/{repository}/git/blobs",
    "POST /api/repos/{repository}/git/commits",
    "POST /api/repos/{repository}/git/refs",
    "POST /api/repos/{repository}/git/trees",
    "POST /api/repos/{repository}/pulls",
    "POST /web/login/oauth/access_token",
  ]);
  // The two that delete end a key. Everything that writes to a repository adds something new to it.
  for (const { method, path, permissions } of everything) {
    if (method === "POST" && path.startsWith("/api/repos/")) assert.deepEqual(permissions, { metadata: "read", contents: "write", pull_requests: "write" });
    else if (permissions && path.startsWith("/api/repos/") && permissions.contents !== "write") assert.equal(method, "GET");
  }
});
