// Under the obstack Commercial Licence, not the MIT licence: see ee/LICENSE at the root of the repository.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";

// Next's `redirect` is in a module that also makes a context, which React does not have under
// this runner (`signup/mock-mode.test.ts` says more).
createRequire(import.meta.url)("react").createContext ??= () => ({});
// And its server puts this here when it starts, for `headers()` and `cookies()`.
Object.assign(globalThis, { AsyncLocalStorage });

// Read when the app's modules load, so a test imports this file before them.
Object.assign(process.env, {
  OBSTACK_DATA_MODE: "live",
  CLICKHOUSE_URL: "http://127.0.0.1:1", // never asked: nothing here reads telemetry
  OBSTACK_SSO: "on",
  OBSTACK_BILLING_MODE: "off",
  BETTER_AUTH_URL: "http://localhost:3000",
  BETTER_AUTH_SECRET: "a-made-up-secret-for-throwaway-test-databases",
  ...(process.env.OBSTACK_TEST_POSTGRES_DSN ? { OBSTACK_POSTGRES_DSN: process.env.OBSTACK_TEST_POSTGRES_DSN } : {}),
});

/**
 * For tests only, and nothing in the app imports it: an OpenID Connect provider and a DNS
 * server on this machine. The provider checks what a real one does, the client, its secret,
 * the redirect address and PKCE, and signs its tokens. Who signs in there is up to the test.
 */
export interface Person {
  sub: string;
  email?: string;
  email_verified?: boolean | string;
  hd?: string;
  name?: string;
}

export interface Provider {
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** Who is at the keyboard at the provider's page. */
  person: Person;
  /** To break one thing at a time. */
  broken: { redirect?: { from: string; to: string }; authorize?: Record<string, string>; token?: { status: number; body: unknown }; idToken?: Record<string, unknown>; metadata?: Record<string, unknown> };
}

/** All on one origin, each under a path of its own: the app reads the origins it may trust once. */
export async function startProviders(): Promise<{ origin: string; make(clientId?: string): Provider; close(): Promise<void> }> {
  const providers = new Map<string, { handle: (request: IncomingMessage, response: ServerResponse, url: URL) => unknown }>();
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", origin);
    const provider = providers.get(url.pathname.split("/")[1]);
    if (provider) void provider.handle(request, response, url);
    else response.writeHead(404).end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://localhost:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    make(clientId = "obstack") {
      const path = `p${providers.size + 1}`;
      const made = provider(`${origin}/${path}`, clientId);
      providers.set(path, made);
      return made.provider;
    },
    close: () =>
      new Promise((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

function provider(issuer: string, clientId: string) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const clientSecret = `secret/${randomBytes(16).toString("hex")}+=`;
  const codes = new Map<string, { person: Person; challenge: string; nonce?: string; redirect: string }>();
  const tokens = new Map<string, Person>();
  const provider: Provider = { issuer, clientId, clientSecret, person: { sub: "1" }, broken: {} };

  const sign = (claims: object) => {
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const body = `${part({ alg: "RS256", kid: "k", typ: "JWT" })}.${part(claims)}`;
    return `${body}.${createSign("RSA-SHA256").update(body).sign(privateKey, "base64url")}`;
  };

  const handle = async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    const json = (body: unknown, status = 200) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const path = url.href.split("?")[0].slice(issuer.length);
    if (path === provider.broken.redirect?.from) return response.writeHead(307, { location: provider.broken.redirect.to }).end();
    switch (path) {
      case "/.well-known/openid-configuration":
        return json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/keys`,
          userinfo_endpoint: `${issuer}/userinfo`,
          token_endpoint_auth_methods_supported: ["client_secret_basic"],
          ...provider.broken.metadata,
        });
      case "/keys":
        return json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k", alg: "RS256", use: "sig" }] });
      case "/authorize": {
        const asked = url.searchParams;
        if (asked.get("client_id") !== clientId || asked.get("code_challenge_method") !== "S256") return json({ error: "invalid_request" }, 400);
        const back = new URL(asked.get("redirect_uri")!);
        const code = randomBytes(8).toString("hex");
        codes.set(code, { person: provider.person, challenge: asked.get("code_challenge")!, nonce: asked.get("nonce") ?? undefined, redirect: back.href });
        for (const [name, value] of Object.entries(provider.broken.authorize ?? { code })) back.searchParams.set(name, value);
        back.searchParams.set("state", asked.get("state")!);
        return response.writeHead(302, { location: back.href }).end();
      }
      case "/token": {
        let text = "";
        for await (const chunk of request) text += chunk;
        const sent = new URLSearchParams(text);
        if (provider.broken.token) return json(provider.broken.token.body, provider.broken.token.status);
        const [id, secret] = Buffer.from(request.headers.authorization?.replace("Basic ", "") ?? "", "base64").toString().split(":").map(decodeURIComponent);
        if (id !== clientId || secret !== provider.clientSecret) return json({ error: "invalid_client", error_description: `not the secret: ${secret}` }, 401);
        const found = codes.get(sent.get("code") ?? "");
        codes.delete(sent.get("code") ?? "");
        const verifier = createHash("sha256").update(sent.get("code_verifier") ?? "").digest("base64url");
        if (!found || found.challenge !== verifier || sent.get("redirect_uri") !== found.redirect) return json({ error: "invalid_grant" }, 400);
        const now = Math.floor(Date.now() / 1000);
        const access = randomBytes(8).toString("hex");
        tokens.set(access, found.person);
        return json({
          access_token: access,
          token_type: "Bearer",
          expires_in: 300,
          id_token: sign({ iss: issuer, aud: clientId, iat: now, exp: now + 300, nonce: found.nonce, ...found.person, ...provider.broken.idToken }),
        });
      }
      case "/userinfo": {
        const person = tokens.get(request.headers.authorization?.replace("Bearer ", "") ?? "");
        return person ? json(person) : json({ error: "invalid_token" }, 401);
      }
      default:
        return json({ error: "not_found" }, 404);
    }
  };
  return { provider, handle };
}

/** Answers TXT questions from `records`, and the rest with "no such name". `broken` makes it answer nothing at all. */
export async function startDns(): Promise<{ address: string; records: Map<string, string[]>; broken: boolean; close(): void }> {
  const socket = createSocket("udp4");
  const dns = { address: "", records: new Map<string, string[]>(), broken: false, close: () => void socket.close() };
  socket.on("message", (question, from) => {
    if (dns.broken) return;
    const labels: string[] = [];
    let at = 12;
    while (question[at]) {
      labels.push(question.toString("ascii", at + 1, at + 1 + question[at]));
      at += question[at] + 1;
    }
    const asked = question.subarray(12, at + 5);
    const values = dns.records.get(labels.join(".").toLowerCase());
    const head = Buffer.from(question.subarray(0, 12));
    head.writeUInt16BE(values ? 0x8580 : 0x8583, 2);
    head.writeUInt16BE(values?.length ?? 0, 6);
    head.writeUInt32BE(0, 8);
    const answers = (values ?? []).map((value) => {
      const pieces = value.match(/.{1,255}/g)!.map((piece) => Buffer.concat([Buffer.from([piece.length]), Buffer.from(piece)]));
      const data = Buffer.concat(pieces);
      const record = Buffer.from([0xc0, 0x0c, 0, 16, 0, 1, 0, 0, 0, 0, 0, 0]);
      record.writeUInt16BE(data.length, 10);
      return Buffer.concat([record, data]);
    });
    socket.send(Buffer.concat([head, asked, ...answers]), from.port, from.address);
  });
  await new Promise<void>((done) => socket.bind(0, "127.0.0.1", done));
  dns.address = `127.0.0.1:${socket.address().port}`;
  return dns;
}

/** The cookies of one browser, and what else it sends with each request. */
export class Browser {
  readonly cookies = new Map<string, string>();
  constructor(private readonly also: Record<string, string> = {}) {}
  keep(from: Headers): void {
    for (const line of from.getSetCookie()) {
      const [pair, ...attributes] = line.split("; ");
      const name = pair.slice(0, pair.indexOf("="));
      const value = pair.slice(name.length + 1);
      if (value === "" || attributes.includes("Max-Age=0")) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }
  get headers(): Headers {
    return new Headers({ ...this.also, cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ") });
  }
}

/** Runs a server action as Next does: with a request around it, whose cookies it can read and write. */
export async function asRequest<T>(browser: Browser, work: () => Promise<T>): Promise<T> {
  const [{ workAsyncStorage }, { workUnitAsyncStorage }, { RequestCookies, ResponseCookies }] = await Promise.all([
    import("next/dist/server/app-render/work-async-storage.external"),
    import("next/dist/server/app-render/work-unit-async-storage.external"),
    import("next/dist/server/web/spec-extension/cookies"),
  ]);
  const written = new Headers();
  const cookies = new RequestCookies(browser.headers);
  const unit = { type: "request", phase: "action", headers: browser.headers, cookies, userspaceMutableCookies: new ResponseCookies(written), usedDynamic: false };
  const page = { route: "/test", page: "/test", incrementalCache: {}, pendingRevalidatedTags: [] };
  try {
    return await workAsyncStorage.run(page as never, () => workUnitAsyncStorage.run(unit as never, work));
  } finally {
    browser.keep(written);
  }
}

/** Where a server action sent somebody, or null when it answered. */
export async function sentTo(work: () => Promise<unknown>): Promise<string | null> {
  try {
    await work();
    return null;
  } catch (error) {
    const digest = (error as { digest?: string }).digest ?? "";
    if (!digest.startsWith("NEXT_REDIRECT")) throw error;
    return digest.split(";").slice(2, -2).join(";");
  }
}
