/**
 * When the judge's verdict holds on a commit it did not judge (#177): the task's own change against its base,
 * outside test files, is the same as the one it judged (`git patch-id`), and lth recorded a green run of the
 * whole suite on that commit. A clean rebase, or a fix that touches only tests, keeps the verdict.
 */
import { spawnSync } from "node:child_process";
import { git, gitRaw } from "./git.ts";

/** A file of the tests: under a test folder, or named as a test, by the usual conventions. */
export function isTestFile(path: string): boolean {
  const name = path.split("/").at(-1) ?? path;

  return (
    /(^|\/)(tests?|__tests__|spec)\//.test(path) ||
    /\.(test|spec)\.[^.]+$/.test(name) ||
    /_(test|spec)\.[^.]+$/.test(name) ||
    /^test_.+\.py$/.test(name)
  );
}

/**
 * Where the task's change starts at `commit`: its merge base with the base, the forge's copy or the local
 * branch, whichever is later, since a rebase may be onto either. Undefined when git cannot say.
 */
function startOf(checkout: string, base: string, commit: string): string | undefined {
  const points = [`origin/${base}`, base]
    .filter((b) => git(checkout, "rev-parse", "--verify", "--quiet", `${b}^{commit}`).ok)
    .map((b) => git(checkout, "merge-base", commit, b))
    .filter((p) => p.ok)
    .map((p) => p.out);

  return points.find((p) => points.every((q) => git(checkout, "merge-base", "--is-ancestor", q, p).ok));
}

/**
 * The task's own change at `commit`, outside test files, as git's stable patch id: the same after a clean
 * rebase. Empty when it changes only tests; undefined when git cannot say, so nothing is carried (fail closed).
 */
export function changeId(checkout: string, base: string, commit: string): string | undefined {
  const point = startOf(checkout, base, commit);

  if (point === undefined) return undefined;

  const plain = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--full-index", "--binary"];
  const names = gitRaw(checkout, "-c", "core.quotePath=false", "diff", "--name-only", "-z", "--no-renames", `${point}..${commit}`);

  if (!names.ok) return undefined;

  const files = names.out.split("\0").filter((f) => f !== "" && !isTestFile(f));

  if (files.length === 0) return "";

  const diff = gitRaw(checkout, "diff", ...plain, `${point}..${commit}`, "--", ...files.map((f) => `:(literal)${f}`));

  if (!diff.ok) return undefined;

  const id = spawnSync("git", ["patch-id", "--stable"], { cwd: checkout, input: diff.out, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });

  return id.status === 0 ? (id.stdout.trim().split(/\s+/)[0] ?? "") : undefined;
}

/** Whether a verdict on `judged` holds on `head`: the same change outside test files, as git can tell. */
export function sameChange(checkout: string, base: string, judged: string, head: string): boolean {
  const before = changeId(checkout, base, judged);

  return before !== undefined && before === changeId(checkout, base, head);
}
