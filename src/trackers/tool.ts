import { spawnSync } from "node:child_process";
import {
  checkIssue,
  checkRelations,
  checkPullRequest,
  checkPullRequestText,
  checkReviews,
  checkRuns,
  type Capabilities,
  type Forge,
  type IssueLine,
  type Operation,
  type Person,
  type Response,
  type Tracker,
} from "../contract.ts";
import { LthError } from "../output.ts";

/**
 * An external adapter on the tracker contract (ADR 0005): the executable `lth-tool-<name>` on PATH,
 * one JSON request on stdin and one JSON answer on stdout per operation. Only that process gets any
 * credential it needs; lathe passes none.
 */
export function toolTracker(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): Tracker & Forge & { contracts: Capabilities["contracts"] } {
  const command = `lth-tool-${name}`;
  let capabilities: Capabilities | undefined;

  const call = (op: Operation, args: Record<string, string> = {}): unknown => {
    const r = spawnSync(command, [], {
      env,
      input: JSON.stringify({ op, args }),
      encoding: "utf8",
      timeout: Number(env.LTH_TOOL_TIMEOUT_MS) || 30_000,
      maxBuffer: 256 * 1024 * 1024,
    });

    if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      throw new LthError(
        `${command} not found on PATH`,
        `install the adapter as an executable named ${command} on PATH, then run lth again`,
      );
    }

    if (r.error) throw new LthError(`${command} did not answer: ${r.error.message}`, `run ${command} by hand to see what is wrong`);

    let answer: Response;

    try {
      answer = JSON.parse(r.stdout) as Response;
    } catch {
      throw new LthError(
        `${command} answered something that is not the contract (not JSON)`,
        "fix the adapter: it must write one JSON answer on stdout",
      );
    }

    if (answer === null || typeof answer !== "object" || typeof answer.ok !== "boolean") {
      throw new LthError(
        `${command} answered something that is not the contract (no ok field)`,
        "fix the adapter: answer {ok, data} or {ok, error}",
      );
    }

    if (!answer.ok) {
      const error = String(answer.error);

      throw new LthError(
        `${command}: ${error}`,
        answer.notFound ? "check the id" : `see ${command}'s own documentation`,
        answer.notFound ? 3 : 1,
      );
    }

    return answer.data;
  };

  const outside = (what: string) =>
    new LthError(
      `${command} answered something that is not the contract (${what})`,
      `fix the adapter; lth tools test tool:${name} shows what it answers`,
    );

  const caps = () => {
    if (!capabilities) {
      const c = call("capabilities") as Partial<Capabilities> | null;

      if (typeof c?.name !== "string" || typeof c.readOnly !== "boolean" || !Array.isArray(c.contracts)) throw outside("capabilities");

      capabilities = c as Capabilities;
    }

    return capabilities;
  };

  return {
    name: `tool:${name}`,

    /** lathe cannot tell how an external tracker reads an `@login`: the preview lists them as if it notified. */
    textMentions: true,

    /** The contracts the adapter says it implements: a tracker-only one is never asked as a forge. */
    get contracts() {
      return caps().contracts;
    },

    get readOnly() {
      return caps().readOnly === true;
    },

    viewer() {
      const login = call("viewer");

      if (typeof login !== "string" || login === "") throw outside("viewer");

      return login;
    },

    fetchIssue(id) {
      try {
        return checkIssue(call("issue.fetch", { id }));
      } catch (e) {
        if (e instanceof LthError) throw e;

        throw outside(e instanceof Error ? e.message : String(e));
      }
    },

    /** Sent to the adapter even when it says it is read-only: `lth tools test` proves the adapter itself refuses. */
    comment(id, body, mentions = []) {
      let answer: unknown;

      try {
        answer = call("issue.comment", { id, body, ...(mentions.length > 0 ? { mentions: JSON.stringify(mentions) } : {}) });
      } catch (e) {
        // An adapter killed or silent after posting may have posted already.
        if (e instanceof LthError && /did not answer/.test(e.message)) {
          throw new LthError(e.message, `look at issue ${id} before running it again: ${command} may have posted it`, e.code);
        }

        throw e;
      }

      const url = (answer as { url?: unknown } | null)?.url;

      if (typeof url !== "string") throw outside("issue.comment");

      return { url };
    },

    /** An adapter that does not answer `repo.visibility` is treated as public. */
    visibility() {
      try {
        const v = call("repo.visibility");

        return v === "public" || v === "private" ? v : "unknown";
      } catch {
        return "unknown";
      }
    },

    setStatus(id, status) {
      call("issue.status", { id, status });
    },

    closeIssue(id) {
      const answer = call("issue.close", { id });

      if (answer !== "closed" && answer !== "already") throw outside("issue.close");

      return answer;
    },

    labels() {
      const answer = call("repo.labels");

      if (!Array.isArray(answer) || !answer.every((l) => typeof l === "string")) throw outside("repo.labels");

      return answer;
    },

    /** An adapter that does not know the operation answers its own error. */
    createLabel(name) {
      call("repo.label.create", { name });
    },

    /** Sent even when the adapter says it is read-only, as comment is: the adapter itself must refuse. */
    createIssue({ title, body, labels, assignees = [] }) {
      let answer: unknown;

      try {
        answer = call("issue.create", {
          title,
          body,
          labels: JSON.stringify(labels),
          ...(assignees.length > 0 ? { assignees: JSON.stringify(assignees) } : {}),
        });
      } catch (e) {
        if (e instanceof LthError && /did not answer/.test(e.message)) {
          throw new LthError(e.message, `look for the issue before running it again: ${command} may have created it`, e.code);
        }

        throw e;
      }

      const { id, url, assignees: got } = (answer ?? {}) as { id?: unknown; url?: unknown; assignees?: unknown };

      // The adapter answered after doing something: the issue may exist even if the answer is wrong.
      if (typeof id !== "string" || id === "" || typeof url !== "string") {
        const e = outside("issue.create");

        throw new LthError(e.message, `${e.hint}; ${command} may have created it: look for the issue before running it again`);
      }

      // Who the adapter says it assigned, when it says so in the contract's shape.
      const said = Array.isArray(got) && got.every((a) => typeof a === "string") ? { assignees: got as string[] } : {};

      return { id, url, ...(assignees.length > 0 ? said : {}) };
    },

    listIssues({ state, labels }) {
      const answer = call("issue.list", { state, labels: JSON.stringify(labels) });

      const ok = (i: unknown): i is IssueLine => {
        const l = i as Partial<IssueLine> | null;

        return (
          typeof l?.id === "string" &&
          typeof l.title === "string" &&
          (l.state === "open" || l.state === "closed") &&
          typeof l.author === "string" &&
          Array.isArray(l.labels) &&
          l.labels.every((x) => typeof x === "string")
        );
      };

      if (!Array.isArray(answer) || !answer.every(ok)) throw outside("issue.list");

      return answer.map(({ id, title, state, author, labels }) => ({ id, title, state, author, labels }));
    },

    editIssue(id, change) {
      const answer = call("issue.edit", {
        id,
        ...(change.title !== undefined ? { title: change.title } : {}),
        ...(change.body !== undefined ? { body: change.body } : {}),
      });
      const url = (answer as { url?: unknown } | null)?.url;

      if (typeof url !== "string") throw outside("issue.edit");

      return { url };
    },

    changeLabels(id, { add, remove }) {
      const answer = call("issue.labels", { id, add: JSON.stringify(add), remove: JSON.stringify(remove) });

      if (!Array.isArray(answer) || !answer.every((l) => typeof l === "string")) throw outside("issue.labels");

      return answer;
    },

    members() {
      const answer = call("repo.members");

      const ok = (p: unknown): p is Person => {
        const m = p as Partial<Person> | null;

        return (
          typeof m?.id === "string" &&
          m.id !== "" &&
          typeof m.name === "string" &&
          typeof m.label === "string" &&
          (m.email === undefined || typeof m.email === "string")
        );
      };

      if (!Array.isArray(answer) || !answer.every(ok)) throw outside("repo.members");

      return answer.map(({ id, name, email, label }) => ({ id, name, label, ...(email === undefined ? {} : { email }) }));
    },

    /** An adapter that does not know the operation, or answers neither true nor false, cannot tell. */
    canWrite(author) {
      try {
        const answer = call("repo.can-write", { author });

        return typeof answer === "boolean" ? answer : undefined;
      } catch {
        return undefined;
      }
    },

    assign(id, { add, remove }) {
      const answer = call("issue.assign", { id, add: JSON.stringify(add), remove: JSON.stringify(remove) });

      if (!Array.isArray(answer) || !answer.every((a) => typeof a === "string")) throw outside("issue.assign");

      return answer;
    },

    milestones() {
      const answer = call("repo.milestones");

      if (!Array.isArray(answer) || !answer.every((m) => typeof m === "string")) throw outside("repo.milestones");

      return answer;
    },

    setMilestone(id, milestone) {
      call("issue.milestone", { id, milestone: milestone ?? "" });
    },

    /** An adapter that does not implement relations answers its own error: lathe has no other way to record them. */
    relations(id) {
      try {
        return checkRelations(call("issue.relations", { id }));
      } catch (e) {
        if (e instanceof LthError) throw e;

        throw outside(e instanceof Error ? e.message : String(e));
      }
    },

    block(id, blocker, remove) {
      const answer = call("issue.block", { id, blocker, remove: String(remove) });

      if (answer !== "recorded" && answer !== "body") throw outside("issue.block");

      return answer;
    },

    setParent(id, parent) {
      call("issue.parent", { id, parent: parent ?? "" });
    },

    /** An adapter answers `null` when the branch has no pull request. */
    pullRequest(head) {
      const answer = call("pr.view", { head });

      if (answer === null) return undefined;

      try {
        return checkPullRequest(answer);
      } catch (e) {
        throw outside(e instanceof Error ? e.message : String(e));
      }
    },

    /** From `pr.view` too, whose title and body an adapter may leave out. */
    pullRequestText(head) {
      const answer = call("pr.view", { head });

      try {
        return checkPullRequestText(answer);
      } catch (e) {
        throw outside(e instanceof Error ? e.message : String(e));
      }
    },

    /** The JSON contract carries text only. */
    noAttachments: () => ({
      problem: `${command} takes no attachments`,
      hint: "tell the user: open the pull request by hand and add the screenshots there",
    }),

    /** The JSON contract has no operation to render a text. */
    renderMarkdown: () => undefined,

    /** An adapter that does not know the operation answers its own error: the hint says what it lacks. */
    editPullRequest(number, { title, body }) {
      try {
        call("pr.edit", { number, title, body });

        return {};
      } catch (e) {
        if (!(e instanceof LthError)) throw e;

        throw new LthError(
          e.message,
          `look at the pull request before running it again; ${command} needs the pr.edit operation to change one`,
          e.code,
        );
      }
    },

    createPullRequest({ title, body, head, base, draft, assignee }) {
      let answer: unknown;

      try {
        answer = call("pr.create", { title, body, head, base, draft: String(draft), assignee });
      } catch (e) {
        if (e instanceof LthError && /did not answer/.test(e.message)) {
          throw new LthError(
            e.message,
            `look for a pull request from ${head} before running it again: ${command} may have opened it`,
            e.code,
          );
        }

        throw e;
      }

      const { number, url, assigned } = (answer ?? {}) as { number?: unknown; url?: unknown; assigned?: unknown };

      if (typeof number !== "string" || typeof url !== "string") throw outside("pr.create");

      return { number, url, assigned: assigned !== false };
    },

    checks(sha) {
      try {
        return checkRuns(call("pr.checks", { sha }));
      } catch (e) {
        if (e instanceof LthError) throw e;

        throw outside(e instanceof Error ? e.message : String(e));
      }
    },

    /** An adapter that cannot say which checks are required answers `null`. */
    requiredChecks(base) {
      try {
        const answer = call("pr.required", { base });

        return Array.isArray(answer) && answer.every((c) => typeof c === "string") ? answer : undefined;
      } catch {
        return undefined;
      }
    },

    /** An adapter that cannot compare answers `null`, or does not know the operation. */
    compare(base, head) {
      try {
        const answer = call("pr.compare", { base, head }) as { baseSha?: unknown; behindBy?: unknown } | null;

        return typeof answer?.baseSha === "string" && Number.isInteger(answer.behindBy) && (answer.behindBy as number) >= 0
          ? { baseSha: answer.baseSha, behindBy: answer.behindBy as number }
          : undefined;
      } catch {
        return undefined;
      }
    },

    /** An adapter that cannot list them answers `null`, or does not know the operation: every lens is then needed. */
    changedFiles(base, head) {
      try {
        const answer = call("pr.files", { base, head });

        // A pull request changes at least one file: an empty list cannot say which (S8-2).
        return Array.isArray(answer) && answer.length > 0 && answer.every((f) => typeof f === "string") ? answer : undefined;
      } catch {
        return undefined;
      }
    },

    retarget(number, base) {
      call("pr.retarget", { number, base });
    },

    /** An adapter that cannot say answers `null`, or does not know the operation: CODEOWNERS and the setting still propose. */
    recentReviews() {
      try {
        return checkReviews(call("pr.reviews"));
      } catch {
        return undefined;
      }
    },

    requestReviewers(number, reviewers) {
      const answer = call("pr.reviewers", { number, reviewers: JSON.stringify(reviewers) });

      if (!Array.isArray(answer) || !answer.every((r) => typeof r === "string")) throw outside("pr.reviewers");

      return answer;
    },

    markReady(number) {
      call("pr.ready", { number });
    },

    rerunFailed(sha) {
      const answer = call("pr.rerun", { sha });

      if (!Number.isInteger(answer) || (answer as number) < 0) throw outside("pr.rerun");

      return answer as number;
    },
  };
}
