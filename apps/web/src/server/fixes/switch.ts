import "server-only";

/**
 * Whether this server has Fixes at all. It is off unless `OBSTACK_FIXES` is `on`, in the demo too:
 * then no page, menu, button, action or route shows it, nothing looks for problems, and nothing
 * leaves the server. Turning it off does not end what is running, so stop open work first.
 */
export const fixesOn = (): boolean => process.env.OBSTACK_FIXES === "on";
