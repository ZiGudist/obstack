/** Where people find obstack outside this site. The public pages link nowhere else that is not one of these. */
export const GITHUB_URL = "https://github.com/ZiGudist/obstack";
/** The permanent invite. It opens the server's #welcome channel. */
export const DISCORD_URL = "https://discord.gg/A6WyXkgyWp";
export const ISSUES_URL = `${GITHUB_URL}/issues`;
/** GitHub's private form, and the text of `SECURITY.md`. */
export const SECURITY_REPORT_URL = `${GITHUB_URL}/security/advisories/new`;
export const SECURITY_POLICY_URL = `${GITHUB_URL}/security/policy`;

/** What somebody needs who pays us: Polar's page to cancel on (its docs give the pattern), and its own two texts. */
export const POLAR_PORTAL_URL = "https://polar.sh/obstack/portal";
export const POLAR_BUYER_TERMS_URL = "https://polar.sh/legal/checkout-buyer-terms";
export const POLAR_PRIVACY_URL = "https://polar.sh/legal/privacy-policy";
/** The website with the end that stops the counting in this browser. In full, because the app is another host. */
export const STOP_COUNTING_URL = "https://obstack.dev/?count=off";
/** Which licence each part of the code is under. */
export const LICENSING_URL = `${GITHUB_URL}/blob/master/LICENSING.md`;

/**
 * The address on the contact page. Empty means that there is none, and the page then
 * says nothing about email. Fill it in only when somebody receives what is sent there.
 *
 * It also switches on `/terms` and `/privacy` with every link to them, because both
 * pages name it as the place to write to (`lib/legal.ts`).
 */
export const CONTACT_EMAIL: string = "hi@obstack.dev";
