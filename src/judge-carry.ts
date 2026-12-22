/**
 * When the judge's verdict holds on a commit it did not judge (#177): the task's own change against its base,
 * outside test files, is the same as the one it judged (`git patch-id`), and lth recorded a green run of the
 * whole suite on that commit. A clean rebase, or a fix that touches only tests, keeps the verdict.
 */
import { spawnSync } from "node:child_process";
import { devNull } from "node:os";
import { git } from "./git.ts";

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

/** Runs git with room for a large diff (C1-5); undefined when it fails. */
function run(checkout: string, args: string[], input?: string): string | undefined {
  const r = spawnSync("git", args, {
    cwd: checkout,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: devNull },
    ...(input === undefined ? {} : { input }),
  });

  return r.status === 0 ? r.stdout : undefined;
}

/**
 * The task's own change at `commit`, outside test files, as git's patch id with whitespace kept (C1-2): the same
 * after a clean rebase. Empty when it changes only tests; undefined when git cannot say or the task changes
 * nothing against its base, so nothing is carried (fail closed, S1-3).
 */
export function changeId(checkout: string, base: string, commit: string): string | undefined {
  const point = startOf(checkout, base, commit);

  if (point === undefined) return undefined;

  // Paths from the top whatever the folder lth runs in (C1-1), submodules always shown (C1-4).
  const plain = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--ignore-submodules=none"];
  const names = run(checkout, ["-c", "core.quotePath=false", "diff", ...plain, "--name-only", "-z", `${point}..${commit}`]);
  const all = names?.split("\0").filter((f) => f !== "");

  if (all === undefined || all.length === 0) return undefined;

  const files = all.filter((f) => !isTestFile(f));

  if (files.length === 0) return "";

  const diff = run(checkout, [
    "diff",
    ...plain,
    "--full-index",
    "--binary",
    `${point}..${commit}`,
    "--",
    ...files.map((f) => `:(top,literal)${f}`),
  ]);

  if (!diff) return undefined;

  const id = run(checkout, ["patch-id", "--verbatim"], diff)?.trim().split(/\s+/)[0];

  return id ? id : undefined;
}

/** Whether a verdict on `judged` holds on `head`: the same change outside test files, as git can tell. */
export function sameChange(checkout: string, base: string, judged: string, head: string): boolean {
  const before = changeId(checkout, base, judged);

  return before !== undefined && before === changeId(checkout, base, head);
}
