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

/** In bytes of UTF-8. Each can take three characters in an address, and Issues has up to 50 of these. */
const MAX_TITLE = 200;
const MAX_MESSAGE = 1200;

/** At most `max` bytes, never cut inside a character. */
function clip(text: string, max: number): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= max) return text;
  return `${new TextDecoder().decode(bytes.subarray(0, max - 3), { stream: true })}…`;
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
/** One backtick more than the longest run in the text, so that the text can't end its own code. */
const fence = (text: string, least: number) =>
  "`".repeat(Math.max(least, 1 + Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length))));

function inCode(text: string): string {
  const mark = fence(text, 1);
  return mark.length > 1 ? `${mark} ${text} ${mark}` : `${mark}${text}${mark}`;
}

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
    /<(num|str)>/.test(message) ? "obstack puts `<num>` for ids and numbers and `<str>` for quoted text, to count the same error together." : "",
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
