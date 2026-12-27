import type { InboxItem } from "./agent-types";
import type { FixRequestSummary } from "./fix-types";
import type { IncidentRow } from "./incident-types";
import type { InfraReporting } from "./infra-types";
import type { Issue } from "./issues-types";
import type { Layer } from "./types";

/**
 * What the agent-led home says before anybody asks. It is worked out from rows
 * by the rules below and never by a model, so it costs no run, it is there with
 * no model connected, and it cannot say something the data does not.
 */

export type HomeLayer = Exclude<Layer, "other">;
export const HOME_LAYERS: readonly HomeLayer[] = ["api", "agent", "tool", "llm", "infra"];

export interface LayerHealth {
  layer: HomeLayer;
  /** Failed steps recorded in the last hour. */
  errors: number;
  /** The newest kind of failure there: where its label leads. */
  href: string | null;
}

export interface HomeLead {
  state: "alert" | "incident" | "errors" | "request" | "quiet" | "empty";
  headline: string;
  detail: string;
  /** The agent's own investigation of it, opened in place. */
  threadId: string | null;
  /** What pressing the main button asks the agent. */
  question: string | null;
  link: { href: string; label: string } | null;
}

export interface HomeHealth {
  layers: LayerHealth[];
  lead: HomeLead;
  /** What there is to say once the alert in `lead` has been set aside. */
  next: HomeLead | null;
}

export interface HomeFacts {
  inbox: Pick<InboxItem, "id" | "title" | "detail" | "severity" | "at" | "isNew" | "thread" | "request">[];
  incidents: Pick<IncidentRow, "id" | "title" | "status" | "severity" | "summary" | "startedAt">[];
  issues: Issue[];
  /** The list was cut short, so a count from it is a floor. */
  issuesCut: boolean;
  /** What Horus has open, where this server has it. */
  horus?: HorusRequest[];
  /** Requests in the last six hours. */
  requests: number;
  /** Who reports beside the apps. Only read when no app sent a request. */
  infra?: InfraReporting | null;
  nowMs: number;
}

/** Of a request from Horus, what is needed to lead to it. */
export type HorusRequest = Pick<FixRequestSummary, "id" | "status" | "urgency" | "title" | "service" | "updatedAt">;

const DAY = 86_400_000;
const lastHour = (issue: Issue) => issue.spark.at(-1) ?? 0;
const sentence = (text: string) => (text === "" || /[.!?]$/.test(text) ? text : `${text}.`);
const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

export function homeHealth(facts: HomeFacts): HomeHealth {
  const lead = homeLead(facts);
  return { layers: layerHealth(facts.issues), lead, next: lead.state === "alert" ? homeLead({ ...facts, inbox: [] }) : null };
}

/** How much of a layer turns red: one error shows, a hundred cover most of it. */
export function sickShare(errors: number): number {
  return errors <= 0 ? 0 : Math.min(1, 0.08 + 0.27 * Math.log10(errors));
}

export function layerHealth(issues: Issue[]): LayerHealth[] {
  return HOME_LAYERS.map((layer) => {
    const here = issues.filter((issue) => issue.layer === layer && lastHour(issue) > 0);
    const newest = here.toSorted((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))[0];
    return { layer, errors: here.reduce((sum, issue) => sum + lastHour(issue), 0), href: newest ? `/app/traces/${newest.exampleTraceId}` : null };
  });
}

/** What waits for a person on the Horus page: an urgent problem first, then a change that is ready. Null when nothing does. */
export function horusLead(all: readonly HorusRequest[]): HomeLead | null {
  const rank = ({ status, urgency }: HorusRequest) => (status === "ready" ? 1 : urgency === "now" ? 2 : 0);
  const waiting = all.filter(({ status }) => status === "waiting" || status === "ready").toSorted((a, b) => rank(b) - rank(a) || b.updatedAt.localeCompare(a.updatedAt));
  if (waiting.length === 0) return null;
  const [{ id, status, title, service }] = waiting;
  const more = waiting.length - 1;
  const about = `“${title}”${service && ` in ${service}`}`;
  return {
    state: "request",
    headline: status === "ready" ? "Horus has a fix ready." : "Horus needs an answer.",
    detail: `${status === "ready" ? `The change for ${about} waits for somebody to read it.` : `It asks about ${about}.`}${more > 0 ? ` ${count(more, "more request waits", "more requests wait")}.` : ""}`,
    threadId: null,
    question: null,
    link: { href: `/app/horus/${id}`, label: status === "ready" ? "Open the fix" : "Open the request" },
  };
}

/** One thing to lead with: an alert not seen yet, an open incident, fresh errors, what Horus waits for, or nothing. */
export function homeLead({ inbox, incidents, issues, issuesCut, horus, requests, infra, nowMs }: HomeFacts): HomeLead {
  const alert = inbox
    .filter((item) => item.isNew && item.severity !== "info" && nowMs - Date.parse(item.at) < DAY)
    .toSorted((a, b) => Number(b.severity === "critical") - Number(a.severity === "critical") || b.at.localeCompare(a.at))[0];
  if (alert) {
    const { thread } = alert;
    const done = thread?.outcome && thread.outcome !== "running";
    return {
      state: "alert",
      headline: sentence(alert.title),
      detail: thread ? (done ? thread.finding || "The agent could not finish looking into it." : "The agent is looking into it now.") : sentence(alert.detail),
      threadId: thread?.id ?? null,
      question: thread ? null : `Look into this alert: ${alert.title}. What is wrong, and what should I do first?`,
      link: alert.request ? { href: alert.request, label: "Open the request" } : { href: "/app/alerts", label: "Alerts" },
    };
  }

  const incident = incidents.filter((row) => row.status === "ongoing").toSorted((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  if (incident) {
    return {
      state: "incident",
      headline: sentence(incident.title),
      detail: sentence(incident.summary) || "This incident is still open.",
      threadId: null,
      question: `Where does the incident "${incident.title}" stand, and what should happen next?`,
      link: { href: `/app/incidents/${incident.id}`, label: "Open the incident" },
    };
  }

  const fresh = issues.filter((issue) => lastHour(issue) > 0).toSorted((a, b) => lastHour(b) - lastHour(a));
  if (fresh.length > 0) {
    const total = fresh.reduce((sum, issue) => sum + lastHour(issue), 0);
    const [top] = fresh;
    return {
      state: "errors",
      headline: `${issuesCut ? "At least " : ""}${count(total, "error")} in the last hour.`,
      detail: `${fresh.length === 1 ? "It is" : "Mostly"} “${top.title}” in ${top.service}.`,
      threadId: null,
      question: `Why is "${top.title}" happening in ${top.service}, and how do I fix it?`,
      link: { href: `/app/traces/${top.exampleTraceId}`, label: "Open the newest one" },
    };
  }

  const waiting = horusLead(horus ?? []);
  if (waiting) return waiting;

  if (requests === 0 && infra?.any) {
    const { servers, quietServers, nodes } = infra;
    const all = [servers > 0 && count(servers, "server"), nodes > 0 && count(nodes, "node")].filter(Boolean).join(" and ");
    return {
      state: "quiet",
      headline:
        quietServers > 0
          ? `${quietServers} of ${count(servers, "server")} ${quietServers === 1 ? "is" : "are"} quiet.`
          : all
            ? `${all} ${servers + nodes === 1 ? "reports" : "report"}.`
            : "No requests in the last 6 hours.",
      detail: "There is no alert you have not seen. Disks, memory and restarts are on Infrastructure.",
      threadId: null,
      question: null,
      link: { href: "/app/infra", label: "Infrastructure" },
    };
  }

  if (requests === 0) {
    return {
      state: "empty",
      headline: "Nothing has arrived.",
      detail: "No request was recorded in the last 6 hours. Once your app sends its traces, this is where you hear about them.",
      threadId: null,
      question: null,
      link: { href: "/app/onboarding", label: "Connect your app" },
    };
  }
  return {
    state: "quiet",
    headline: issuesCut ? "No alert is waiting." : "All quiet.",
    detail: `${count(requests, "request")} in the last 6 hours, ${issuesCut ? "" : "no errors in the last hour, "}and no alert you have not seen.`,
    threadId: null,
    question: null,
    link: null,
  };
}
