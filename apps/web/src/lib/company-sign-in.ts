import { WORKSPACE_CHANGED } from "./workspace-changed";

/**
 * What Settings shows about a company's sign-in, and every sentence about it. Nothing that a
 * provider wrote is ever shown: a code from this file is, and its sentence.
 */
export interface CompanySignInView {
  domain: string;
  issuer: string;
  clientId: string;
  recordName: string;
  recordValue: string;
  proved: boolean;
  /** The record was gone when it was last looked for. The sign-in stops on this day if it stays away. */
  stopsOn: string | null;
  tested: boolean;
  on: boolean;
  required: boolean;
  /** Members who have no password, because they sign in with the company. */
  withoutPassword: number;
}

/** `not-included` is all that is said where plans apply and the organization does not have it. */
export type CompanySignInState =
  | { kind: "not-included" }
  | { kind: "no-origin" }
  | { kind: "ready"; callbackUrl: string; company: CompanySignInView | null };

export const SETUP_PROBLEMS = {
  "workspace-changed": WORKSPACE_CHANGED,
  "not-owner": "Only an owner can change how the company signs in.",
  "not-included": "Company sign-in isn't part of this organization's plan.",
  "rate-limited": "Too many tries. Wait ten minutes and try again.",
  "domain-invalid": "Enter your company's domain, like example.com.",
  "domain-public": "That's a public mail service. Enter a domain that belongs to your company.",
  "client-missing": "Enter the client id and the client secret that your provider gave you.",
  "secret-needed": "Enter the client secret again. It's only kept for the provider and client id it was entered for.",
  "issuer-not-public": "The issuer has to be an address on the public internet that starts with https://.",
  "issuer-unreachable": "obstack couldn't read that provider's settings. Check the issuer: adding /.well-known/openid-configuration to it has to open a page in your browser.",
  "issuer-other-name": "That provider calls itself something else. Copy the issuer exactly. For Microsoft, it has your own tenant id in it.",
  "issuer-incomplete": "That provider doesn't say where to sign in. obstack needs OpenID Connect.",
  "issuer-no-secret": "That provider doesn't accept a client secret, which is how obstack signs in to it.",
  "record-missing": "The record isn't there yet. DNS can take an hour to show a new one. Check the name and the value.",
  "record-unknown": "The DNS didn't answer. Try again in a minute.",
  "domain-taken": "Another organization on this server has proved that domain. Its record has to go first.",
  "not-ready": "First prove the domain and test the connection.",
  failed: "That didn't work. Please try again.",
} as const;

export type SetupProblem = keyof typeof SETUP_PROBLEMS;

/** How a sign-in or a test ended, for the person who came back from the provider. */
export const SIGN_IN_RESULTS = {
  "no-company": "There's no company sign-in for that address. Use your password, or ask an owner of your organization.",
  "other-domain": "Your company's sign-in answered with an address of another domain, so nobody was signed in.",
  "no-address": "Your company's sign-in didn't say which email address you have. It has to send the email claim.",
  "not-verified": "Your company's sign-in didn't confirm that the email address is yours, so nobody was signed in. An admin there can mark it as verified.",
  "private-account": "That's a private Google account. Use the one your company manages.",
  guest: "You're a guest at that company. Its sign-in opens obstack for its own accounts only.",
  removed: "You were removed from this organization, or you left it. An owner can invite you again.",
  "other-person": "That address belongs to an account of somebody else at your company's sign-in. An owner can remove it and invite you.",
  cancelled: "The sign-in was cancelled.",
  expired: "That took too long, or it was started in another browser. Please try again.",
  "client-refused": "The provider didn't accept the client id and secret. Check both, and that the secret hasn't expired.",
  "provider-failed": "Your company's sign-in didn't work. Please try again, or tell the person who manages it.",
} as const;

export type SignInResult = keyof typeof SIGN_IN_RESULTS;

/** From an address, where anything can stand. */
export function signInResult(raw: unknown): SignInResult | "tested" | null {
  const code = Array.isArray(raw) ? raw[0] : raw;
  if (code === "tested") return code;
  return typeof code === "string" && Object.hasOwn(SIGN_IN_RESULTS, code) ? (code as SignInResult) : null;
}
