// Under the obstack Commercial Licence, not the MIT licence: see ee/LICENSE at the root of the repository.
import "server-only";
import { sso } from "@better-auth/sso";
import type { BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { openConfig } from "./config";
import { resolveUser } from "./resolve";

const DAY_SECONDS = 24 * 60 * 60;

/**
 * The parts of better-auth that sign people in with their company. Only when this server has
 * the feature on: without it none of the plugin's code runs and none of its tables is read.
 */
export function ssoPlugins(): BetterAuthPlugin[] {
  const plugin = sso({
    // Nobody registers a provider through the plugin. Our own action does, for an owner.
    providersLimit: 0,
    // Without a proved domain the plugin refuses to start or to finish a sign-in.
    domainVerification: { enabled: true },
    // It would take subdomains for the company's, and leaves out people who have an invitation.
    organizationProvisioning: { disabled: true },
    resolveUser,
    schema: {
      ssoProvider: {
        additionalFields: {
          recordValue: { type: "string", required: true, input: false },
          seenAt: { type: "date", required: false, input: false },
          checkedAt: { type: "date", required: false, input: false },
          configuredAt: { type: "date", required: true, input: false },
          testedAt: { type: "date", required: false, input: false },
          enabledAt: { type: "date", required: false, input: false },
          requiredAt: { type: "date", required: false, input: false },
        },
      },
    },
  });
  // The plugin has no option for this. Its rows are written by `save.ts` alone, sealed.
  Object.assign(plugin.schema.ssoProvider.fields.oidcConfig, { transform: { output: openConfig } });
  return [plugin as BetterAuthPlugin, company];
}

const company: BetterAuthPlugin = {
  id: "obstack-company",
  schema: {
    // Written by `server/members.ts`. It is here so that the sign-in reads it in its own transaction.
    memberRemoval: {
      modelName: "member_removals",
      fields: {
        organizationId: { type: "string", required: true, fieldName: "org_id" },
        userId: { type: "string", required: true, fieldName: "user_id" },
        email: { type: "string", required: true },
        removedAt: { type: "date", required: true, fieldName: "removed_at" },
      },
    },
  },
  hooks: {
    after: [
      {
        matcher: ({ path }) => path?.startsWith("/sso/callback/") ?? false,
        // A session that ends in a day is not made longer. Without this mark in the browser the
        // library would try on every request, and `databaseHooks` in `auth.ts` would refuse it.
        handler: createAuthMiddleware(async (ctx) => {
          const session = ctx.context.newSession;
          if (session) await setSessionCookie(ctx, session, true, { maxAge: DAY_SECONDS });
        }),
      },
    ],
  },
};
