/**
 * When the judge's verdict holds on a commit it did not judge (#177): the task's own change against its base,
 * outside test files, is the same as the one it judged (a patch id, as `git patch-id`), and lth recorded a green run of the
 * whole suite on that commit. A clean rebase, or a fix that touches only tests, keeps the verdict.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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
 * Where the task's change starts at `commit`: its merge base with the forge's copy of the base, what the pull
 * request is measured against, so commits only the local base holds count as the task's (S2-1); the local
 * branch only when there is no copy. Undefined when git cannot say.
 */
function startOf(checkout: string, base: string, commit: string): string | undefined {
  const from = [`origin/${base}`, base].find((b) => git(checkout, "rev-parse", "--verify", "--quiet", `${b}^{commit}`).ok);
  const point = from === undefined ? undefined : git(checkout, "merge-base", commit, from);

  return point?.ok ? point.out : undefined;
}

/** Runs git with room for a large diff (C1-5), its output as bytes; undefined when it fails. */
function run(checkout: string, args: string[]): Buffer | undefined {
  const r = spawnSync("git", args, {
    cwd: checkout,
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: devNull },
  });

  return r.status === 0 ? r.stdout : undefined;
}

/** A name as text, a leading byte order mark kept (S3-2), or undefined when its bytes are not UTF-8: it could not be named back to git (S2-3). */
const utf8 = (bytes: Buffer): string | undefined => {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
};

/**
 * The task's own change at `commit`, outside test files, as a patch id: a hash of the diff's bytes as they are
 * (whitespace and encodings kept, C1-2, C2-1) without its line numbers, so the same after a clean rebase. Empty
 * when it changes only tests; undefined when git cannot say or the task changes nothing against its base, so
 * nothing is carried (fail closed, S1-3).
 */
export function changeId(checkout: string, base: string, commit: string): string | undefined {
  const point = startOf(checkout, base, commit);

  if (point === undefined) return undefined;

  // Paths from the top whatever the folder lth runs in (C1-1); submodules always shown, as one line each, whatever
  // the user's config says (C1-4, C2-2).
  const plain = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--ignore-submodules=none", "--submodule=short"];
  const names = run(checkout, ["-c", "core.quotePath=false", "diff", ...plain, "--name-only", "-z", `${point}..${commit}`]);
  const raw = names === undefined ? undefined : splitZ(names);

  if (raw === undefined || raw.length === 0) return undefined;

  const all = raw.map(utf8);

  if (all.some((f) => f === undefined)) return undefined;

  const files = (all as string[]).filter((f) => !isTestFile(f));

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

  if (diff === undefined || diff.length === 0) return undefined;

  // Byte for byte (latin1 maps each byte to one character), split on \n alone so a bare carriage return hides
  // nothing (#184). The blob ids go, which change when the base changed another part of the file (C3-1); of each
  // hunk's header only the line it starts at where the change starts stays: a line moved elsewhere is a change, and
  // the function text git prints after it, which the base may change, is not (#184).
  const text = diff
    .toString("latin1")
    .split("\n")
    .map((line) => {
      if (/^index [0-9a-f]+\.\.[0-9a-f]+/.test(line)) return "index";

      const hunk = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/.exec(line);

      return hunk ? `@@ -${hunk[1]}` : line;
    })
    .join("\n");

  return createHash("sha256").update(text, "latin1").digest("hex");
}

/** A NUL-separated list of names, each as its bytes. */
function splitZ(bytes: Buffer): Buffer[] {
  const out: Buffer[] = [];
  let at = 0;

  for (let i = bytes.indexOf(0); i !== -1; at = i + 1, i = bytes.indexOf(0, at)) if (i > at) out.push(bytes.subarray(at, i));

  if (at < bytes.length) out.push(bytes.subarray(at));

  return out;
}

/** Whether a verdict on `judged` holds on `head`: the same change outside test files, as git can tell. */
export function sameChange(checkout: string, base: string, judged: string, head: string): boolean {
  const before = changeId(checkout, base, judged);

  return before !== undefined && before === changeId(checkout, base, head);
}
