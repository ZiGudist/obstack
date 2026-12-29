import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Wordmark } from "@/components/shell/Wordmark";
import { KeptInput } from "@/components/ui/KeptInput";
import { afterSignIn, NEXT_PARAM, pageAfterSignIn, withNext } from "@/lib/after-sign-in";
import { appHost } from "@/lib/app-href";
import { noAccountYet } from "@/server/account";
import { dataMode } from "@/server/data";
import { queryRows } from "@/server/postgres";
import { getSessionContext } from "@/server/session";
import { ssoOn } from "@/server/sso/switch";
import { logIn, signInWithCompany } from "./actions";
import { loginErrorMessage } from "./errors";

export const metadata: Metadata = { title: "Sign in — obstack" };

const PAGE = "doorway";
const FIELD =
  "w-full rounded-md border border-line bg-raised px-3 py-2 text-[14.5px] text-ink placeholder:text-faint focus:border-line-strong focus:outline-none";
const LABEL = "block text-[14px] font-medium text-mid";
const POINTER =
  "rounded-md border border-line bg-raised px-3 py-2.5 text-[14.5px] font-medium text-ink hover:border-line-strong";

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string | string[]; next?: string | string[] }>;
}) {
  // Same treatment as /signup, for the same reason (D150): mock mode keeps no
  // accounts, so there is no session to open and no form to offer. The mode
  // check is the app shell's one predicate and it short-circuits ahead of every
  // auth import's first use — with no BETTER_AUTH_SECRET present, this page
  // still renders.
  //
  // Same notice too, told from the sign-in side. It does not link on to
  // /signup: in this mode that page says the same thing, and a pointer has to
  // lead somewhere real.
  if (dataMode === "mock") {
    // D340: this build is prerendered, so the host, if any, is a build-time
    // constant — the same OBSTACK_APP_ORIGIN the marketing image bakes into
    // the CTAs `appHref` wraps.
    const host = appHost();
    return (
      <div className={PAGE}>
        <div className="glass">
          <Link href="/" aria-label="obstack">
            <Wordmark size="lg" />
          </Link>

          <h1 className="mt-9 text-ink">
            Sign-in runs on your own obstack
          </h1>
          <p className="mt-1.5 text-[14.5px] leading-relaxed text-mid">
            This deployment is the obstack prototype: it shows fictional data and keeps no
            accounts, so there is nothing here to sign in to.
          </p>
          <p className="mt-3 text-[14.5px] leading-relaxed text-mid">
            Accounts are real {host ? `on ${host}` : "on an obstack you run yourself"}.
          </p>

          {/* Two pointers, both real and both in this build (D327): the demo
              this deployment IS, and the documentation it serves. The second
              used to be a cloud sign-up anchor on the landing page — which
              offered a hosted obstack that does not exist, and became a dead
              link the moment D257 removed the block it pointed at.

              WHY THE FIRST ONE MAY SAY "demo" HERE and may not on `/`, `/docs`,
              `/status` or `/changelog`. Those pages ship the same bytes to both
              images, so they call `/app` the app. This tree is inside the
              `dataMode === "mock"` branch above: it renders ONLY in the mock
              image, which is the one where `/app` is the demo — the live image
              never reaches this line, it renders the form below. The gate is
              the whole warrant for the word, so it is pinned rather than
              trusted: `signup/mock-mode.test.ts` asserts the label on the tree
              this branch returns, and `app/landing-fence.test.ts` (g) asserts
              that it appears nowhere in this file outside the branch. */}
          <div className="mt-7 flex flex-col gap-2.5">
            <Link href="/app" className={POINTER}>
              Open the demo
            </Link>
            <Link href="/docs/self-hosting/install" className={POINTER}>
              Run it yourself
            </Link>
          </div>
        </div>
      </div>
    );
  }
  // The code is mapped to fixed copy, never rendered (D121).
  const message = loginErrorMessage((await searchParams).error);
  const next = afterSignIn((await searchParams).next);
  // The link is for people with an account, and most of them are signed in already.
  if (next && (await getSessionContext())) redirect(pageAfterSignIn(next));
  // Nobody has a password here yet. With one account and more, this is the form below,
  // and it says nothing about who that is.
  if (await noAccountYet(queryRows)) {
    return (
      <div className={PAGE}>
        <div className="glass">
          <Link href="/" aria-label="obstack">
            <Wordmark size="lg" />
          </Link>

          <h1 className="mt-9 text-ink">Create the first account</h1>
          <p className="mt-1.5 text-[14.5px] leading-relaxed text-mid">
            Nobody has signed up on this obstack yet, so there is nothing to sign in to. The first
            account gets a workspace of its own.
          </p>
          <div className="mt-7 flex flex-col">
            <Link href={withNext("/signup", next)} className="doorway-button glass glass-press text-center">
              Create a workspace
            </Link>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className={PAGE}>
      <div className="glass">
        <Link href="/" aria-label="obstack">
          <Wordmark size="lg" />
        </Link>

        <h1 className="mt-9 text-ink">Sign in</h1>

        <form action={logIn} className="mt-7 flex flex-col gap-4">
          {next && <input type="hidden" name={NEXT_PARAM} value={next} />}
          <div className="flex flex-col gap-1.5">
            <label className={LABEL} htmlFor="email">
              Email
            </label>
            <KeptInput
              id="email"
              name="email"
              type="email"
              autoComplete="email"
              required
              className={FIELD}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label className={LABEL} htmlFor="password">
              Password
            </label>
            <input
              id="password"
              name="password"
              type="password"
              autoComplete="current-password"
              required
              className={FIELD}
            />
          </div>

          {message && (
            <p role="alert" className="text-[14px] leading-relaxed" style={{ color: "var(--color-err)" }}>
              {message}
            </p>
          )}

          <button
            type="submit"
            className="mt-1 doorway-button glass glass-press"
          >
            Sign in
          </button>
          {/* The same form, because it asks for the same address. No password is needed here,
              so the browser must not ask for one. */}
          {ssoOn() && (
            <button type="submit" formAction={signInWithCompany} formNoValidate className={POINTER}>
              Sign in with your company
            </button>
          )}
        </form>

        <p className="mt-6 text-[14px] text-mid">
          No account yet?{" "}
          <Link href={withNext("/signup", next)} className="text-ink underline underline-offset-2">
            Create a workspace
          </Link>
        </p>
      </div>
    </div>
  );
}
