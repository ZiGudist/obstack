import "server-only";

/**
 * Whether this server has Horus, which is what people call it. The code, the settings and the
 * tables say "fixes", after what it makes. That stays, because servers and databases have those
 * names. It is off unless `OBSTACK_FIXES` is `on`, in the demo too: then no page, menu, button,
 * action or route shows it, nothing looks for problems, and nothing new leaves the server. What was
 * at work when it was turned off is ended, see `fixesWasSetUp`.
 */
export const fixesOn = (): boolean => process.env.OBSTACK_FIXES === "on";

/**
 * Whether Horus was ever set up here, so that a server that turned it off can end what is left.
 * The settings say it and not the database: a server that never had the feature has none of them,
 * and so it asks its database nothing, also while the tables are not there yet. An agent and a key
 * can only be ended with the settings that started them, so where all of these are gone there is
 * nothing left that this server could end.
 */
export const fixesWasSetUp = (): boolean =>
  ["OBSTACK_FIXES", "OBSTACK_FIX_AGENT_ID", "OBSTACK_GITHUB_APP_ID"].some((name) => Boolean(process.env[name]?.trim()));
