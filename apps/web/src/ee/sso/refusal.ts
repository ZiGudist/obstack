// Under the obstack Commercial Licence, not the MIT licence: see ee/LICENSE at the root of the repository.
import type { SetupProblem } from "@/lib/company-sign-in";

/** Why what an owner entered was not saved. The page has a sentence for each, and shows nothing that a provider wrote. */
export class SetupRefusal extends Error {
  constructor(readonly problem: SetupProblem) {
    super(problem);
    this.name = "SetupRefusal";
  }
}
