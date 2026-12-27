import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { createLinear, linear } from "./client";
import { LinearProblem, NoAnswer, NotAccepted, SaidNo, type Linear } from "./types";

// run with: npx tsx --conditions react-server --test src/server/linear/client.test.ts
//
// Linear is played by a small server on this machine. No account, app or key of anyone's is involved.
const SECRET = "client-secret-for-the-test";
const ACCESS = "access-token-for-the-test";
const REFRESH = "refresh-token-for-the-test";

function configure(changes: Record<string, string | undefined> = {}) {
  const settings = { OBSTACK_LINEAR_CLIENT_ID: "client-id-for-the-test", OBSTACK_LINEAR_CLIENT_SECRET: SECRET, BETTER_AUTH_URL: "https://app.example.test/", ...changes };
  for (const [name, value] of Object.entries(settings)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

type Reply = [status: number, body?: unknown, headers?: Record<string, string>] | "hang" | "drop";
let reply: (path: string, fields: Record<string, string>) => Reply = () => [500];
let asked: { method: string; path: string; authorization: string | null; type: string; fields: Record<string, string> }[] = [];

async function answer(request: IncomingMessage, response: ServerResponse) {
  let text = "";
  for await (const part of request) text += part;
  const type = request.headers["content-type"] ?? "";
  const fields = type === "application/json" ? JSON.parse(text) : Object.fromEntries(new URLSearchParams(text));
  asked.push({ method: request.method!, path: request.url!, authorization: request.headers.authorization ?? null, type, fields });
  const said = reply(request.url!, fields);
  if (said === "hang") return;
  if (said === "drop") return void request.socket.destroy();
  const [status, body, headers] = said;
  response.writeHead(status, { "content-type": "application/json", ...headers }).end(typeof body === "string" ? body : JSON.stringify(body ?? null));
}

let server: Server;
let at: Linear;
/** Everything that was logged or thrown, for the last test. */
const said: string[] = [];
const { error } = console;
before(async () => {
  server = createServer((request, response) => void answer(request, response));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  at = createLinear({ api: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, web: "https://linear.example.test", timeoutMs: 300 });
  console.error = (...parts: unknown[]) => void said.push(parts.map(String).join(" "));
});
after(() => {
  console.error = error;
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  configure();
  asked = [];
});

const failure = async (work: Promise<unknown>): Promise<LinearProblem> => {
  const thrown = await work.then(
    () => assert.fail("it worked"),
    (error: unknown) => error,
  );
  assert.ok(thrown instanceof LinearProblem, String(thrown));
  said.push(thrown.message, thrown.stack ?? "");
  return thrown;
};
const GOOD = { access_token: ACCESS, token_type: "Bearer", expires_in: 86399, scope: "read issues:create", refresh_token: REFRESH };
const NEW = { id: "0b7c0a5e-2f1d-4a37-9d6e-6a1c5b3e9f00", teamId: "team-1", title: "A title", description: "Some words" };
const ISSUE = { id: NEW.id, identifier: "ENG-12", url: "https://linear.app/demo/issue/ENG-12/a-title", trashed: null, state: { name: "Todo", type: "unstarted" } };
const LINK = { issueId: NEW.id, title: "Horus request", subtitle: "shop, production", url: "https://obstack.example.test/app/horus/fix_0123456789abcdef" };
const calls: Record<string, () => Promise<unknown>> = {
  exchange: () => at.exchange("the-code"),
  refresh: () => at.refresh(REFRESH),
  workspace: () => at.workspace(ACCESS),
  teams: () => at.teams(ACCESS),
  createIssue: () => at.createIssue(ACCESS, NEW),
  issues: () => at.issues(ACCESS, [NEW.id]),
  attach: () => at.attach(ACCESS, LINK),
  searchIssues: () => at.searchIssues(ACCESS, { teamId: "team-1", term: "checkout fails", first: 10 }),
  readIssue: () => at.readIssue(ACCESS, { teamId: "team-1", identifier: "ENG-12" }),
};
const TICKET = {
  identifier: "ENG-12", title: "Checkout fails", url: ISSUE.url, trashed: null, state: ISSUE.state, team: { id: "team-1" },
  createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-20T09:30:00.000Z", completedAt: null, canceledAt: null,
};
const READ = { identifier: "ENG-12", title: "Checkout fails", url: ISSUE.url, state: ISSUE.state, createdAt: TICKET.createdAt, updatedAt: TICKET.updatedAt, closedAt: null };

test("Linear is there only with both settings and an address of our own", () => {
  assert.equal(linear.available(), true);
  for (const missing of ["OBSTACK_LINEAR_CLIENT_ID", "OBSTACK_LINEAR_CLIENT_SECRET", "BETTER_AUTH_URL"]) {
    for (const value of [undefined, "", "  "]) {
      configure({ [missing]: value });
      assert.equal(linear.available(), false, `${missing}=${value}`);
      assert.throws(() => linear.authorizeUrl("x"), LinearProblem);
    }
  }
  configure({ BETTER_AUTH_URL: "not an address" });
  assert.equal(linear.available(), false);
});

test("a person is sent to Linear with two permissions, as the app, and has to say yes each time", () => {
  const url = new URL(linear.authorizeUrl("the.state"));
  assert.equal(url.origin + url.pathname, "https://linear.app/oauth/authorize");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    client_id: "client-id-for-the-test", redirect_uri: "https://app.example.test/api/linear/connected", response_type: "code", scope: "read,issues:create", actor: "app", prompt: "consent", state: "the.state",
  });
  assert.ok(!url.href.includes(SECRET));
});

test("the keys come in one form and are read from one answer", async () => {
  reply = () => [200, GOOD];
  assert.deepEqual(await at.exchange("the-code"), { accessToken: ACCESS, refreshToken: REFRESH, seconds: 86399 });
  assert.deepEqual(await at.refresh("the-old-one"), { accessToken: ACCESS, refreshToken: REFRESH, seconds: 86399 });
  const app = { client_id: "client-id-for-the-test", client_secret: SECRET };
  assert.deepEqual(asked, [
    { method: "POST", path: "/oauth/token", authorization: null, type: "application/x-www-form-urlencoded", fields: { grant_type: "authorization_code", code: "the-code", redirect_uri: "https://app.example.test/api/linear/connected", ...app } },
    { method: "POST", path: "/oauth/token", authorization: null, type: "application/x-www-form-urlencoded", fields: { grant_type: "refresh_token", refresh_token: "the-old-one", ...app } },
  ]);
});

test("an answer without both keys is no connection that would end tomorrow", async () => {
  for (const without of ["access_token", "refresh_token", "expires_in"]) {
    reply = () => [200, { ...GOOD, [without]: undefined }];
    assert.ok((await failure(at.exchange("the-code"))) instanceof NoAnswer);
  }
});

test("a refused refresh is the end of the connection, and this server's own mistake is not", async () => {
  for (const [status, body] of [[400, { error: "invalid_grant" }], [400, { error: "Error", error_description: "x" }], [401, null], [403, {}]] as const) {
    reply = () => [status, body];
    assert.ok((await failure(at.refresh(REFRESH))) instanceof NotAccepted, String(status));
  }
  for (const code of ["invalid_client", "unauthorized_client"]) {
    reply = () => [401, { error: code }];
    assert.ok((await failure(at.refresh(REFRESH))) instanceof NoAnswer, code);
    assert.ok(said.some((line) => line.includes("Check OBSTACK_LINEAR_CLIENT_ID")));
  }
  for (const status of [400, 403]) {
    reply = () => [status, "<html>"];
    assert.ok((await failure(at.refresh(REFRESH))) instanceof NoAnswer, "a page is not Linear's answer");
  }
  reply = () => [400, { error: "invalid_grant" }];
  assert.ok((await failure(at.exchange("the-code"))) instanceof SaidNo);
});

test("an outage, a timeout and a limit end nothing, whatever was asked", async () => {
  const outages: Reply[] = [
    "hang", "drop", [500], [502, "<html>"], [503, {}], [429, { errors: [{ message: "x", extensions: { code: "RATELIMITED" } }] }], [302, "", { location: "https://evil.example.test" }], [200, "not json"], [200, {}],
  ];
  for (const outage of outages) {
    for (const [name, call] of Object.entries(calls)) {
      reply = () => outage;
      assert.ok((await failure(call())) instanceof NoAnswer, `${name} ${JSON.stringify(outage)}`);
    }
  }
  // A limit that comes with the status of a request that was wrong.
  reply = () => [400, { errors: [{ message: "x", extensions: { code: "RATELIMITED" } }] }];
  assert.ok((await failure(at.teams(ACCESS))) instanceof NoAnswer);
  reply = () => [200, { errors: [{ message: "x", extensions: { code: "INTERNAL_SERVER_ERROR" } }], data: null }];
  assert.ok((await failure(at.teams(ACCESS))) instanceof NoAnswer);
});

test("a question tells a key that is over from a no", async () => {
  reply = () => [401, { errors: [{ message: "x" }] }];
  assert.ok((await failure(at.teams(ACCESS))) instanceof NotAccepted);
  reply = () => [200, { errors: [{ message: "x", extensions: { code: "AUTHENTICATION_ERROR" } }] }];
  assert.ok((await failure(at.teams(ACCESS))) instanceof NotAccepted);
  for (const status of [200, 400, 403]) {
    reply = () => [status, { errors: [{ message: `no, ${ACCESS}`, extensions: { code: "FORBIDDEN" } }] }];
    assert.ok((await failure(at.teams(ACCESS))) instanceof SaidNo, String(status));
  }
  // A page that says no in front of Linear is not Linear.
  reply = () => [403, "<html>"];
  assert.ok((await failure(at.teams(ACCESS))) instanceof NoAnswer);
});

test("the workspace and the teams, with names that are only text", async () => {
  reply = () => [200, { data: { organization: { id: "org-1", name: "  De\u202emo \n one  " } } }];
  assert.deepEqual(await at.workspace(ACCESS), { id: "org-1", name: "Demo one" });
  const team = (id: string, name: string, over = {}) => ({ id, key: id.toUpperCase(), name, retiredAt: null, archivedAt: null, ...over });
  reply = () => [200, { data: { teams: { nodes: [team("ops", "Operations"), team("old", "Old", { retiredAt: "2026-01-01" }), team("gone", "Gone", { archivedAt: "2026-01-01" }), team("eng", "Engineering"), team("x", "y".repeat(5_000))] } } }];
  const teams = await at.teams(ACCESS);
  assert.deepEqual(teams.map(({ id }) => id), ["eng", "ops", "x"], "one that takes no issues can't be chosen");
  assert.deepEqual(teams[0], { id: "eng", key: "ENG", name: "Engineering" });
  assert.ok(teams[2].name.length < 110);
  assert.deepEqual(asked.map(({ path, authorization, type }) => [path, authorization, type]), Array(2).fill(["/graphql", `Bearer ${ACCESS}`, "application/json"]));
});

test("a ticket is made under our own id, in the team, and nothing else is set", async () => {
  reply = () => [200, { data: { issueCreate: { success: true, issue: ISSUE } } }];
  assert.deepEqual(await at.createIssue(ACCESS, NEW), { ...ISSUE, trashed: false });
  const { query, variables } = asked[0].fields as unknown as { query: string; variables: unknown };
  assert.match(query, /^mutation \(\$input: IssueCreateInput!\) \{ issueCreate\(input: \$input\) /);
  assert.deepEqual(variables, { input: NEW });
  reply = () => [200, { data: { issueCreate: { success: false, issue: null } } }];
  assert.ok((await failure(at.createIssue(ACCESS, NEW))) instanceof SaidNo);
  // It says that it did, and nobody can say what. Whoever looks for the id finds out.
  reply = () => [200, { data: { issueCreate: { success: true, issue: null } } }];
  assert.ok((await failure(at.createIssue(ACCESS, NEW))) instanceof NoAnswer);
});

test("tickets are read together, also the ones put away, and their texts are only texts", async () => {
  const over = { identifier: "ENG-13", url: "https://linear.app.example.test/x", trashed: true, state: { name: ` In \u202e\n${"x".repeat(5_000)}`, type: "started" } };
  reply = () => [200, { data: { issues: { nodes: [ISSUE, { ...ISSUE, ...over }] } } }];
  const [first, second] = await at.issues(ACCESS, [NEW.id, "another"]);
  assert.deepEqual(first, { ...ISSUE, trashed: false });
  assert.deepEqual([second.url, second.trashed], [null, true]);
  assert.match(second.state.name, /^In x+…$/);
  assert.ok(second.state.name.length < 110);
  const { query, variables } = asked[0].fields as unknown as { query: string; variables: unknown };
  assert.match(query, /issues\(filter: \{ id: \{ in: \$ids \} \}, first: \$first, includeArchived: true\)/);
  assert.deepEqual(variables, { ids: [NEW.id, "another"], first: 50 });
  assert.deepEqual([await at.issues(ACCESS, []), asked.length], [[], 1], "nothing is asked for nothing");
  await assert.rejects(at.issues(ACCESS, Array(51).fill("x")), /at most/);
  for (const wrong of [{ identifier: "<b>" }, { state: null }, { state: { name: "x", type: "a b" } }]) {
    reply = () => [200, { data: { issues: { nodes: [{ ...ISSUE, ...wrong }] } } }];
    assert.ok((await failure(at.issues(ACCESS, [NEW.id]))) instanceof NoAnswer);
  }
});

test("a link is put on a ticket", async () => {
  reply = () => [200, { data: { attachmentCreate: { success: true } } }];
  await at.attach(ACCESS, LINK);
  assert.deepEqual((asked[0].fields as { variables?: unknown }).variables, { input: LINK });
  reply = () => [200, { data: { attachmentCreate: { success: false } } }];
  assert.ok((await failure(at.attach(ACCESS, LINK))) instanceof SaidNo);
});

test("a search stays in the team, and what Linear answers from another one is dropped here", async () => {
  const others = [{ ...TICKET, identifier: "DES-3", team: { id: "team-2" } }, { ...TICKET, identifier: "ENG-13", trashed: true }];
  const long = { ...TICKET, identifier: "ENG-14", title: ` a \u202e\n${"x".repeat(5_000)}`, url: "https://linear.app.example.test/x", completedAt: "2026-12-21T00:00:00Z" };
  reply = () => [200, { data: { searchIssues: { nodes: [TICKET, ...others, long] } } }];
  const [first, second, ...rest] = await at.searchIssues(ACCESS, { teamId: "team-1", term: "checkout fails", first: 10 });
  assert.deepEqual([first, rest], [READ, []]);
  assert.deepEqual([second.identifier, second.url, second.closedAt], ["ENG-14", null, "2026-12-21T00:00:00.000Z"]);
  assert.match(second.title, /^a x+…$/);
  const { query, variables } = asked[0].fields as unknown as { query: string; variables: unknown };
  assert.match(query, /searchIssues\(term: \$term, teamId: \$teamId, first: \$first, includeComments: false, includeArchived: true\)/);
  assert.deepEqual(variables, { term: "checkout fails", teamId: "team-1", first: 10 });
});

test("a ticket is opened by its number in the team, and one of another team is not found", async () => {
  const open = async (identifier: string, ...nodes: object[]) => {
    reply = () => [200, { data: { issues: { nodes } } }];
    return at.readIssue(ACCESS, { teamId: "team-1", identifier });
  };
  assert.deepEqual(await open("eng-12", { ...TICKET, description: "It **fails**\n\u202eevery time" }), { ...READ, description: "It **fails**\nevery time" });
  const { query, variables } = asked[0].fields as unknown as { query: string; variables: unknown };
  assert.match(query, /issues\(filter: \{ team: \{ id: \{ eq: \$teamId \} \}, number: \{ eq: \$number \} \}, first: 1, includeArchived: true\)/);
  assert.deepEqual(variables, { teamId: "team-1", number: 12 });
  assert.equal((await open("ENG-12", { ...TICKET, description: null }))?.description, "");
  assert.equal(await open("ENG-12"), null);
  assert.equal(await open("DES-12", TICKET), null, "the number is one team's and the name is another's");
  assert.equal(await open("ENG-12", { ...TICKET, team: { id: "team-2" } }), null);
  assert.equal(await open("ENG-12", { ...TICKET, trashed: true }), null);
});

test("every question to Linear reads something, makes an issue or links it, and none changes or deletes one", () => {
  const source = readFileSync(new URL("./client.ts", import.meta.url), "utf8");
  assert.deepEqual([...source.matchAll(/query (?:\([^)]*\) )?\{ (\w+)/g)].map(([, field]) => field), ["organization", "teams", "issues", "searchIssues", "issues"]);
  // What it asks for is these names and no others: no person, and nothing that people wrote below a ticket.
  assert.deepEqual([...source.matchAll(/^const (?:ISSUE|TICKET) = "(.*)";$/gm)].map(([, fields]) => fields), [
    "id identifier url trashed state { name type }",
    "identifier title url trashed state { name type } team { id } createdAt updatedAt completedAt canceledAt",
  ]);
  assert.deepEqual(source.match(/mutation [^{]*\{ \w+/g), ["mutation ($input: IssueCreateInput!) { issueCreate", "mutation ($input: AttachmentCreateInput!) { attachmentCreate"]);
  assert.deepEqual([...source.matchAll(/"\/(?:oauth|graphql)[\w/]*"/g)].map(([path]) => path).toSorted(), ['"/graphql"', '"/oauth/revoke"', '"/oauth/token"', '"/oauth/token"']);
});

test("ending the access ends both keys, and one that is over already is fine", async () => {
  for (const [first, second] of [[200, 200], [200, 401], [400, 400], [400, 401], [401, 200]]) {
    asked = [];
    reply = () => [asked.length === 1 ? first : second];
    await at.revoke({ accessToken: ACCESS, refreshToken: REFRESH });
    assert.deepEqual(asked.map(({ path, fields }) => [path, fields]), [
      ["/oauth/revoke", { token: REFRESH, token_type_hint: "refresh_token" }],
      ["/oauth/revoke", { token: ACCESS, token_type_hint: "access_token" }],
    ]);
  }
  // Two keys that Linear does not know say nothing about whether the access is over.
  for (const outage of ["drop", [500], [401]] as Reply[]) {
    reply = () => outage;
    assert.ok((await failure(at.revoke({ accessToken: ACCESS, refreshToken: REFRESH }))) instanceof NoAnswer);
  }
});

test("no key, no secret and nothing that Linear answered is in a log line or an error", async () => {
  const body = { error: "x y", error_description: `your ${REFRESH}`, errors: [{ message: `your ${ACCESS}`, extensions: { code: `bad ${ACCESS}` } }], access_token: ACCESS };
  for (const status of [200, 400, 401, 403, 429, 500]) {
    reply = () => [status, body];
    for (const call of Object.values(calls)) await call().catch((error: Error) => said.push(String(error), error.stack ?? ""));
    await at.revoke({ accessToken: ACCESS, refreshToken: REFRESH }).catch((error: Error) => said.push(String(error)));
  }
  assert.ok(said.length > 50);
  for (const line of said) assert.doesNotMatch(line, new RegExp(`${SECRET}|${ACCESS}|${REFRESH}|the-code|client-id-for`), line);
});
