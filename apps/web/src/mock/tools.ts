import { toolsOf, type Tool } from "@/lib/tools";
import { demoFixes } from "./fixes";
import { alertChannels } from "./intelligence";

/** The sample company's tools, by the rules a real workspace gets. */
export const demoTools = (horus: boolean): Tool[] =>
  toolsOf({
    horus: horus ? { linear: demoFixes.linear, github: { accounts: demoFixes.connections.map(({ account }) => account), isIncluded: true }, slack: demoFixes.slack && { connection: demoFixes.slack.connection, canAnswer: true } } : null,
    slack: alertChannels.filter(({ kind }) => kind === "slack_webhook"),
  });
