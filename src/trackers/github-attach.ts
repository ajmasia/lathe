/** Attachments on a GitHub pull request: `gh pr create` and `gh pr edit` with `--attach`, the one way GitHub has to upload them. */
import { spawnSync } from "node:child_process";
import type { Attachments } from "../contract.ts";
import { LthError } from "../output.ts";
import { withoutRelativeXdg } from "../paths.ts";

/** Several images may go in one call. */
const UPLOAD_MS = 300_000;

/** GitHub takes attachments on github.com and its data residency hosts; an Enterprise Server has nowhere to upload them. */
const uploadsTo = (host: string) => /^(?:github\.com|(?:[a-z0-9-]+\.)+ghe\.com)$/i.test(host);

/** Why no attachment can go to this host with this machine's `gh`, or nothing. */
export function noGithubAttachments(host: string, env: NodeJS.ProcessEnv): { problem: string; hint: string } | undefined {
  if (!uploadsTo(host))
    return {
      problem: "a GitHub Enterprise Server takes no attachments",
      hint: "tell the user: open the pull request by hand and add the screenshots there",
    };

  const help = spawnSync("gh", ["pr", "create", "--help"], { env: withoutRelativeXdg(env), encoding: "utf8", timeout: 30_000 });

  if ((help.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT")
    throw new LthError("gh is not installed", "install GitHub's gh, log in with gh auth login, then run lth again");

  if (/--attach\b/.test(help.stdout ?? "")) return undefined;

  return {
    problem: "this machine's gh cannot attach files",
    hint: "update gh to a version whose gh pr create has --attach, then run lth again",
  };
}

/**
 * Runs `gh pr <args>` with the description on stdin and each file attached. `gh` prints the pull request's URL
 * whenever it was written, even when an upload failed: `problem` is then what it said.
 */
export function ghPrAttach(
  env: NodeJS.ProcessEnv,
  args: string[],
  body: string,
  { dir, files }: Attachments,
): { url: string; problem?: string } {
  const r = spawnSync("gh", ["pr", ...args, "--body-file", "-", ...files.flatMap((f) => ["--attach", `./${f}`])], {
    // The description names the files as they are in their folder.
    cwd: dir,
    env: { ...withoutRelativeXdg(env), GH_PROMPT_DISABLED: "1" },
    input: body,
    encoding: "utf8",
    timeout: UPLOAD_MS,
  });
  const said = (r.stderr ?? "")
    .trim()
    .split(/\s*\n\s*/)
    .join("; ")
    .slice(0, 500);
  const url = /^https:\/\/\S+\/pull\/\d+$/m.exec(r.stdout ?? "")?.[0];

  if (url) return { url, ...(r.status === 0 ? {} : { problem: said || r.error?.message || `gh exited with ${r.status}` }) };

  if (r.error) throw new LthError(`gh did not answer: ${r.error.message}`, "look at the pull request on GitHub before running it again");

  throw new LthError(`gh failed: ${said}`, "look at the pull request on GitHub before running it again, and check gh auth status");
}
