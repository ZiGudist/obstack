import { unescape } from "node:querystring";
import type { Attributes } from "@opentelemetry/api";
import type { ReadableSpan, SpanProcessor } from "@opentelemetry/sdk-trace";
import { swallowed, withoutHeader } from "./fail-open";

/**
 * What an address can carry after its `?` that opens something: a link to a new password, a
 * sign-in code, a key. Written as `plain` writes a name. `instrumentation-http` has a list of its
 * own, but only of the signatures of files in cloud storage. The Python SDK has the same list.
 */
const OPENS_SOMETHING = new Set(
  `jwt otp assertion samlrequest samlresponse
   code authcode authorizationcode verificationcode confirmationcode invitecode invitationcode resetcode logincode securitycode
   key pin xamzcredential
   pwd passphrase passcode credential credentials
   auth authorization session sessionid sid sig hmac`.split(/\s+/),
);

/** And every name that ends so: `reset_password_token`, `client_secret`, `X-Amz-Signature`, `X-Api-Key`. */
const ENDS_SO = /(token|secret|password|passwd|signature|apikey|accesskey|accesskeyid|secretkey|privatekey|authkey|licensekey|subscriptionkey)$/;

/** `api_key`, `api-key`, `apiKey`, `api[key]` and `API%5FKEY` are one name. */
const plain = (name: string): string => unescape(name).toLowerCase().replace(/[^a-z0-9]/g, "");

const opensSomething = (name: string): boolean => OPENS_SOMETHING.has(plain(name)) || ENDS_SO.test(plain(name));

/** `query` is what follows the first `?` or `#` of an address, or a part of it. */
const withoutSecrets = (query: string): string =>
  query
    .split(/([?&#])/)
    .map((part) => {
      const equals = part.indexOf("=");
      return equals > 0 && equals < part.length - 1 && opensSomething(part.slice(0, equals)) ? `${part.slice(0, equals)}=REDACTED` : part;
    })
    .join("");

/** `text` is an address, or one with words before it. */
function cleanAddress(text: string): string {
  const query = text.search(/[?#]/);
  return query < 0 ? text : text.slice(0, query) + withoutSecrets(text.slice(query));
}

/**
 * The same in an error, which often says for which address it is, or for which path: `request to https://… failed`.
 * There an address can hold a login as well, `postgres://name:password@host`, and it can be written for a page or as JSON.
 * What stands before `@sha256:` is the name of an image. A value ends before `\u0026` and `\"` as well. That is looked for
 * ahead of each letter, because a choice for every letter is remembered, and after eight million of them Node gives up.
 */
const inWords = (text: string): string =>
  text
    .replace(/(:(?:\/\/|\\\/\\\/))[^\s/?#"'<>]+@(?!sha256:)/g, "$1REDACTED@")
    .replace(/(&amp;|\\u0026|[?&#])((?:[^\s?&#="'<>\\]|\\(?!u0026)){1,200})=(?!\\(?:u0026|["']))[^\s?&#"'<>]+?(?=\\(?:u0026|["'])|[\s?&#"'<>]|$)/g, (whole, mark: string, name: string) => (opensSomething(name) ? `${mark}${name}=REDACTED` : whole));

const cleanError = (text: string): string => inWords(withoutHeader(text));

/** Before the exporter's processor. For every span, also of an instrumentation the application brings. */
export class SecretsProcessor implements SpanProcessor {
  onStart(): void {}

  onEnd(span: ReadableSpan): void {
    try {
      // Next.js names the span of a `fetch` after its whole address. Whoever makes a span by hand may give it no name.
      if (typeof span.name === "string") (span as { name: string }).name = cleanAddress(span.name);
      const attributes = span.attributes as Attributes;
      for (const name of ["url.query", "url.full", "http.url", "http.target", "next.span_name"]) {
        const address = attributes[name];
        if (typeof address === "string") attributes[name] = name === "url.query" ? withoutSecrets(address) : cleanAddress(address);
      }
      // The AI SDK records on its own spans what a call failed with.
      if (span.status.message) (span.status as { message: string }).message = cleanError(span.status.message);
      for (const event of span.events) {
        for (const name of ["exception.message", "exception.stacktrace"]) {
          const text = event.attributes?.[name];
          if (typeof text === "string") event.attributes![name] = cleanError(text);
        }
      }
    } catch (error) {
      swallowed("hiding what opens something", error);
    }
  }

  async forceFlush(): Promise<void> {}

  async shutdown(): Promise<void> {}
}
