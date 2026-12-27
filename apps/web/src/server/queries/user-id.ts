/**
 * Whose span it is, for every page that says so. `user.id` is OpenTelemetry's name for
 * it, and `enduser.id` its older one, which goes first on a span that has both.
 *
 * A page that links to the traces of a user needs to know which of the two carried the
 * id, because the Traces page looks for one name: `USER_ID_IS_OLDER` is 1 for the older.
 * Over several spans take its `min()`: `user.id` as soon as one of them has it.
 */
const OLDER_NAME = "enduser.id";

export const USER_ID = `if(attributes['${OLDER_NAME}'] != '', attributes['${OLDER_NAME}'], attributes['user.id'])`;
export const USER_ID_PG = `coalesce(nullif(attributes ->> '${OLDER_NAME}', ''), attributes ->> 'user.id')`;

export const USER_ID_IS_OLDER = `if(attributes['${OLDER_NAME}'] != '', 1, 0)`;
export const USER_ID_IS_OLDER_PG = `CASE WHEN attributes ->> '${OLDER_NAME}' <> '' THEN 1 ELSE 0 END`;

/** The attribute to look for, from the `min()` above. */
export const userIdAttribute = (older: number): string => (older ? OLDER_NAME : "user.id");
