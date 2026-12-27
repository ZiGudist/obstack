import "server-only";

/**
 * Whether this server lets a company sign in with its own identity provider. Off unless
 * `OBSTACK_SSO` is `on`. While it is off, no page shows it, the plugin is not loaded, and no
 * rule about a company's domain applies.
 */
export const ssoOn = (): boolean => process.env.OBSTACK_SSO === "on";

/**
 * The address people open obstack at. A provider sends people back to one exact address that
 * was entered there by hand, so it is a setting and is never read from a request, where the
 * sender chooses it.
 */
export function appOrigin(): string | null {
  try {
    const { origin, protocol } = new URL(process.env.BETTER_AUTH_URL?.trim() ?? "");
    return protocol === "https:" || protocol === "http:" ? origin : null;
  } catch {
    return null;
  }
}

/**
 * Tests run their own provider and their own DNS on this machine, over http. Both settings do
 * nothing in a production build: Next writes `NODE_ENV` into it, so this reads as `[]` there
 * whatever the server's environment says.
 */
export function testOrigins(): string[] {
  if (process.env.NODE_ENV === "production") return [];
  return (process.env.OBSTACK_SSO_TEST_ORIGINS ?? "").split(",").map((origin) => origin.trim()).filter(Boolean);
}

export function testDnsServer(): string | null {
  if (process.env.NODE_ENV === "production") return null;
  return process.env.OBSTACK_SSO_TEST_DNS?.trim() || null;
}
