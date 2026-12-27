import "server-only";
import { randomUUID } from "node:crypto";
import type { FixRequestSummary, FixTicket } from "@/lib/fix-types";
import { clip, inCode, MAX_TITLE, oneLine, signsIn } from "@/lib/linear-text";
import { openConnection, withKey, type Access } from "@/server/linear/connect";
import { MOST_ISSUES, SaidNo, type IssueLink, type Linear } from "@/server/linear/types";
import { queryRows, withTransaction } from "@/server/postgres";
import { requestUrl } from "./pull-request";
import { addSteps } from "./store";
import { kept } from "./text";
import * as store from "./ticket-store";

/**
 * The tickets that Horus makes in Linear, one for each request, and where they stand. A ticket
 * only tells: obstack never changes its status, and its status never changes a request.
 *
 * Linear is asked outside of every transaction. What was asked for is in the row before that, so
 * a process that ends in between is one that the next turn goes on from.
 */

// ---------------------------------------------------------------- decisions

const CLOSED: Record<string, string> = { completed: "done", canceled: "cancelled", duplicate: "closed as a duplicate" };

/** How a state of this type ends a ticket, in words, or null when it is no end. */
export const closedAs = (stateType: string): string | null => (Object.hasOwn(CLOSED, stateType) ? CLOSED[stateType] : null);

const WAIT_MINUTES = [5, 30, 3 * 60, 12 * 60];

/** How long to wait after Linear said no once more, with this many before it. Null when that was the last try. */
export const waitAfterNo = (tries: number): number | null => WAIT_MINUTES[tries] ?? null;

export const REFUSED = "Linear refused a ticket five times. Its team may be archived, or obstack may not be allowed to use it any more. Choose another team.";

/** What the pages say about a ticket's status. An old one is not shown as if it were true now, except one that was an end. */
export function statusOf({ missing, stateName, stateType, isFresh }: Pick<store.TicketRow, "missing" | "stateName" | "stateType" | "isFresh">): string | null {
  if (missing) return "not found in Linear";
  return isFresh || closedAs(stateType) ? stateName || null : null;
}

const line = (text: string) => clip(oneLine(kept(text, MAX_TITLE)), MAX_TITLE);
const minute = (at: Date) => `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;

/**
 * What a ticket says. It leaves obstack, and everybody in that team reads it: so it has what the
 * list of requests shows, and nothing of the evidence, the code or who did what.
 */
export function ticketText(about: Pick<store.Wanted, "title" | "service" | "environment" | "occurrences" | "firstSeenAt" | "lastSeenAt">, url: string | null): { title: string; description: string } {
  const { occurrences, firstSeenAt, lastSeenAt } = about;
  const [title, service, environment] = [line(about.title), line(about.service), line(about.environment)];
  const isOnce = occurrences <= 1 && firstSeenAt.getTime() === lastSeenAt.getTime();
  return {
    title,
    description: [
      `This problem ${occurrences > 1 ? `was seen ${occurrences.toLocaleString("en-US")} times in 24 hours` : isOnce ? "was seen once" : "goes on"}. Horus has a request for it in obstack.`,
      signsIn(title),
      [
        ...(service ? [`- Service: ${inCode(service)}`] : []),
        ...(environment ? [`- Environment: ${inCode(environment)}`] : []),
        ...(isOnce ? [`- Seen: ${minute(firstSeenAt)}`] : [`- First seen: ${minute(firstSeenAt)}`, `- Last seen: ${minute(lastSeenAt)}`]),
      ].join("\n"),
      url ? `[Open the request in obstack](${url})` : "",
    ].filter(Boolean).join("\n\n"),
  };
}

/** `url` is null where this server does not know its own address, and then there is nothing to link to. */
type Link = Omit<IssueLink, "issueId" | "url"> & { column: store.LinkColumn; url: string | null };

/** The links that a ticket still needs, the request first. */
export function linksFor(of: Pick<store.Unlinked, "attached" | "pullRequestAttached" | "service" | "environment" | "repository" | "prNumber" | "prUrl">, url: string | null): Link[] {
  const links: Link[] = [];
  if (!of.attached) links.push({ column: "attached", title: "Horus request", subtitle: [of.service, of.environment].map(line).filter(Boolean).join(", "), url });
  if (!of.pullRequestAttached && of.prUrl) links.push({ column: "pull_request_attached", title: `Pull request${of.prNumber === null ? "" : ` #${of.prNumber}`}`, subtitle: line(of.repository ?? ""), url: of.prUrl });
  return links;
}

// ------------------------------------------------------------------- making

/**
 * Makes the ticket of a request that needs one. When nobody can say whether Linear made it, the
 * claim runs out by itself, and whoever is next looks for the issue before asking for it again.
 */
export async function makeTicket(workspaceId: string, requestId: string, linear: Linear): Promise<void> {
  if (!linear.available()) return;
  const access = await openConnection(workspaceId, linear);
  const wanted = access && (await store.claimTicket(workspaceId, requestId, randomUUID(), queryRows));
  if (!wanted) return;
  try {
    const known = wanted.isNew ? undefined : (await withKey(access, (key) => linear.issues(key, [wanted.issueId])))[0];
    const issue = known ?? (await withKey(access, (key) => linear.createIssue(key, { id: wanted.issueId, teamId: wanted.teamId, ...ticketText(wanted, requestUrl(requestId)) })));
    await withTransaction(async (query) => {
      if (!(await store.setMade(wanted, issue, query))) return;
      await addSteps(workspaceId, requestId, [{ by: "obstack", kind: "note", text: `Made ticket ${issue.identifier} in Linear.` }], query);
    });
  } catch (error) {
    if (!(error instanceof SaidNo)) throw error;
    const wait = waitAfterNo(wanted.tries);
    await withTransaction(async (query) => {
      if (!(await store.setRefused(wanted, wait, REFUSED, query)) || wait !== null) return;
      await addSteps(workspaceId, requestId, [{ by: "obstack", kind: "note", text: "Linear refused a ticket for this request five times, so it has none." }], query);
    });
    return;
  }
  await addLinks(access, linear, requestId);
}

/** Puts the links on one ticket that still needs one. False when there is none, or somebody else has it. */
async function addLinks(access: Access, linear: Linear, requestId: string | null): Promise<boolean> {
  const { workspaceId, linearId } = access;
  const ticket = await store.claimLinks(workspaceId, linearId, requestId, queryRows);
  if (!ticket) return false;
  const { issueId, identifier, requestId: id } = ticket;
  let { tries } = ticket;
  let wait: number | null = null;
  for (const { column, url, ...link } of linksFor(ticket, requestUrl(id))) {
    const isPullRequest = column === "pull_request_attached";
    let said = isPullRequest ? `Added the pull request to ${identifier} in Linear.` : null;
    try {
      if (url) await withKey(access, (key) => linear.attach(key, { issueId, url, ...link }));
    } catch (error) {
      if (!(error instanceof SaidNo)) throw error;
      wait = waitAfterNo(tries);
      if (wait !== null) break;
      // The ticket's own text has the way to the request, and only the pull request is missed.
      said = isPullRequest ? `Linear refused the link to the pull request five times, so ${identifier} does not have it.` : null;
    }
    await withTransaction(async (query) => {
      if ((await store.setLinked(workspaceId, ticket, column, query)) && said) await addSteps(workspaceId, id, [{ by: "obstack", kind: "note", text: said }], query);
    });
    tries = 0;
  }
  await store.releaseLinks(workspaceId, ticket, wait, queryRows);
  return true;
}

// ---------------------------------------------------------------- following

/** Far more than a workspace has open at once. The rest is read at the next turn. */
const MOST_FOLLOWED = 10 * MOST_ISSUES;

/** In one turn. Each is one or two questions to Linear, and there is seldom more than one. */
const MOST_LINKED = 50;

async function follow(access: Access, linear: Linear): Promise<void> {
  const { workspaceId, linearId } = access;
  const ids = await store.issuesToFollow(workspaceId, linearId, MOST_FOLLOWED, queryRows);
  for (let at = 0; at < ids.length; at += MOST_ISSUES) {
    const asked = ids.slice(at, at + MOST_ISSUES);
    const there = (await withKey(access, (key) => linear.issues(key, asked))).filter(({ id, trashed }) => asked.includes(id) && !trashed);
    const found = new Set(there.map(({ id }) => id));
    await withTransaction((query) =>
      store.setSeen(workspaceId, linearId, there.map((issue) => ({ ...issue, closedAs: closedAs(issue.state.type) })), asked.filter((id) => !found.has(id)), query),
    );
  }
}

/** One look at a workspace's connection: its keys are renewed when it is time, its tickets are read, and a new pull request is linked. */
export async function lookAfterTickets(workspaceId: string, linear: Linear): Promise<void> {
  const access = await openConnection(workspaceId, linear);
  if (!access) return;
  await follow(access, linear);
  for (let n = 0; n < MOST_LINKED && (await addLinks(access, linear, null)); n += 1);
  await store.stopFollowing(workspaceId, Object.keys(CLOSED), queryRows);
}

// ---------------------------------------------------------------- the pages

/** The same requests, each with its ticket where it has one. */
export async function withTickets<T extends FixRequestSummary>(workspaceId: string, requests: T[], linear: Linear): Promise<T[]> {
  if (!linear.available() || requests.length === 0) return requests;
  const rows = await store.readTickets(workspaceId, requests.map(({ id }) => id), queryRows);
  const tickets = new Map(rows.map((row): [string, FixTicket] => [row.requestId, { identifier: row.identifier, url: row.url, status: statusOf(row) }]));
  return requests.map((request) => {
    const ticket = tickets.get(request.id);
    return ticket ? { ...request, ticket } : request;
  });
}
