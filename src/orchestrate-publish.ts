/** A task session's pending comments and issues, previewed and published from the orchestrating session. */
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentAdapter } from "./agent/adapter.ts";
import { repoIdentity } from "./identity.ts";
import { act, done, LthError, type Result } from "./output.ts";
import { publicationOf, writePublication, type Publication } from "./publications.ts";
import { publishComment, publishedBefore } from "./publish-comment.ts";
import { publishIssue } from "./publish-issue.ts";
import { readBody } from "./publish.ts";
import { refuseInTaskSession } from "./sessions.ts";
import type { Ask } from "./subagent.ts";
import type { Tracker } from "./contract.ts";
import { appendEvent, type TaskState } from "./task.ts";
import { openTask } from "./worktree.ts";
import { alive } from "./worktree-proc.ts";
import { wakeWindow } from "./worktree-wake.ts";
import { taskWindows } from "./worktree-window.ts";
import { type Message, inboxFile, messages, taskOf, waiting } from "./orchestrate-send.ts";
import { eventsOf, giveTurn, handedTo, isHanded, lastOpened } from "./orchestrate-wait.ts";

/**
 * A message for the task's session, queued in its inbox before anything else (`then` runs once it is
 * there), then delivered: at once to a session waiting for it, by prompting a window session idle without
 * waiting (ADR 0035), by opening again a background session that has ended, or left in the inbox, saying
 * where it stands. Nothing is opened beside a session lathe did not start (ADR 0037).
 */
export function post(
  agent: AgentAdapter,
  cwd: string,
  dir: string,
  task: TaskState,
  body: Omit<Message, "n" | "at">,
  then: () => void = () => {},
): { sent: Message; delivered: boolean; detail: string; warning?: string } {
  const issue = task.issue;
  const n = (messages(dir).at(-1)?.n ?? 0) + 1;
  const message = { n, at: new Date().toISOString(), ...body } as Message;

  appendFileSync(inboxFile(dir), JSON.stringify(message) + "\n", { mode: 0o600 });
  then();

  // The message is in the inbox from here: what follows only says whether a session reads it now, or makes sure one does.
  const opened = lastOpened(eventsOf(dir), task.external);
  const inbox = `left in the inbox: the task's session reads it with lth resume ${issue} or lth work wait ${issue}`;
  let delivered = false;
  let detail = inbox;
  let warning: string | undefined;

  if (waiting(dir)) {
    delivered = true;
    detail = "its session is waiting for it";
  } else if (opened?.launcher === "tmux" && wakeWindow(issue, dir)) {
    delivered = true;
    detail = `its session was idle, not waiting: prompted in its window lth-${issue} to run lth resume ${issue}`;
  } else if (opened?.launcher === "tmux") {
    detail =
      task.worktree && taskWindows(issue, task.worktree).length > 0
        ? `${inbox}; its window lth-${issue} is open but not waiting`
        : `${inbox}; its window lth-${issue} is gone: open it again with lth work open ${issue}`;
  } else if (!opened && task.worktree) {
    detail = `${inbox}; no session was opened in its worktree: open one with lth work open ${issue}`;
  } else if (isHanded(opened)) {
    detail = `${inbox}; it is ${handedTo(opened, task)}: ${giveTurn(opened, task)}`;
  } else if (opened?.launcher === "background") {
    if (typeof opened.pid === "number" && alive(opened.pid))
      detail = `${inbox}; its session is still at work, and lth status --wait says so if it ends without reading it`;
    else {
      try {
        openTask(agent, repoIdentity(cwd).id, issue, "background");
        delivered = true;
        detail = "its session was opened again to read it, continuing its conversation";
      } catch (e) {
        warning = `its session could not be opened again (${e instanceof Error ? e.message : String(e)})`;
        detail = `${inbox}; open it again with lth work open ${issue} --launcher background`;
      }
    }
  }

  return { sent: message, delivered, detail, ...(warning ? { warning } : {}) };
}

/**
 * `lth work publish <issue> <n> [--approve <hash> | --reject --file <why>]`: from the orchestrating
 * session, a publication the task's session left pending. Bare, its preview again; with the hash the
 * user approved, published from the exact text they saw; turned down with the user's reason. Either
 * result goes back to the task's session as a message.
 */
export function publishPending(
  tracker: () => Tracker,
  agent: AgentAdapter,
  cwd: string,
  home: string,
  ask: Ask,
  issue: string,
  n: string,
  opts: { approve?: string; reject?: string },
): Result {
  refuseInTaskSession(cwd, "lth work publish");

  const { dir, task } = taskOf(cwd, issue);

  // A closed task's session is gone: what it left pending goes with it.
  if (task.state === "done") return act(`task ${issue} is done: its publications went with its session`, "nothing to publish");

  const p = publicationOf(dir, issue, n);
  const what = p.kind === "comment" ? `the comment on ${p.issue}` : `the issue "${p.title}"`;

  if (p.status !== "pending")
    return act(`publication ${n} of task ${issue} was ${p.status} already${p.url ? `: ${p.url}` : ""}`, "nothing to do", {
      publication: p,
    });

  if (opts.approve !== undefined && opts.reject !== undefined)
    throw new LthError("approve or reject, not both", `lth work publish ${issue} ${n} --approve <hash> | --reject --file <why>`);

  if (opts.reject === "")
    throw new LthError("turning it down needs the user's reason", `lth work publish ${issue} ${n} --reject --file <why>`);

  if (opts.reject !== undefined) {
    const reason = readBody(opts.reject, "the reason").trim();

    writePublication(dir, { ...p, status: "refused", reason });
    appendEvent(dir, { event: "publication-refused", n: p.n, hash: p.hash });

    const sent = post(agent, cwd, dir, task, {
      kind: "publication",
      text: `The user turned down publication ${p.n}, ${what}: ${reason}`,
      publication: p.n,
    });

    return done({ publication: p.n, refused: reason, ...sent });
  }

  // Only a hash its preview gave here: the scanner and the second review ran in this checkout before the user's OK.
  const previewed = eventsOf(dir).some((e) => e.event === "publication-previewed" && e.n === p.n && e.hash === opts.approve);

  if (opts.approve !== undefined && (opts.approve !== p.hash || !previewed))
    return act(
      `that is not a hash the preview of publication ${n} gave in this checkout`,
      `show it to the user first: lth work publish ${issue} ${n}`,
    );

  // From the text the user sees, through the same checks as any publication, run here: the scanner, and
  // the second review on the preview.
  // A comment this publication posted before, whose record could not be written then: said again, not posted
  // twice. Only once an approval of it started: the same text posted earlier by anyone else is not it.
  const approving = eventsOf(dir).find((e) => e.event === "publication-approving" && e.n === p.n && e.hash === p.hash);
  const before =
    opts.approve !== undefined && p.kind === "comment" && approving
      ? publishedBefore(repoIdentity(cwd).id, "comment", p.hash, approving.at)
      : undefined;

  if (before) return published(agent, cwd, dir, task, p, what, { url: before.url, hash: p.hash, posted: false });

  if (opts.approve !== undefined) appendEvent(dir, { event: "publication-approving", n: p.n, hash: p.hash });

  // In a folder of its own, made now: nothing the task's session left in its folder is written through.
  const scratch = mkdtempSync(join(tmpdir(), "lth-publish-"));
  const body = join(scratch, "body.md");

  writeFileSync(body, p.text, { mode: 0o600, flag: "wx" });

  let r: Result;

  try {
    r =
      p.kind === "comment"
        ? publishComment(tracker(), p.issue!, body, opts.approve, cwd, home, ask, p.mentions ?? [])
        : publishIssue(
            tracker(),
            {
              title: p.title!,
              file: body,
              labels: p.labels ?? [],
              assignees: p.assignees ?? [],
              blockedBy: p.blockedBy ?? [],
              ...(p.parent === undefined ? {} : { parent: p.parent }),
            },
            opts.approve,
            cwd,
            home,
            ask,
          );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  // Not published, or stopped before its preview: its way out is here, never the command and file it ran with.
  const out = `preview it again: lth work publish ${issue} ${n}; or turn it down: lth work publish ${issue} ${n} --reject --file <why>`;

  if (opts.approve === undefined) {
    const hash = (r.data as { hash?: unknown } | undefined)?.hash;

    // A preview that stopped (a finding, a label gone): the task's session writes it again once it is turned down.
    if (typeof hash !== "string") return { ...r, hint: out };

    if (hash !== p.hash)
      return act(
        `publication ${n} would publish to another tracker or repo than its session asked for: its hash changed`,
        `turn it down with lth work publish ${issue} ${n} --reject --file <why>, and its session asks again`,
        r.data,
      );

    appendEvent(dir, { event: "publication-previewed", n: p.n, hash });

    return act(
      `${r.error ?? "preview"} (publication ${n} of task ${issue})`,
      `after the user's OK: lth work publish ${issue} ${n} --approve ${p.hash}; or turn it down: lth work publish ${issue} ${n} --reject --file <why>`,
      r.data,
    );
  }

  if (r.code !== 0) return { ...r, hint: out };

  return published(agent, cwd, dir, task, p, what, r.data as Record<string, unknown>);
}

/** Once published: its record, and the result sent to the task's session, even when the record cannot be written. */
function published(
  agent: AgentAdapter,
  cwd: string,
  dir: string,
  task: TaskState,
  p: Publication,
  what: string,
  data: Record<string, unknown>,
): Result {
  const url = String(data.url ?? "");
  const warnings = typeof data.warning === "string" ? [data.warning] : [];

  try {
    writePublication(dir, { ...p, status: "published", url });
    appendEvent(dir, { event: "publication-published", n: p.n, hash: p.hash, url });
  } catch (e) {
    // Published is published: approving it again finds it in the repo's event log and posts nothing.
    warnings.push(`published, but not recorded as publication ${p.n} (${e instanceof Error ? e.message : String(e)})`);
  }

  const sent = post(agent, cwd, dir, task, {
    kind: "publication",
    // An issue lth created before with the same title, labels and text: its preview said so, and nothing new was made.
    text:
      data.created === false
        ? `Publication ${p.n}, ${what}, already existed, created earlier by lth: ${url}; nothing new was created`
        : `Publication ${p.n}, ${what}, was published: ${url}`,
    publication: p.n,
    url,
  });

  return done({
    ...data,
    publication: p.n,
    ...sent,
    ...(warnings.length > 0 ? { warning: [...warnings, sent.warning].filter(Boolean).join(" ") } : {}),
  });
}
