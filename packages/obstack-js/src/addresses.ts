import { unescape } from "node:querystring";
import type { Attributes } from "@opentelemetry/api";
import type { ReadableSpan, SpanProcessor } from "@opentelemetry/sdk-trace";
import { swallowed } from "./fail-open";

/**
 * What an address can carry after its `?` that opens something: a link to a new password, a
 * sign-in code, a key. Written as `plain` writes a name. `instrumentation-http` has a list of its
 * own, but only of the signatures of files in cloud storage. The Python SDK has the same list.
 */
const OPENS_SOMETHING = new Set(
  `token accesstoken idtoken refreshtoken authtoken csrftoken resettoken invitetoken sessiontoken jwt
   code otp assertion samlrequest samlresponse
   key apikey accesskey secretkey subscriptionkey awsaccesskeyid xamzcredential xamzsecuritytoken
   secret clientsecret password passwd pwd passphrase passcode credential credentials
   auth authorization session sessionid sid
   signature sig hmac xamzsignature xgoogsignature`.split(/\s+/),
);

/** `api_key`, `api-key`, `apiKey` and `API%5FKEY` are one name. */
const plain = (name: string): string => unescape(name).toLowerCase().replace(/[-_]/g, "");

function withoutSecrets(query: string): string {
  return query
    .split("&")
    .map((part) => {
      const equals = part.indexOf("=");
      return equals > 0 && equals < part.length - 1 && OPENS_SOMETHING.has(plain(part.slice(0, equals))) ? `${part.slice(0, equals)}=REDACTED` : part;
    })
    .join("&");
}

/** Before the exporter's processor. For every span, also of an instrumentation the application brings. */
export class AddressProcessor implements SpanProcessor {
  onStart(): void {}

  onEnd(span: ReadableSpan): void {
    try {
      const attributes = span.attributes as Attributes;
      for (const name of ["url.query", "url.full", "http.url", "http.target"]) {
        const address = attributes[name];
        if (typeof address !== "string") continue;
        const query = name === "url.query" ? 0 : address.indexOf("?") + 1;
        if (query || name === "url.query") attributes[name] = address.slice(0, query) + withoutSecrets(address.slice(query));
      }
    } catch (error) {
      swallowed("hiding what opens something in an address", error);
    }
  }

  async forceFlush(): Promise<void> {}

  async shutdown(): Promise<void> {}
}
