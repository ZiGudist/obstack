import "server-only";
import { APIError } from "better-auth/api";
import type { BetterAuthOptions } from "better-auth";
import { queryRows } from "@/server/postgres";
import { mustUseCompany } from "./store";
import { ssoOn } from "./switch";

const DAY_MS = 24 * 60 * 60 * 1000;

/** The column that says which organization's sign-in opened a session. Part of every install, so that the two hooks below always know. */
export const sessionFields = {
  companyOrganizationId: { type: "string", required: false, input: false },
} as const;

const endOf = (createdAt: Date | string, wanted: Date | string): Date =>
  new Date(Math.min(new Date(createdAt).getTime() + DAY_MS, new Date(wanted).getTime()));

/** What has to hold wherever the library writes a session or an account, whoever called it. */
export const databaseHooks: NonNullable<BetterAuthOptions["databaseHooks"]> = {
  session: {
    create: {
      async before(session, context) {
        if (context?.path?.startsWith("/sso/")) {
          const { providerId } = context.params as { providerId?: string };
          if (!providerId) return false;
          const createdAt = session.createdAt ?? new Date();
          return { data: { companyOrganizationId: providerId, createdAt, expiresAt: endOf(createdAt, session.expiresAt) } };
        }
        // The password was right by now. Asked here and not before it, so that the answer takes
        // as long for an owner, who may, as for everybody else, who may not.
        if (context?.path === "/sign-in/email" && ssoOn() && (await mustUseCompany(session.userId, queryRows))) {
          throw new APIError("FORBIDDEN", { code: "COMPANY_SIGN_IN_REQUIRED" });
        }
      },
    },
    update: {
      // The library makes a session that is in use longer. A company's ends a day after it
      // began, or somebody whose account the company closed would stay for as long as they click.
      async before(data, context) {
        const current = context?.context.session?.session as { createdAt: Date; companyOrganizationId?: string | null } | undefined;
        if (data.expiresAt && current?.companyOrganizationId) {
          return { data: { expiresAt: endOf(current.createdAt, data.expiresAt) } };
        }
      },
    },
  },
  account: {
    create: {
      // A provider's tokens would let us ask it about a person later. We never do, so we keep none.
      async before(account) {
        if (account.providerId === "credential") return;
        return {
          data: { accessToken: null, refreshToken: null, idToken: null, accessTokenExpiresAt: null, refreshTokenExpiresAt: null, scope: null },
        };
      },
    },
  },
};
