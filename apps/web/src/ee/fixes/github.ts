// Under the obstack Commercial Licence, not the MIT licence: see ee/LICENSE at the root of the repository.
import "server-only";
import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import { z } from "zod";
import { PatchRefusal } from "@/server/fixes/patch";
import { FixRefusal, type CodeHost, type Installation, type PullRequestDraft } from "@/server/fixes/types";

/**
 * GitHub, through a GitHub App. The only file that calls it.
 *
 * The app's own private key never leaves this process. Every call makes a key that is good for
 * the one thing it does: one repository, only the permissions named here, an hour at most, and
 * cancelled as soon as the call is over. Only `openPullRequest` can ask for a key that writes.
 *
 * What is not here is on purpose: nothing merges, approves, closes or deletes, no branch is ever
 * moved, and the base branch is only ever read. `github.test.ts` holds the list of every request
 * this file can send.
 */

/** Where GitHub is and how long one request may take. Only a test gives another one: a setting could send keys elsewhere. */
interface Hosts {
  api: string;
  web: string;
  timeoutMs: number;
}

const GITHUB: Hosts = { api: "https://api.github.com", web: "https://github.com", timeoutMs: 15_000 };

/** GitHub keeps a version for two years after the next one. Naming none means whichever is the default that day. */
const API_VERSION = "2026-03-10";
const PER_PAGE = 100;
/** A thousand repositories. An account with more has to choose which ones the app may see. */
const MAX_PAGES = 10;
/** Installations that are checked for one person. Each one is several requests. */
const MAX_CHECKED = 20;
const CHECKED_AT_ONCE = 4;
/** Repositories of an installation that GitHub is asked about for one list, one request each. */
const MAX_LISTED = 200;
const LISTED_AT_ONCE = 8;
const MAX_FILES = 50;
const MAX_FILE_BYTES = 1024 * 1024;
/** GitHub refuses a longer text than 65,536 characters. */
const MAX_BODY = 60_000;
const BRANCH_PREFIX = "obstack/";

const BUSY = "GitHub is not answering right now. Try again in a minute.";
const NO_REPOSITORY =
  "GitHub no longer lets obstack see this repository. An owner can check on GitHub which repositories the obstack app may use.";

// ----------------------------------------------------------------- settings

interface Settings {
  appId: string;
  slug: string;
  clientId: string;
  clientSecret: string;
  privateKey: string;
}

/** Read every time: a server that was given its settings a minute ago should not need another restart. */
function readSettings(): Settings | null {
  const read = (name: string) => process.env[`OBSTACK_GITHUB_APP_${name}`]?.trim() ?? "";
  const settings = {
    appId: read("ID"),
    slug: read("SLUG"),
    clientId: read("CLIENT_ID"),
    clientSecret: read("CLIENT_SECRET"),
    // Many hosts keep a setting on one line, so the line ends of the key arrive as the two characters \n.
    privateKey: read("PRIVATE_KEY").replace(/\\r/g, "").replace(/\\n/g, "\n"),
  };
  return Object.values(settings).every(Boolean) ? settings : null;
}

function settingsOrRefuse(): Settings {
  const settings = readSettings();
  if (!settings) throw new FixRefusal("This server has no GitHub App set up.");
  return settings;
}

/** Proves to GitHub that this is the app. Good for five minutes, and dated a minute back because clocks differ. */
function appToken(settings: Settings): string {
  let key: KeyObject;
  try {
    key = createPrivateKey(settings.privateKey);
  } catch {
    // The reason is left out: it would be about the key.
    throw new FixRefusal("The private key of this server's GitHub App cannot be read. Check OBSTACK_GITHUB_APP_PRIVATE_KEY.");
  }
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat: now - 60, exp: now + 300, iss: settings.clientId })}`;
  return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(key, "base64url")}`;
}

// ------------------------------------------------------- what GitHub answers

const Sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const RepositoryAnswer = z.object({
  id: z.number(),
  full_name: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  private: z.boolean(),
  default_branch: z.string(),
  archived: z.boolean().optional(),
  disabled: z.boolean().optional(),
  pushed_at: z.string().nullable().optional(),
  owner: z.object({ id: z.number() }),
  permissions: z.object({ push: z.boolean().optional() }).optional(),
});
const RepositoryPage = z.object({ total_count: z.number(), repositories: z.array(RepositoryAnswer) });
/** An enterprise has a slug where a person and an organization have a login. */
const InstallationAnswer = z.object({
  id: z.number(),
  app_id: z.number(),
  account: z.object({ login: z.string().optional(), slug: z.string().optional() }).nullable(),
});
const InstallationPage = z.object({ installations: z.array(InstallationAnswer) });
const KeyAnswer = z.object({ token: z.string().min(1) });
const UserKeyAnswer = z.object({ access_token: z.string().min(1) });
const PersonAnswer = z.object({ id: z.number(), login: z.string().min(1) });
/** `permission` is the highest of all the ways this person has in. A role with its own name counts as the one it is built on. */
const PermissionAnswer = z.object({ permission: z.string(), user: z.object({ id: z.number() }).nullable() });
const RefAnswer = z.object({ ref: z.string(), object: z.object({ type: z.string(), sha: Sha }) });
const CommitAnswer = z.object({ sha: Sha, tree: z.object({ sha: Sha }), parents: z.array(z.object({ sha: Sha })) });
const TreeAnswer = z.object({
  sha: Sha,
  truncated: z.boolean().optional(),
  tree: z.array(z.object({ path: z.string(), mode: z.string(), type: z.string(), sha: z.string(), size: z.number().optional() })),
});
const BlobAnswer = z.object({ sha: Sha, encoding: z.string(), content: z.string() });
const MadeAnswer = z.object({ sha: Sha });
const PullRequestAnswer = z.object({
  number: z.number().int().positive(),
  html_url: z.string(),
  state: z.string(),
  draft: z.boolean().optional(),
  merged_at: z.string().nullable().optional(),
  head: z.object({ ref: z.string(), sha: Sha, repo: z.object({ id: z.number() }).nullable() }),
  base: z.object({ ref: z.string() }),
});

type RepositoryEntry = z.infer<typeof RepositoryAnswer>;
type InstallationEntry = z.infer<typeof InstallationAnswer>;
type TreeEntry = z.infer<typeof TreeAnswer>["tree"][number];
type PullRequest = z.infer<typeof PullRequestAnswer>;

/** Nobody can say whether GitHub did what it was asked. */
class NoAnswer extends FixRefusal {}
/** The app is there, and may not use this repository. */
class NotTheirs extends FixRefusal {}

interface Answer {
  status: number;
  json: unknown;
  /** GitHub's own words, to tell cases apart. Never shown and never logged: they can quote what was sent. */
  message: string;
  headers: Headers;
}

function shaped<T>(schema: z.ZodType<T>, answer: Answer, what: string): T {
  const read = schema.safeParse(answer.json);
  if (read.success) return read.data;
  // Only the names of the fields: the values can be keys.
  console.error(`[fixes] GitHub, ${what}: unexpected answer at ${read.error.issues.map((issue) => issue.path.join(".")).join(", ")}`);
  throw new FixRefusal("GitHub answered in a way obstack does not understand. Try again later.");
}

/** GitHub writes what is wrong in `message` and, for a request it cannot use, again in `errors`. */
function messageOf(json: unknown): string {
  const { message, errors } = (json ?? {}) as { message?: unknown; errors?: unknown };
  const details = Array.isArray(errors) ? errors.map((error) => (typeof error === "string" ? error : (error as { message?: unknown })?.message)) : [];
  return [message, ...details].filter((text) => typeof text === "string").join(" ").toLowerCase();
}

function limited({ status, headers, message }: Answer): boolean {
  if (status === 429) return true;
  return status === 403 && (headers.get("x-ratelimit-remaining") === "0" || headers.has("retry-after") || message.includes("rate limit"));
}

function waitSentence(headers: Headers): string {
  const after = Number(headers.get("retry-after"));
  const reset = Number(headers.get("x-ratelimit-reset"));
  const seconds = after > 0 ? after : reset > 0 ? reset - Date.now() / 1000 : 60;
  const minutes = Math.min(60, Math.max(1, Math.ceil(seconds / 60)));
  return `GitHub limits how much obstack may ask in one hour, and that is used up. Try again in ${minutes === 1 ? "a minute" : `${minutes} minutes`}.`;
}

/** The sentence for an answer that is not the one a call was made for. */
function refusal(answer: Answer): FixRefusal {
  const { status, message } = answer;
  if (limited(answer)) return new FixRefusal(waitSentence(answer.headers));
  if (status >= 500) return new FixRefusal(BUSY);
  if (message.includes("suspended")) {
    return new FixRefusal("The obstack app is suspended on this GitHub account. An owner can turn it on again in the account's settings on GitHub.");
  }
  if (message.includes("archived")) return new FixRefusal("This repository is archived on GitHub, so nothing can be added to it.");
  if (status === 401) return new FixRefusal("GitHub no longer accepts the key obstack used. Try again.");
  if (status === 403) {
    return new FixRefusal("GitHub does not allow obstack to do this. An owner may have to accept the app's permissions, or a rule in the repository forbids it.");
  }
  if (status === 404) return new FixRefusal(NO_REPOSITORY);
  if (status === 409) return new FixRefusal("GitHub says this repository is empty or not ready yet.");
  return new FixRefusal("GitHub did not accept this request.");
}

// -------------------------------------------------------------------- checks

/** These go into a path, so nothing but a number may. */
function numberId(id: string): number {
  if (!/^[1-9]\d{0,14}$/.test(id)) throw new FixRefusal("GitHub does not know this installation or repository.");
  return Number(id);
}

function checkSha(sha: string): string {
  if (!Sha.safeParse(sha).success) throw new FixRefusal("This is not a commit.");
  return sha;
}

const branchPath = (branch: string) => branch.split("/").map(encodeURIComponent).join("/");

function checkBranch(branch: string, baseBranch: string): void {
  // The names obstack makes are plain, so this can be stricter than git is.
  const plain = /^[a-z0-9][a-z0-9_-]*(?:[./][a-z0-9][a-z0-9_-]*)*$/i.test(branch) && branch.length <= 200 && !branch.endsWith(".lock");
  if (!branch.startsWith(BRANCH_PREFIX) || !plain) throw new FixRefusal(`obstack only makes branches whose name starts with ${BRANCH_PREFIX}.`);
  if (branch.toLowerCase() === baseBranch.toLowerCase()) throw new FixRefusal("obstack never writes to the branch it started from.");
}

/** `patch.ts` checked these already. This is the last stop before something is written, so it does not rely on it. */
function checkPath(path: string): string[] {
  const parts = path.split("/");
  const plain = path.toLowerCase();
  if (path.length > 500 || /[\0-\x1f\\]/.test(path) || parts.some((part) => part === "" || part === "." || part === ".." || part.toLowerCase() === ".git")) {
    throw new PatchRefusal("The change names a file outside the repository.");
  }
  if (plain.startsWith(".github/workflows/") || plain.startsWith(".github/actions/")) {
    throw new PatchRefusal("obstack does not change the files that decide what your CI runs.");
  }
  return parts;
}

/** Does this for each of them, so many at once, and keeps their order. */
async function inParts<T, R>(items: T[], atOnce: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const done: R[] = [];
  for (let at = 0; at < items.length; at += atOnce) done.push(...(await Promise.all(items.slice(at, at + atOnce).map(work))));
  return done;
}

// -------------------------------------------------------------------- client

export function createGitHub(hosts: Hosts = GITHUB): CodeHost {
  /**
   * One request. `what` is for the log, and is ours: never a name, a path or a key. An answer
   * with the status `expected` is no failure to whoever asks, so it is not logged as one.
   */
  async function send(what: string, method: string, url: string, auth: string | null, body?: object, expected?: number): Promise<Answer> {
    let response: Response;
    let text: string;
    try {
      response = await fetch(url, {
        method,
        headers: {
          "User-Agent": "obstack",
          // The sign-in address is a page, not part of the API: it answers a form unless asked for JSON.
          ...(url.startsWith(`${hosts.api}/`)
            ? { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": API_VERSION }
            : { Accept: "application/json" }),
          ...(auth ? { Authorization: auth } : {}),
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(hosts.timeoutMs),
        // A key goes to the address it was made for and nowhere else.
        redirect: "manual",
        cache: "no-store",
      });
      text = await response.text();
    } catch (error) {
      console.error(`[fixes] GitHub, ${what}: no answer (${error instanceof Error ? error.name : typeof error})`);
      throw new NoAnswer(BUSY);
    }
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      // A page instead of an answer. The status says enough.
    }
    if (!response.ok && response.status !== expected) {
      console.error(`[fixes] GitHub, ${what}: status ${response.status} request ${response.headers.get("x-github-request-id") ?? "none"}`);
    }
    return { status: response.status, json, message: messageOf(json), headers: response.headers };
  }

  const ok = (answer: Answer) => answer.status >= 200 && answer.status < 300;

  async function get<T>(what: string, path: string, key: string, schema: z.ZodType<T>): Promise<T> {
    const answer = await send(what, "GET", hosts.api + path, `Bearer ${key}`);
    if (!ok(answer)) throw refusal(answer);
    return shaped(schema, answer, what);
  }

  async function post<T>(what: string, path: string, key: string, body: object, schema: z.ZodType<T>): Promise<T> {
    const answer = await send(what, "POST", hosts.api + path, `Bearer ${key}`, body);
    if (!ok(answer)) throw refusal(answer);
    return shaped(schema, answer, what);
  }

  // ------------------------------------------------------------------- keys

  type Permissions = Partial<Record<"metadata" | "contents" | "pull_requests", "read" | "write">>;

  /** `repositoryId` null opens nothing but the list of repositories, which is what the metadata permission is. */
  async function makeKey(installationId: string, repositoryId: string | null, permissions: Permissions): Promise<z.infer<typeof KeyAnswer>> {
    const settings = settingsOrRefuse();
    const answer = await send(
      "making a key",
      "POST",
      `${hosts.api}/app/installations/${numberId(installationId)}/access_tokens`,
      `Bearer ${appToken(settings)}`,
      { permissions: { metadata: "read", ...permissions }, ...(repositoryId === null ? {} : { repository_ids: [numberId(repositoryId)] }) },
    );
    if (ok(answer)) return shaped(KeyAnswer, answer, "making a key");
    if (answer.status === 401) {
      throw new FixRefusal("GitHub did not accept this server's GitHub App. Check its client ID, its private key and the server's clock.");
    }
    if (answer.status === 404) {
      throw new FixRefusal("The obstack app is no longer installed on this GitHub account. An owner can connect GitHub again.");
    }
    if (answer.status === 422) {
      throw new NotTheirs(
        "GitHub did not give obstack a key for this repository. An owner can check on GitHub that the obstack app may use it and that its permissions are accepted.",
      );
    }
    throw refusal(answer);
  }

  async function cancel(key: string): Promise<Answer> {
    return send("cancelling a key", "DELETE", `${hosts.api}/installation/token`, `Bearer ${key}`);
  }

  /** Runs `work` with a key of its own and cancels it whatever happens. If that fails, the key still dies within the hour. */
  async function withKey<T>(installationId: string, repositoryId: string | null, permissions: Permissions, work: (key: string) => Promise<T>): Promise<T> {
    const { token } = await makeKey(installationId, repositoryId, permissions);
    try {
      return await work(token);
    } finally {
      await cancel(token).catch(() => undefined);
    }
  }

  // ----------------------------------------------------------- repositories

  async function listRepositories(what: string, path: string, key: string) {
    const found: RepositoryEntry[] = [];
    let total = 0;
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const answer = await get(what, `${path}?per_page=${PER_PAGE}&page=${page}`, key, RepositoryPage);
      total = answer.total_count;
      found.push(...answer.repositories);
      if (answer.repositories.length < PER_PAGE) break;
    }
    return { total, found };
  }

  const installed = (key: string) => listRepositories("listing repositories", "/installation/repositories", key);

  /** Archived ones are left out where a fix is to be made: nothing can be written to them. */
  const isOpen = (repository: RepositoryEntry) => !repository.archived && !repository.disabled;
  const shown = (repository: RepositoryEntry) => ({
    id: String(repository.id),
    name: repository.full_name,
    isPublic: !repository.private,
    defaultBranch: repository.default_branch,
  });

  /**
   * Asks GitHub what the person who connected can do now. The app keeps its own access when they
   * lose theirs, and an owner can give it more repositories than they ever had, so without this
   * a workspace would keep what GitHub took from the one it got it from.
   *
   * GitHub wants a name here, and names change hands. So the name is asked for by the number, and
   * the answer has to be about that same number.
   */
  async function writerCheck(key: string, hostUserId: string): Promise<(repository: RepositoryEntry) => Promise<boolean>> {
    const person = numberId(hostUserId);
    const known = await send("reading a person", "GET", `${hosts.api}/user/${person}`, `Bearer ${key}`);
    // Their account is gone.
    if (known.status === 404) return async () => false;
    if (!ok(known)) throw refusal(known);
    const { login } = shaped(PersonAnswer, known, "reading a person");
    return async (repository) => {
      // Their own account's. GitHub lets nobody take that away.
      if (repository.owner.id === person) return true;
      const answer = await send(
        "reading what a person may do",
        "GET",
        `${hosts.api}/repos/${repository.full_name}/collaborators/${encodeURIComponent(login)}/permission`,
        `Bearer ${key}`,
      );
      // GitHub knows nothing of them there, or does not say. Only an answer that will be another one in a minute is worth a sentence.
      if (limited(answer) || answer.status >= 500) throw refusal(answer);
      if (!ok(answer)) return false;
      const { permission, user } = shaped(PermissionAnswer, answer, "reading what a person may do");
      return user?.id === person && (permission === "write" || permission === "admin");
    };
  }

  /**
   * The path of a repository in the API, from its id. The id stays the same when somebody renames
   * the repository or gives its old name to another one, so the name is asked for each time. The
   * key opens one repository, so the list has one entry.
   */
  async function locate(key: string, repositoryId: string): Promise<{ path: string; owner: string }> {
    const repository = (await installed(key)).found.find((entry) => String(entry.id) === repositoryId);
    if (!repository) throw new FixRefusal(NO_REPOSITORY);
    return { path: `/repos/${repository.full_name}`, owner: repository.full_name.split("/")[0] };
  }

  // ------------------------------------------------------------------ files

  /** Looks up paths at one commit, folder by folder: one list of a whole repository is cut off when it is large. */
  async function openTree(key: string, repository: string, sha: string) {
    const commit = await get("reading a commit", `${repository}/git/commits/${checkSha(sha)}`, key, CommitAnswer);
    const folders = new Map<string, z.infer<typeof TreeAnswer>>();
    async function folder(treeSha: string) {
      let answer = folders.get(treeSha);
      if (!answer) {
        answer = await get("reading a folder", `${repository}/git/trees/${treeSha}`, key, TreeAnswer);
        folders.set(treeSha, answer);
      }
      return answer;
    }
    return {
      sha: commit.tree.sha,
      /** A plain file, or null when there is none. Anything else in that place is refused. */
      async file(path: string): Promise<TreeEntry | null> {
        const parts = checkPath(path);
        let treeSha = commit.tree.sha;
        for (const [depth, name] of parts.entries()) {
          const { tree, truncated } = await folder(treeSha);
          const entry = tree.find((candidate) => candidate.path === name);
          if (!entry) {
            if (truncated) throw new PatchRefusal("A folder in this repository is too large for obstack to read.");
            return null;
          }
          const last = depth === parts.length - 1;
          if (entry.mode === "120000") throw new PatchRefusal("The change touches a symbolic link, and obstack does not open those.");
          if (entry.mode === "160000") throw new PatchRefusal("The change touches another repository inside this one, and obstack does not open those.");
          if (last !== (entry.type === "blob")) throw new PatchRefusal("The change puts a file where the repository has a folder, or the other way round.");
          if (last) return entry;
          treeSha = checkSha(entry.sha);
        }
        return null;
      },
    };
  }

  async function readText(key: string, repository: string, entry: TreeEntry): Promise<string> {
    const tooLarge = new PatchRefusal("The change touches a file that is larger than 1 MB, and obstack does not open those.");
    // The size comes with the folder, so a large file is refused before it is fetched.
    if ((entry.size ?? 0) > MAX_FILE_BYTES) throw tooLarge;
    const blob = await get("reading a file", `${repository}/git/blobs/${checkSha(entry.sha)}`, key, BlobAnswer);
    const bytes = Buffer.from(blob.content, blob.encoding === "base64" ? "base64" : "utf8");
    if (bytes.length > MAX_FILE_BYTES) throw tooLarge;
    try {
      // Strict, and with the mark at the start kept: what is written back has to be what was there.
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new PatchRefusal("The change touches a file that is not text, and obstack only opens changes that people can read.");
    }
  }

  // ----------------------------------------------------------- pull requests

  async function writeTree(key: string, repository: string, draft: PullRequestDraft): Promise<string> {
    if (draft.files.length === 0) throw new PatchRefusal("The change is empty.");
    if (draft.files.length > MAX_FILES) throw new PatchRefusal("The change touches more files than one fix should.");
    if (new Set(draft.files.map((file) => file.path)).size !== draft.files.length) throw new PatchRefusal("The change names the same file twice.");
    const base = await openTree(key, repository, draft.baseSha);

    // Every file is looked at before the first one is written.
    const before = new Map<string, TreeEntry | null>();
    for (const { path, content } of draft.files) {
      const entry = await base.file(path);
      if (content === null && !entry) throw new PatchRefusal("The change deletes a file that is not in the repository.");
      if (content !== null && Buffer.byteLength(content) > MAX_FILE_BYTES) {
        throw new PatchRefusal("The change makes a file larger than 1 MB, and obstack does not open those.");
      }
      before.set(path, entry);
    }

    const tree: { path: string; mode: string; type: "blob"; sha: string | null }[] = [];
    for (const { path, content } of draft.files) {
      // Its own mode, so that a script stays one that can be run.
      const mode = before.get(path)?.mode ?? "100644";
      const blob = content === null ? null : await post(
        "writing a file",
        `${repository}/git/blobs`,
        key,
        { content: Buffer.from(content).toString("base64"), encoding: "base64" },
        MadeAnswer,
      );
      tree.push({ path, mode, type: "blob", sha: blob?.sha ?? null });
    }
    const made = await post("writing a folder", `${repository}/git/trees`, key, { base_tree: base.sha, tree }, MadeAnswer);
    if (made.sha === base.sha) throw new PatchRefusal("The change leaves every file as it is.");
    return made.sha;
  }

  /** True for a commit that is this same change on this same starting point: what an attempt that broke off has left. */
  async function isOurs(key: string, repository: string, sha: string, treeSha: string, baseSha: string): Promise<boolean> {
    const commit = await get("reading a commit", `${repository}/git/commits/${sha}`, key, CommitAnswer);
    return commit.tree.sha === treeSha && commit.parents.length === 1 && commit.parents[0].sha === baseSha;
  }

  /** Where a branch is, or null when there is none. `mayBeFree` is for who hopes for that. */
  async function branchHead(key: string, repository: string, branch: string, mayBeFree = false): Promise<string | null> {
    const url = `${hosts.api}${repository}/git/ref/heads/${branchPath(branch)}`;
    const answer = await send("reading a branch", "GET", url, `Bearer ${key}`, undefined, mayBeFree ? 404 : undefined);
    if (answer.status === 404) return null;
    if (!ok(answer)) throw refusal(answer);
    const { ref, object } = shaped(RefAnswer, answer, "reading a branch");
    return ref === `refs/heads/${branch}` && object.type === "commit" ? object.sha : null;
  }

  async function makeBranch(key: string, repository: string, draft: PullRequestDraft, treeSha: string): Promise<void> {
    const taken = new FixRefusal(`The branch ${draft.branch} exists already with something else on it. obstack does not write over it.`);
    const ours = async (sha: string) => isOurs(key, repository, sha, treeSha, draft.baseSha);

    const existing = await branchHead(key, repository, draft.branch, true);
    if (existing !== null) {
      if (await ours(existing)) return;
      throw taken;
    }
    // No author is named, so that GitHub signs the commit as the app's own.
    const commit = await post(
      "writing a commit",
      `${repository}/git/commits`,
      key,
      { message: draft.title, tree: treeSha, parents: [draft.baseSha] },
      MadeAnswer,
    );
    const answer = await send("making a branch", "POST", `${hosts.api}${repository}/git/refs`, `Bearer ${key}`, {
      ref: `refs/heads/${draft.branch}`,
      sha: commit.sha,
    });
    if (ok(answer)) return;
    if (answer.status !== 422) throw refusal(answer);
    // Two attempts at once: the other one was first, and its branch is as good as this one's.
    const now = await branchHead(key, repository, draft.branch);
    if (now === null) throw new FixRefusal(`GitHub did not accept the branch ${draft.branch}. A rule in the repository may forbid it.`);
    if (!(await ours(now))) throw taken;
  }

  /** The pull request from this branch, in whatever state it is. */
  async function findPullRequest(key: string, repository: { path: string; owner: string }, draft: PullRequestDraft, treeSha: string): Promise<PullRequest | null> {
    const query = new URLSearchParams({ state: "all", head: `${repository.owner}:${draft.branch}`, per_page: "20" });
    const list = await get("looking for a pull request", `${repository.path}/pulls?${query}`, key, z.array(PullRequestAnswer));
    const found = list.find((entry) => entry.head.ref === draft.branch && String(entry.head.repo?.id ?? draft.repositoryId) === draft.repositoryId);
    if (!found) return null;
    if (found.base.ref === draft.baseBranch && (await isOurs(key, repository.path, found.head.sha, treeSha, draft.baseSha))) return found;
    throw new FixRefusal(`Pull request #${found.number} comes from the branch ${draft.branch} already, with something else in it. obstack does not open a second one.`);
  }

  async function makePullRequest(key: string, repository: { path: string; owner: string }, draft: PullRequestDraft, treeSha: string): Promise<PullRequest> {
    // Not a refusal: there may be a pull request now, and only what is refused may be treated as if there is none.
    const unclear = new Error("GitHub did not say whether it opened the pull request");
    let answer: Answer;
    try {
      answer = await send("opening a pull request", "POST", `${hosts.api}${repository.path}/pulls`, `Bearer ${key}`, {
        title: draft.title,
        body: draft.body.slice(0, MAX_BODY),
        head: draft.branch,
        base: draft.baseBranch,
        draft: true,
      });
    } catch (error) {
      throw error instanceof NoAnswer ? unclear : error;
    }
    if (answer.status >= 500) throw unclear;
    if (ok(answer)) {
      const read = PullRequestAnswer.safeParse(answer.json);
      if (!read.success) throw unclear;
      const made = read.data;
      if (made.draft !== true) {
        throw new FixRefusal(`GitHub opened pull request #${made.number} as a normal one instead of a draft. Nothing is merged. Please look at it on GitHub.`);
      }
      return made;
    }
    if (answer.status !== 422) throw refusal(answer);
    if (answer.message.includes("draft")) {
      throw new FixRefusal(
        `GitHub has no draft pull requests for this repository on its plan, and obstack opens no other kind. The change is on the branch ${draft.branch}, and you can open a pull request from it yourself.`,
      );
    }
    const found = await findPullRequest(key, repository, draft, treeSha);
    if (found) return found;
    throw new FixRefusal(`GitHub did not accept a pull request from ${draft.branch} into ${draft.baseBranch}. Check that ${draft.baseBranch} still exists.`);
  }

  // -------------------------------------------------------------- the person

  /**
   * Why a person who came back from GitHub may not connect this installation, or null. It is not
   * enough that they can see it: anyone who can read one of its repositories can. The app reads and
   * writes in all of them, so a person who could not do that themselves would get, through obstack,
   * what GitHub does not give them. What they can do later is asked again each time it matters.
   */
  async function checkReach(installationId: string, userKey: string, account: string): Promise<string | null> {
    const all = await withKey(installationId, null, {}, installed);
    const theirs = await listRepositories("listing a person's repositories", `/user/installations/${installationId}/repositories`, userKey);
    if (all.total > all.found.length || theirs.total > theirs.found.length) {
      return `The obstack app can use more repositories of ${account} than obstack can check, which is ${(MAX_PAGES * PER_PAGE).toLocaleString("en-US")}. Let it use only the ones you want fixes in, and connect again.`;
    }
    if (theirs.total >= all.total && theirs.found.every((repository) => repository.permissions?.push === true)) return null;
    return `The obstack app can use repositories of ${account} that your GitHub account cannot write to. Ask an owner of ${account} to connect it, or to let the app use fewer repositories.`;
  }

  /** One that cannot be checked is not connected either, and does not hide the others. */
  async function checked(entry: InstallationEntry, userKey: string, hostUserId: string): Promise<Installation> {
    const installationId = String(entry.id);
    const account = entry.account?.login;
    if (!account) {
      return { installationId, account: entry.account?.slug ?? "GitHub", hostUserId, problem: "obstack can be connected to a person's or an organization's GitHub account, and this is neither." };
    }
    try {
      return { installationId, account, hostUserId, problem: await checkReach(installationId, userKey, account) };
    } catch (error) {
      if (!(error instanceof FixRefusal)) throw error;
      return { installationId, account, hostUserId, problem: error.message };
    }
  }

  /** Runs `work` with a key of the person who came back with `code`, and cancels it whatever happens. */
  async function withPerson<T>(settings: Settings, code: string, work: (key: string) => Promise<T>): Promise<T> {
    const exchanged = await send("exchanging a code", "POST", `${hosts.web}/login/oauth/access_token`, null, {
      client_id: settings.clientId,
      client_secret: settings.clientSecret,
      code,
    });
    if (limited(exchanged) || exchanged.status >= 500) throw refusal(exchanged);
    // A code that is used, old or made up is answered with status 200 and an `error` in place of the key.
    const user = UserKeyAnswer.safeParse(exchanged.json);
    if (!ok(exchanged) || !user.success) throw new FixRefusal("GitHub did not confirm who you are. Start again from the Horus page.");
    const key = user.data.access_token;
    try {
      return await work(key);
    } finally {
      const basic = Buffer.from(`${settings.clientId}:${settings.clientSecret}`).toString("base64");
      await send("cancelling a person's key", "DELETE", `${hosts.api}/applications/${encodeURIComponent(settings.clientId)}/token`, `Basic ${basic}`, {
        access_token: key,
      }).catch(() => undefined);
    }
  }

  return {
    mode: "github",

    available: () => readSettings() !== null,

    authorizeUrl(state) {
      const { clientId } = settingsOrRefuse();
      const query = new URLSearchParams({ client_id: clientId, state });
      // The app's own address, from the setting sign-in uses. Without it GitHub takes the callback address in the app's settings.
      const app = process.env.BETTER_AUTH_URL;
      if (app && URL.canParse(app)) query.set("redirect_uri", `${new URL(app).origin}/api/fixes/connected`);
      return `${hosts.web}/login/oauth/authorize?${query}`;
    },

    installUrl() {
      return `${hosts.web}/apps/${encodeURIComponent(settingsOrRefuse().slug)}/installations/new`;
    },

    async installations(code, only) {
      const settings = settingsOrRefuse();
      const most = only === undefined ? MAX_CHECKED : 1;
      return withPerson(settings, code, async (key) => {
        const theirs: InstallationEntry[] = [];
        for (let page = 1; page <= MAX_PAGES; page += 1) {
          const { installations } = await get("listing installations", `/user/installations?per_page=${PER_PAGE}&page=${page}`, key, InstallationPage);
          theirs.push(...installations.filter((entry) => String(entry.app_id) === settings.appId && (only === undefined || String(entry.id) === only)));
          if (installations.length < PER_PAGE || theirs.length >= most) break;
        }
        theirs.splice(most);
        if (theirs.length === 0) return [];
        const person = String((await get("reading who somebody is", "/user", key, PersonAnswer)).id);
        return inParts(theirs, CHECKED_AT_ONCE, (entry) => checked(entry, key, person));
      });
    },

    async repositories(installationId, hostUserId) {
      return withKey(installationId, null, {}, async (key) => {
        const changed = ({ pushed_at }: RepositoryEntry) => Date.parse(pushed_at ?? "") || 0;
        // The ones that changed last, because a repository that has a problem to fix is one that is in use.
        const all = (await installed(key)).found.filter(isOpen).sort((a, b) => changed(b) - changed(a)).slice(0, MAX_LISTED);
        const canWrite = await writerCheck(key, hostUserId);
        const answers = await inParts(all, LISTED_AT_ONCE, canWrite);
        return all.filter((_, at) => answers[at]).map(shown);
      });
    },

    async repository(installationId, repositoryId, hostUserId) {
      try {
        return await withKey(installationId, repositoryId, {}, async (key) => {
          const found = (await installed(key)).found.find((entry) => String(entry.id) === repositoryId && isOpen(entry));
          return found && (await (await writerCheck(key, hostUserId))(found)) ? shown(found) : null;
        });
      } catch (error) {
        if (error instanceof NotTheirs) return null;
        throw error;
      }
    },

    async head(installationId, repositoryId, branch) {
      return withKey(installationId, repositoryId, { contents: "read" }, async (key) => {
        const { path } = await locate(key, repositoryId);
        const sha = await branchHead(key, path, branch);
        if (sha === null) throw new FixRefusal(`The repository has no branch ${branch}.`);
        return sha;
      });
    },

    async readKey(installationId, repositoryId) {
      return (await makeKey(installationId, repositoryId, { contents: "read" })).token;
    },

    async cancelKey(key) {
      const answer = await cancel(key);
      // A key that is over is not known any more, and that is what was asked for.
      if (!ok(answer) && answer.status !== 401 && answer.status !== 404) throw refusal(answer);
    },

    async readFiles(installationId, repositoryId, sha, paths) {
      if (paths.length > MAX_FILES) throw new PatchRefusal("The change touches more files than one fix should.");
      return withKey(installationId, repositoryId, { contents: "read" }, async (key) => {
        const { path: repository } = await locate(key, repositoryId);
        const tree = await openTree(key, repository, sha);
        const files = new Map<string, string | null>();
        for (const path of paths) {
          const entry = await tree.file(path);
          files.set(path, entry && (await readText(key, repository, entry)));
        }
        return files;
      });
    },

    async openPullRequest(installationId, draft) {
      checkBranch(draft.branch, draft.baseBranch);
      checkSha(draft.baseSha);
      return withKey(installationId, draft.repositoryId, { contents: "write", pull_requests: "write" }, async (key) => {
        const repository = await locate(key, draft.repositoryId);
        // The same files give the same tree, however often they are sent, so an attempt that broke off can be told by it.
        const treeSha = await writeTree(key, repository.path, draft);
        let made = await findPullRequest(key, repository, draft, treeSha);
        if (!made) {
          await makeBranch(key, repository.path, draft, treeSha);
          made = await makePullRequest(key, repository, draft, treeSha);
        }
        return { number: made.number, url: made.html_url };
      });
    },

    async pullRequestState(installationId, repositoryId, number) {
      return withKey(installationId, repositoryId, { pull_requests: "read" }, async (key) => {
        const { path } = await locate(key, repositoryId);
        const found = await get("reading a pull request", `${path}/pulls/${numberId(String(number))}`, key, PullRequestAnswer);
        const mergedAt = found.merged_at ? new Date(found.merged_at) : null;
        return { state: mergedAt ? "merged" : found.state === "closed" ? "closed" : "open", mergedAt };
      });
    },
  };
}
