import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { Forge, IssueLine, Person, RawComment, RawIssue, Tracker } from "../contract.ts";
import { LthError, NotSupported } from "../output.ts";
import { criteriaOf } from "../task.ts";

export interface ClickUpOptions {
  /** The workspace (team) id: custom task ids are looked up in it. */
  workspace?: string;
  /** The list the repo's tasks live in: its statuses are the ones a step maps to. */
  list?: string;
  /** lathe's steps (`in-progress`, `done`) to the list's status names. */
  statuses: Record<string, string>;
  env?: NodeJS.ProcessEnv;
}

/** A check `lth tools test` runs on top of the contract's. */
export interface SelfCheck {
  name: string;
  ok: boolean;
  detail: string;
}

const API = "https://api.clickup.com/api/v2";
const HELPER = join(import.meta.dirname, "clickup-http.ts");
const PAGE = 25;
/** Get Tasks answers at most 100 tasks a page. */
const TASKS_PAGE = 100;

/** Where the token lives: in the user's config folder, never in a repo; the read hook denies it to the agent. */
export const tokenFile = (env: NodeJS.ProcessEnv) => {
  const config = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(env.HOME ?? "", ".config");

  return join(config, "lathe", "clickup-token");
};

/**
 * The API's address: ClickUp's own, or, for tests, one on this machine. Any other host is refused; and
 * with an address of its own the user's token is never read (`readToken`), so nothing the agent points
 * lathe at can receive it.
 */
export function apiBase(env: NodeJS.ProcessEnv): string {
  const given = env.LTH_CLICKUP_API;

  if (given === undefined || given === "") return API;

  let url: URL;

  try {
    url = new URL(given);
  } catch {
    throw new LthError("LTH_CLICKUP_API is not a URL", "unset it: only tests point lathe at another ClickUp");
  }

  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    throw new LthError("LTH_CLICKUP_API may only point at this machine", "unset it: only tests point lathe at another ClickUp");
  }

  return given;
}

/**
 * The token to send. Against ClickUp's own API, the user's, from its file. Against a test server
 * (`LTH_CLICKUP_API`), only the test's own `LTH_CLICKUP_TEST_TOKEN`: the file is never read then, or an
 * agent could start a listener on loopback and point lathe at it to receive the user's token.
 */
export function readToken(env: NodeJS.ProcessEnv): string {
  if (apiBase(env) !== API) {
    const test = env.LTH_CLICKUP_TEST_TOKEN ?? "";

    if (test === "")
      throw new LthError("LTH_CLICKUP_API is set without LTH_CLICKUP_TEST_TOKEN", "unset LTH_CLICKUP_API: only tests set it");

    return test;
  }

  const file = tokenFile(env);
  const hint = `put your ClickUp personal token in ${file}, readable only by you (chmod 600), then run lth again`;

  if (!existsSync(file)) throw new LthError("no ClickUp token", hint);

  if ((statSync(file).mode & 0o077) !== 0)
    throw new LthError(`${file} can be read by other users`, `chmod 600 ${file}, then run lth again`);

  const token = readFileSync(file, "utf8").trim();

  // A control character would make the request fail with an error that quotes the header, token and all.
  if (token === "" || /[\s\p{Cc}]/u.test(token)) throw new LthError(`${file} does not hold a token`, hint);

  return token;
}

const UNKNOWN = "unknown";

/**
 * A ClickUp user as lathe tells people apart: the display name, which any member may copy, with the
 * numeric id, which is theirs alone; without an id, nobody (never the user).
 */
const who = (u: unknown): string => {
  const { id, username } = (u ?? {}) as { id?: unknown; username?: unknown };

  if ((typeof id !== "number" && typeof id !== "string") || String(id) === "") return UNKNOWN;

  return `${String(username ?? "").trim() || "user"} [${String(id)}]`;
};

const asComment = (c: Record<string, unknown>): RawComment => ({
  id: String(c.id),
  author: who(c.user),
  body: String(c.comment_text ?? ""),
  createdAt: new Date(Number(c.date)).toISOString(),
});

/** Comment ids are numbers in text: a shorter one is smaller. */
const idOrder = (a: string, b: string) => a.length - b.length || a.localeCompare(b);

/** A task id as ClickUp knows it, its own (`86c1ab2cd`) or the workspace's custom one (`PD-81175`). */
const CUSTOM = /^[A-Za-z][A-Za-z0-9]*-\d+$/;

/**
 * ClickUp on the tracker contract, through its API with the user's personal token. It is a tracker
 * only: code lives in a forge (GitHub), and it has no milestones. Tasks are created and listed in the
 * repo's list; labels are the tags of that list's space.
 */
export function clickupTracker({
  workspace,
  list,
  statuses,
  env = process.env,
}: ClickUpOptions): Tracker & Forge & { selfCheck(): SelfCheck[] } {
  const base = apiBase(env);
  let token: string | undefined;
  let viewer: string | undefined;

  const call = (method: string, path: string, body?: unknown, write = false): unknown => {
    token ??= readToken(env);

    const r = spawnSync(process.execPath, [HELPER], {
      input: JSON.stringify({ token, base, method, path, body }),
      encoding: "utf8",
      timeout: Number(env.LTH_TOOL_TIMEOUT_MS) || 30_000,
      maxBuffer: 256 * 1024 * 1024,
      env: { PATH: env.PATH, ...(env.TMPDIR ? { TMPDIR: env.TMPDIR } : {}) },
    });
    const maybe = write ? "; look at the task before running it again: ClickUp may have taken it" : "";

    if (r.error || r.status !== 0) {
      const why = r.error ? r.error.message : (r.stderr.trim().split("\n").at(-1) ?? `exit ${r.status}`);

      throw new LthError(`ClickUp did not answer: ${why}`, `check the network, then run lth again${maybe}`);
    }

    const answer = JSON.parse(r.stdout) as { status?: number; body?: unknown; error?: string };

    if (answer.error !== undefined)
      throw new LthError(`ClickUp did not answer: ${answer.error}`, `check the network, then run lth again${maybe}`);

    const status = answer.status!;
    const err = (answer.body as { err?: unknown; ECODE?: unknown } | null)?.err;
    const said = typeof err === "string" ? err.slice(0, 200) : `HTTP ${status}`;

    // A 401 is about the token, even when its text says "not found" (a revoked token). "Team not
    // authorized" may also answer a custom id that does not exist: both causes are named, to act on.
    if (status === 401 && /team not authorized/i.test(String(err ?? ""))) {
      throw new LthError(
        `ClickUp says the token cannot see this task or workspace: ${said}`,
        "check the task's id first, then clickup.workspace and that your user is in it",
        3,
      );
    }

    if (status === 401)
      throw new LthError(`ClickUp refused the token: ${said}`, `check the token in ${tokenFile(env)}, then run lth again`);

    // Only a read is about a missing task: a write refused as "does not exist" (a status the list lacks) is not.
    if (status === 404 || (method === "GET" && /not found|does not exist/i.test(String(err ?? ""))))
      throw new LthError(`not found on ClickUp: ${said}`, "check the id", 3);

    if (status >= 400) throw new LthError(`ClickUp refused it: ${said}`, `check the task and the repo's ClickUp settings${maybe}`);

    return answer.body;
  };

  /** The path of a task, asking by its custom id in the workspace when it is one. */
  const task = (id: string, rest = "") => {
    if (!/^[A-Za-z0-9-]+$/.test(id))
      throw new LthError(`not a ClickUp task id: ${id}`, "give the task's id, such as PD-81175 or 86c1ab2cd");

    if (!CUSTOM.test(id)) return `task/${id}${rest}`;

    if (!workspace) throw new LthError(`${id} is a custom id and the repo names no workspace`, "lth config set clickup.workspace <id>");

    return `task/${id}${rest}?custom_task_ids=true&team_id=${encodeURIComponent(workspace)}`;
  };

  /**
   * A name as one segment of the API's path. `.` and `..` are refused: the request's URL would resolve
   * them, so removing a tag named `..` would become a request on the task itself.
   */
  const segment = (name: string) => {
    if (name === "." || name === "..") throw new LthError(`not a ClickUp name: ${name}`, "use a tag or list with another name");

    return encodeURIComponent(name);
  };

  /** A member's id as ClickUp takes it, a number. */
  const userId = (id: string) => {
    if (!/^\d+$/.test(id)) throw new LthError(`not a ClickUp user id: ${id}`, "give a member of the repo's list");

    return Number(id);
  };

  const withQuery = (path: string, query: string) => `${path}${path.includes("?") ? "&" : "?"}${query}`;

  const rawTask = (id: string) => {
    try {
      return call("GET", withQuery(task(id), "include_markdown_description=true")) as Record<string, unknown>;
    } catch (e) {
      if (e instanceof LthError && e.code === 3 && e.message.startsWith("not found on ClickUp"))
        throw new LthError(`task ${id} not found on ClickUp`, "check the id and the repo's workspace", 3);

      throw e;
    }
  };

  const closedStatus = (t: Record<string, unknown>) => {
    const s = t.status as { status?: unknown; type?: unknown } | undefined;

    return s?.type === "closed" || s?.type === "done";
  };

  /** Every comment, oldest first: ClickUp answers the newest 25 and pages back from the oldest of them. */
  const comments = (id: string): RawComment[] => {
    const seen = new Map<string, RawComment>();
    let from: { date: string; id: string } | undefined;

    for (let n = 0; n < 1000; n++) {
      const path = from ? withQuery(task(id, "/comment"), `start=${from.date}&start_id=${from.id}`) : task(id, "/comment");
      const page = (call("GET", path) as { comments?: Record<string, unknown>[] }).comments ?? [];
      const got = page.filter((c) => !seen.has(String(c.id)));

      for (const c of got) {
        seen.set(String(c.id), asComment(c));

        // Replies live in the comment's thread, read apart: an agreement may be one of them.
        if (Number(c.reply_count) > 0) {
          const replies =
            (call("GET", `comment/${segment(String(c.id))}/reply`) as { comments?: Record<string, unknown>[] }).comments ?? [];

          for (const r of replies) seen.set(String(r.id), asComment(r));
        }
      }

      // A short page is the last; a page of comments already seen would page forever.
      if (page.length < PAGE || got.length === 0) break;

      const oldest = page.reduce((a, b) =>
        Number(a.date) < Number(b.date) || (a.date === b.date && idOrder(String(a.id), String(b.id)) < 0) ? a : b,
      );

      from = { date: String(oldest.date), id: String(oldest.id) };
    }

    return [...seen.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  };

  const step = (name: string) => {
    const status = statuses[name];

    if (!status) {
      throw new LthError(
        `the step ${name} is not mapped to a status of the ClickUp list, so the task was not moved`,
        `map it: lth config set clickup.statuses.${name} "<status of the list>"`,
        3,
      );
    }

    return status;
  };

  const theList = () => {
    if (!list) throw new LthError("the repo names no ClickUp list", "lth config set clickup.list <id>");

    return list;
  };

  let space: string | undefined;
  let tags: string[] | undefined;

  /** The space the repo's list is in: ClickUp keeps tags per space. */
  const theSpace = () => {
    if (space !== undefined) return space;

    const id = (call("GET", `list/${segment(theList())}`) as { space?: { id?: unknown } }).space?.id;

    if (id === undefined || id === null || String(id) === "")
      throw new LthError("ClickUp did not say which space the repo's list is in", "check clickup.list");

    space = String(id);

    return space;
  };

  const spaceTags = () => {
    tags ??= ((call("GET", `space/${segment(theSpace())}/tag`) as { tags?: { name?: unknown }[] }).tags ?? []).map((g) => String(g.name));

    return tags;
  };

  const tagsOf = (t: Record<string, unknown>) => ((t.tags as { name?: unknown }[] | undefined) ?? []).map((g) => String(g.name));

  const notForge = () => {
    throw new LthError("ClickUp is a tracker, not a forge", "set the repo's forge: lth config set forge github");
  };

  /** Refuses a task outside the repo's list, when the repo names one. */
  const inTheList = (t: Record<string, unknown>, id: string) => {
    if (list !== undefined && String((t.list as { id?: unknown } | undefined)?.id ?? "") !== list)
      throw new LthError(`${id} is not in the repo's ClickUp list`, "name a task of the repo's list", 3);
  };

  const later = (what: string) => () => {
    throw new NotSupported("clickup", what);
  };

  return {
    name: "clickup",
    readOnly: false,
    textMentions: false,

    viewer() {
      viewer ??= who((call("GET", "user") as { user?: unknown }).user);

      if (viewer === UNKNOWN) viewer = "";

      if (viewer === "") throw new LthError("ClickUp did not say who the token belongs to", `check the token in ${tokenFile(env)}`);

      return viewer;
    },

    fetchIssue(id) {
      const t = rawTask(id);
      const description = String(t.markdown_description ?? t.description ?? "");
      const issue: RawIssue = {
        id: String(t.custom_id ?? t.id),
        title: String(t.name ?? ""),
        url: String(t.url ?? ""),
        state: closedStatus(t) ? "closed" : "open",
        author: who(t.creator),
        body: withChecklists(description, t.checklists),
        labels: tagsOf(t),
        comments: comments(id),
      };

      return issue;
    },

    /**
     * Plain text, as ClickUp shows `comment_text`: an `@name` in it notifies nobody. A mention is a tag
     * of the member's id, before the text, sent as ClickUp's rich comment.
     */
    comment(id, body, mentions = []) {
      const url = String(rawTask(id).url ?? "");
      const rich = [...mentions.flatMap((m) => [{ type: "tag", user: { id: userId(m) } }, { text: " " }]), { text: `\n${body}` }];

      call(
        "POST",
        task(id, "/comment"),
        mentions.length > 0 ? { comment: rich, notify_all: false } : { comment_text: body, notify_all: false },
        true,
      );

      return { url };
    },

    /** A workspace holds the whole company and its guests, and a task can be shared by a public link: lathe cannot tell who reads it. */
    visibility() {
      return "unknown";
    },

    /** An empty step clears nothing: a ClickUp task always has a status. */
    setStatus(id, name) {
      if (name === "") return;

      call("PUT", task(id), { status: step(name) }, true);
    },

    closeIssue(id) {
      const done = step("done");
      const t = rawTask(id);
      const now = String((t.status as { status?: unknown } | undefined)?.status ?? "");

      if (closedStatus(t) || now.toLowerCase() === done.toLowerCase()) return "already";

      call("PUT", task(id), { status: done }, true);

      return "closed";
    },

    labels: () => [...spaceTags()],

    /** ClickUp takes no tag without its two colours: a neutral pair, the user's to change. */
    createLabel(name) {
      call("POST", `space/${segment(theSpace())}/tag`, { tag: { name, tag_fg: "#ffffff", tag_bg: "#6b7280" } }, true);
      tags = undefined;
    },

    /** In the repo's list, with the description as Markdown; the id is the custom one when the workspace has them. */
    createIssue({ title, body, labels, assignees = [] }) {
      const asked = {
        name: title,
        markdown_content: body,
        tags: labels,
        ...(assignees.length > 0 ? { assignees: assignees.map(userId) } : {}),
      };
      const t = call("POST", `list/${segment(theList())}/task`, asked, true) as Record<string, unknown>;
      const id = String(t.custom_id ?? t.id ?? "");

      if (id === "")
        throw new LthError("ClickUp created the task but did not say its id", "look for it in the list before creating it again");

      const assigned = ((t.assignees as { id?: unknown }[] | undefined) ?? []).map((a) => String(a.id));

      return { id, url: String(t.url ?? ""), labels: tagsOf(t), ...(assignees.length > 0 ? { assignees: assigned } : {}) };
    },

    /**
     * The list's tasks, newest first, every page. ClickUp answers a task with any of the tags asked and
     * hides closed tasks unless asked: both are narrowed here to the contract's every tag and state.
     */
    listIssues({ state, labels }) {
      const query = [
        ...(state === "open" ? [] : ["include_closed=true"]),
        ...labels.map((l) => `tags[]=${encodeURIComponent(l)}`),
        "order_by=created",
      ];
      // By id: a task created while the pages are read pushes one onto the next page, seen twice.
      const lines = new Map<string, { line: IssueLine; created: number }>();

      for (let page = 0; page < 1000; page++) {
        const answer = call("GET", `list/${segment(theList())}/task?${[`page=${page}`, ...query].join("&")}`) as {
          tasks?: Record<string, unknown>[];
          last_page?: unknown;
        };
        const got = answer.tasks ?? [];

        for (const t of got) {
          lines.set(String(t.custom_id ?? t.id), {
            line: {
              id: String(t.custom_id ?? t.id),
              title: String(t.name ?? ""),
              state: closedStatus(t) ? "closed" : "open",
              author: who(t.creator),
              labels: tagsOf(t),
            },
            created: Number(t.date_created ?? 0),
          });
        }

        // A short page is the last too: an answer without last_page must not stop at the first page.
        if (answer.last_page === true || got.length < TASKS_PAGE) break;
      }

      const want = labels.map((l) => l.toLowerCase());

      return [...lines.values()]
        .filter(({ line }) => state === "all" || line.state === state)
        .filter(({ line }) => want.every((w) => line.labels.some((g) => g.toLowerCase() === w)))
        .sort((a, b) => b.created - a.created)
        .map(({ line }) => line);
    },

    editIssue(id, { title, body }) {
      const change = { ...(title === undefined ? {} : { name: title }), ...(body === undefined ? {} : { markdown_content: body }) };
      const t = call("PUT", task(id), change, true) as Record<string, unknown> | null;

      return { url: String(t?.url ?? rawTask(id).url ?? "") };
    },

    /** One call per tag (Update Task takes none), only on a task of the repo's space, then its tags as they are after. */
    changeLabels(id, { add, remove }) {
      // Tags are checked against the repo's space; on a task elsewhere ClickUp would create one that space lacks.
      const its = String((rawTask(id).space as { id?: unknown } | undefined)?.id ?? "");

      if (its !== theSpace())
        throw new LthError(`${id} is not in the repo's ClickUp space`, "tag it in ClickUp, or in the repo whose list holds it", 3);

      for (const tag of add) call("POST", task(id, `/tag/${segment(tag)}`), undefined, true);

      for (const tag of remove) call("DELETE", task(id, `/tag/${segment(tag)}`), undefined, true);

      return tagsOf(rawTask(id));
    },

    /** The members of the repo's list: the people who can see its tasks. */
    members() {
      const all = (call("GET", `list/${segment(theList())}/member`) as { members?: Record<string, unknown>[] }).members ?? [];

      return all
        .filter((m) => who(m) !== UNKNOWN)
        .map((m): Person => ({
          id: String(m.id),
          name: String(m.username ?? "").trim() || "user",
          ...(typeof m.email === "string" && m.email !== "" ? { email: m.email } : {}),
          label: who(m),
        }));
    },

    /** ClickUp knows who sees its tasks, not who can write to the repo. */
    canWrite: () => undefined,

    assign(id, { add, remove }) {
      call("PUT", task(id), { assignees: { add: add.map(userId), rem: remove.map(userId) } }, true);

      return ((rawTask(id).assignees as { id?: unknown }[] | undefined) ?? []).map((a) => String(a.id));
    },

    milestones: later("milestones"),
    setMilestone: later("milestones"),

    /** The task's dependencies it waits on, its parent and its subtasks, each by the id lathe gives tasks. */
    relations(id) {
      const t = call("GET", withQuery(task(id), "include_subtasks=true")) as Record<string, unknown>;

      // A task elsewhere has no relations here: it is refused, as recording one with it is.
      inTheList(t, id);

      const self = String(t.id);
      const waitsOn = ((t.dependencies as { task_id?: unknown; depends_on?: unknown }[] | undefined) ?? [])
        .filter((d) => String(d.task_id) === self)
        .map((d) => String(d.depends_on));
      // Only tasks of the repo's list, as only issues of the repo on GitHub: one elsewhere, or one the token cannot see, is left out.
      const ours = (x: Record<string, unknown> | undefined): x is Record<string, unknown> =>
        x !== undefined && (list === undefined || String((x.list as { id?: unknown } | undefined)?.id ?? "") === list);

      const shown = (raw: string) => {
        try {
          return call("GET", task(raw)) as Record<string, unknown>;
        } catch (e) {
          if (e instanceof LthError && e.code === 3) return undefined;

          throw e;
        }
      };

      const idOf = (x: Record<string, unknown>) => String(x.custom_id ?? x.id);
      const blockers = [...new Set(waitsOn)]
        .map(shown)
        .filter(ours)
        .map((b) => ({ id: idOf(b), state: closedStatus(b) ? ("closed" as const) : ("open" as const) }));
      const up = typeof t.parent === "string" && t.parent !== "" ? shown(t.parent) : undefined;
      const parent = ours(up) ? idOf(up) : null;
      const children = ((t.subtasks as Record<string, unknown>[] | undefined) ?? []).filter(ours).map(idOf);

      return { blockers, parent, children };
    },

    /** A dependency: the task waits on the blocker. */
    block(id, blocker, remove) {
      const t = rawTask(id);
      const b = rawTask(blocker);
      const by = String(b.id);

      // One recorded elsewhere would never be shown or stop a start: refused, as relations leave it out.
      if (!remove) inTheList(b, blocker);

      if (by === String(t.id)) throw new LthError(`${id} cannot block itself`, "name another task", 3);

      const has = ((t.dependencies as { task_id?: unknown; depends_on?: unknown }[] | undefined) ?? []).some(
        (d) => String(d.task_id) === String(t.id) && String(d.depends_on) === by,
      );

      if (has === !remove) return "recorded";

      // By raw ids on both sides: ClickUp does not say whether custom_task_ids reaches the ids in the body or query.
      const path = `task/${encodeURIComponent(String(t.id))}/dependency`;

      if (remove) call("DELETE", `${path}?depends_on=${encodeURIComponent(by)}`, undefined, true);
      else call("POST", path, { depends_on: by }, true);

      return "recorded";
    },

    /** A subtask of the parent; ClickUp cannot make a subtask a task again through its API. */
    setParent(id, parent) {
      const t = rawTask(id);

      if (parent === null) {
        if (typeof t.parent === "string" && t.parent !== "") throw new NotSupported("clickup", "make a subtask a task again");

        return;
      }

      const up = rawTask(parent);
      const p = String(up.id);

      inTheList(up, parent);

      if (p === String(t.id)) throw new LthError(`${id} cannot be its own parent`, "name another task", 3);

      if (t.parent !== p) call("PUT", task(id), { parent: p }, true);
    },

    pullRequest: notForge,
    pullRequestText: notForge,
    createPullRequest: notForge,
    editPullRequest: notForge,
    checks: notForge,
    requiredChecks: notForge,
    compare: notForge,
    changedFiles: notForge,
    rerunFailed: notForge,
    retarget: notForge,
    recentReviews: notForge,
    requestReviewers: notForge,
    markReady: notForge,
    noAttachments: notForge,
    renderMarkdown: notForge,

    /** The list's statuses against the repo's map: a step mapped to a status the list lacks would fail later. */
    selfCheck() {
      if (!list) return [{ name: "the list's statuses", ok: false, detail: "the repo names no list: lth config set clickup.list <id>" }];

      const have = ((call("GET", `list/${segment(list)}`) as { statuses?: { status?: unknown }[] }).statuses ?? []).map((s) =>
        String(s.status).toLowerCase(),
      );
      const missing = Object.entries(statuses).filter(([, s]) => !have.includes(s.toLowerCase()));

      return [
        {
          name: "the list's statuses",
          ok: missing.length === 0 && Object.keys(statuses).length > 0,
          detail:
            Object.keys(statuses).length === 0
              ? "no step is mapped: lth config set clickup.statuses.in-progress <status>, and done"
              : missing.length > 0
                ? `not in the list: ${missing.map(([k, s]) => `${k} → ${s}`).join(", ")} (it has: ${have.join(", ")})`
                : `${Object.keys(statuses).length} steps mapped to the list's statuses`,
        },
      ];
    },
  };
}

/**
 * The description, with the task's checklists as its criteria when it has none of its own: under its
 * own criteria heading when it has an empty one (`criteriaOf` reads the first), else under a new one.
 */
function withChecklists(description: string, checklists: unknown): string {
  if (criteriaOf(description).length > 0) return description;

  const items = ((checklists as { items?: { name?: unknown; resolved?: unknown }[] }[] | undefined) ?? []).flatMap((c) => c.items ?? []);

  if (items.length === 0) return description;

  // One line each: a name with line breaks would add criteria or headings of its own.
  const lines = items.map(
    (i) =>
      `- [${i.resolved === true ? "x" : " "}] ${String(i.name ?? "")
        .replace(/\s+/g, " ")
        .trim()}`,
  );
  const section = `From the task's checklists.\n\n${lines.join("\n")}\n`;
  const all = description.split(/\r?\n/);
  const at = all.findIndex((l) => /^##\s+criteri(a|os)\s*$/i.test(l.trim()));

  if (at >= 0) return [...all.slice(0, at + 1), "", section, ...all.slice(at + 1)].join("\n");

  return `${description.trimEnd()}${description.trim() === "" ? "" : "\n\n"}## Criteria\n\n${section}`;
}
