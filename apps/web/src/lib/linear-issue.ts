import { clip, fence, inCode, MAX_TITLE, oneLine, signsIn } from "./linear-text";

/** What the new issue in Linear says about one error on Issues. */
export interface LinearIssue {
  /** As Issues shows it: with ids, numbers and quoted text already taken out. */
  title: string;
  count: number;
  /** What `count` counts over, in words: "24 hours". */
  window: string;
  service: string;
  layer: string;
  firstSeen: string;
  lastSeen: string;
  /** Null where this server doesn't know its own address: a relative link leads nowhere from Linear. */
  link: { words: string; url: string } | null;
  /** The demo's errors are made up, and the issue has to say so. */
  sample?: boolean;
}

/** In bytes, as `MAX_TITLE`. Each can take three characters in an address, and Issues has up to 50 of these. */
const MAX_MESSAGE = 1200;

/**
 * The address that opens a new issue in Linear with everything filled in. Linear documents it at
 * https://linear.app/developers/create-issues-using-linear-new. It needs no key and no connection:
 * the person's own browser opens it, they choose the team, and nothing exists until they save it.
 */
export function linearIssueHref(issue: LinearIssue): string {
  const message = clip(issue.title.trim(), MAX_MESSAGE);
  const mark = fence(message, 3);
  const service = oneLine(issue.service);
  const description = [
    issue.sample ? "This is sample data from the obstack demo." : "",
    `This error happened ${issue.count === 1 ? "once" : `${issue.count} times`} in the last ${issue.window}.`,
    `${mark}\n${message}\n${mark}`,
    signsIn(message),
    [
      ...(service ? [`- Service: ${inCode(clip(service, MAX_TITLE))}`] : []),
      `- Layer: ${issue.layer}`,
      `- First seen: ${issue.firstSeen}`,
      `- Last seen: ${issue.lastSeen}`,
    ].join("\n"),
    issue.link ? `[${issue.link.words}](${issue.link.url})` : "",
  ];
  return `https://linear.app/new?${new URLSearchParams({
    title: clip(oneLine(issue.title), MAX_TITLE),
    description: description.filter(Boolean).join("\n\n"),
  })}`;
}
