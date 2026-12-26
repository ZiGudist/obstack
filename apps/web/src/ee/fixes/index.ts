// Under the obstack Commercial Licence, not the AGPL: see ee/LICENSE at the root of the repository.
import "server-only";
import type { CodeHost, FixAgent } from "@/server/fixes/types";
import { createFixAgent } from "./agent";
import { createGitHub } from "./github";

/** The real two behind Fixes. Without their settings `available()` is false, and the requests work without them. */
export const codeHost: CodeHost = createGitHub();
export const fixAgent: FixAgent = createFixAgent();
