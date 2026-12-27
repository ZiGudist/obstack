import "server-only";
import { z } from "zod";
import { isResponseUrl } from "./client";
import { isFromSlack, isTimely } from "./signature";

/**
 * What Slack sends when somebody presses a button or sends a form: checked first, read after that.
 * All it says is who pressed what and where. What they may do is for obstack's own rows to say.
 */

/** Slack sends the whole message or form along. A form with a full menu has some 20 KB, and Slack allows none above 250. */
const MOST_BYTES = 1_000_000;

/** Null when it is longer than that, or when it breaks off. */
async function bodyOf(request: Request): Promise<Buffer | null> {
  const parts: Uint8Array[] = [];
  let length = 0;
  const reader = request.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      length += next.value.byteLength;
      if (length > MOST_BYTES) {
        await reader.cancel();
        return null;
      }
      parts.push(next.value);
    }
  } catch {
    return null;
  }
  return Buffer.concat(parts);
}

/** Who did it, and where. */
export interface From {
  teamId: string;
  appId: string;
  channelId: string;
  slackUserId: string;
  /** False for somebody of another team, in a channel that two teams share. Their account can be linked to nobody here. */
  isOfTeam: boolean;
  /** Where that person can be told something, or null when Slack named no address of its own. */
  responseUrl: string | null;
}

/** A button under a message. */
export interface Pressed {
  kind: "button";
  from: From;
  actionId: string;
  value: string;
  /** What opens a form, for three seconds. */
  trigger: string;
}

/** A form that somebody sent. It has no channel of its own: `carried` is what the form was given. */
export interface Sent {
  kind: "form";
  from: Omit<From, "channelId" | "responseUrl">;
  formId: string;
  carried: string;
  /** The value of the option that was chosen in this block's menu, or null. */
  chosen(block: string, menu: string): string | null;
}

const Id = z.string().min(1).max(100);
const Who = z.object({ team: z.object({ id: Id }), api_app_id: Id, user: z.object({ id: Id, team_id: Id.optional() }) });
const Button = Who.extend({
  type: z.literal("block_actions"),
  channel: z.object({ id: Id }),
  response_url: z.string().optional(),
  trigger_id: z.string().max(500),
  actions: z.array(z.object({ action_id: z.string().max(255), value: z.string().max(2_000).optional() })).min(1),
});
const Chosen = z.object({ selected_option: z.object({ value: z.string().max(200) }) });
const Form = Who.extend({
  type: z.literal("view_submission"),
  view: z.object({ callback_id: z.string().max(255), private_metadata: z.string().max(3_000), state: z.object({ values: z.record(z.string(), z.record(z.string(), z.unknown())) }) }),
});

const isOf = (team: { id: string }, user: { team_id?: string }) => user.team_id === undefined || user.team_id === team.id;

function read(body: Buffer): Pressed | Sent | null {
  let json: unknown;
  try {
    json = JSON.parse(new URLSearchParams(body.toString("utf8")).get("payload") ?? "");
  } catch {
    return null;
  }
  const button = Button.safeParse(json);
  if (button.success) {
    const { team, api_app_id, user, channel, response_url, trigger_id, actions } = button.data;
    return {
      kind: "button",
      from: { teamId: team.id, appId: api_app_id, channelId: channel.id, slackUserId: user.id, isOfTeam: isOf(team, user), responseUrl: isResponseUrl(response_url) ? response_url : null },
      actionId: actions[0].action_id,
      value: actions[0].value ?? "",
      trigger: trigger_id,
    };
  }
  const form = Form.safeParse(json);
  if (!form.success) return null;
  const { team, api_app_id, user, view } = form.data;
  return {
    kind: "form",
    from: { teamId: team.id, appId: api_app_id, slackUserId: user.id, isOfTeam: isOf(team, user) },
    formId: view.callback_id,
    carried: view.private_metadata,
    chosen: (block, menu) => Chosen.safeParse(Object.hasOwn(view.state.values, block) ? view.state.values[block][menu] : null).data?.selected_option.value ?? null,
  };
}

/**
 * The press in a request, or the status to answer with when there is none that counts. Nothing in
 * the body is looked at before its signature is good. `null` with a 200 is something of Slack's
 * that nobody here asked for, and Slack wants a 200 for it all the same.
 */
export async function takePress(request: Request, nowMs: number = Date.now()): Promise<{ status: 200 | 401 | 413; press: Pressed | Sent | null }> {
  const signed = { timestamp: request.headers.get("x-slack-request-timestamp"), signature: request.headers.get("x-slack-signature") };
  if (!isTimely(signed, nowMs)) return { status: 401, press: null };
  const body = await bodyOf(request);
  if (!body) return { status: 413, press: null };
  if (!isFromSlack(signed, body, nowMs)) return { status: 401, press: null };
  return { status: 200, press: read(body) };
}
