import { specHash, verdictGate } from "../src/judge.ts";
import { cycle } from "./harness.ts";

/** The verdict a pull request would open with now, for task 6 at HEAD. */
export const gate = (c: ReturnType<typeof cycle>) =>
  verdictGate(c.dir(), "6", c.head(), specHash(c.mem.hub, c.dir(), "6"), { checkout: c.repo, base: "main" });
