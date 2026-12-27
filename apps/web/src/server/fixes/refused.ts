import "server-only";
import type { RefusedChange } from "@/lib/fix-types";
import { findSecrets, secretValues } from "./mask";
import { refusedPatch } from "./patch";
import { kept, visible } from "./text";
import type { RunOutput } from "./types";

/** As much of a diff as is ever searched. */
const LONGEST = 500_000;

/**
 * A change that obstack refused, as it may be stored: the work is paid for, so what Horus found
 * can still be read. It is made for no other use. A secret that the change holds is not in it,
 * not even where Horus repeats it in its own words.
 */
export function refusedChange(output: RunOutput, why: string): RefusedChange {
  // Without the sign at the start of each line, which is not a part of the code.
  const secrets = secretValues(output.patch.slice(0, LONGEST).replace(/^[-+ ]/gm, "")).filter((value) => value.length >= 6);
  const words = (text: string, max: number) => kept(secrets.reduce((now, secret) => now.replaceAll(secret, "[hidden: secret]"), visible(text)), max);
  const said = {
    title: words(output.title, 120),
    body: words(output.summary, 6_000),
    cause: words(output.cause, 4_000),
    tests: output.tests.slice(0, 20).map((test) => ({ command: words(test.command, 300), passed: test.passed })),
    unsure: output.unsure.slice(0, 20).map((item) => words(item, 600)).filter(Boolean),
  };
  // The last look, like `refuseSecrets`: what masking does not know, this may.
  const isClean = findSecrets(visible([said.title, said.body, said.cause, ...said.unsure, ...said.tests.map((test) => test.command)].join("\n"))).length === 0;
  return {
    ...(isClean ? said : { title: "", body: "", cause: "What Horus wrote is left out, because it may hold a secret.", tests: [], unsure: [] }),
    ...refusedPatch(output.patch),
    refused: kept(why, 1_000),
  };
}
