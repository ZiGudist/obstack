import { CONVERSATION_ID, SESSION_ID } from "@/lib/sessions-types";

/**
 * Whose conversation a span belongs to, for every page that says so: `session.id`, or
 * `gen_ai.conversation.id` on a span without it (`SESSION_ID_NAMES` says why in that
 * order). Of a trace it is the value on the earliest span that carries one.
 *
 * A page that links to the traces of a session needs to know which of the two carried
 * the id, because the Traces page looks for one name: `SESSION_IS_OTHER` is 1 for the
 * second. Over several traces take its `min()`, as with a user (`user-id.ts`).
 */
export const SESSION = `if(attributes['${SESSION_ID}'] != '', attributes['${SESSION_ID}'], attributes['${CONVERSATION_ID}'])`;
export const SESSION_PG = `coalesce(nullif(attributes ->> '${SESSION_ID}', ''), attributes ->> '${CONVERSATION_ID}')`;

export const SESSION_IS_OTHER = `if(attributes['${SESSION_ID}'] != '', 0, 1)`;
export const SESSION_IS_OTHER_PG = `CASE WHEN attributes ->> '${SESSION_ID}' <> '' THEN 0 ELSE 1 END`;

/** The attribute to look for, from the `min()` above. */
export const sessionIdAttribute = (other: number): string => (other ? CONVERSATION_ID : SESSION_ID);
