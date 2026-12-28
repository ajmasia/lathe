/**
 * A stand-in for ClickUp's API on 127.0.0.1, as strict as the parts lathe uses. Its own process: the
 * tracker contract blocks the test's event loop while it waits for an answer. Each request names its
 * state file in the first segment of its path (the base URL a test gives lathe), so tests never share
 * state; the state is read and written on every request, and every request is logged in it.
 */
import { createServer } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";

interface Comment {
  id: string;
  comment_text: string;
  /** The member ids a rich comment tagged. */
  tagged?: number[];
  user: { id: number; username: string };
  date: string;
  reply_count?: number;
  replies?: Comment[];
}

interface Task {
  id: string;
  custom_id?: string;
  name: string;
  url: string;
  list: string;
  status: { status: string; type: string };
  creator: { id: number; username: string };
  tags: { name: string }[];
  assignees?: { id: number; username: string }[];
  /** Milliseconds, as text, as ClickUp answers it. */
  date_created?: string;
  markdown_description?: string;
  checklists?: { name: string; items: { name: string; resolved: boolean }[] }[];
  comments: Comment[];
  /** The tasks this one waits on, by raw id; ClickUp lists them, both ways, as `dependencies`. */
  dependsOn?: string[];
  /** Its parent's raw id. */
  parent?: string;
}

export interface ClickUpState {
  token: string;
  user: string;
  userId: number;
  workspace: string;
  lists: Record<
    string,
    { statuses: string[]; closed: string[]; space?: string; members?: { id: number; username: string; email?: string }[] }
  >;
  /** Each space's tags, lowercase as ClickUp keeps them. */
  spaces?: Record<string, { tags: string[] }>;
  tasks: Task[];
  requests: { method: string; path: string; auth?: string; body?: unknown }[];
  /** What a refused token is told, `Token invalid` by default. */
  authErr?: string;
  /** Leave `last_page` out of Get Tasks, which ClickUp documents but lathe must not depend on. */
  noLastPage?: boolean;
  /** Start each page of Get Tasks one task early, as when a task is created between two page requests. */
  shiftPages?: boolean;
  /** Answer every write with this status and no change, as a server that failed after or before taking it. */
  failWrites?: number;
}

const server = createServer((req, res) => {
  const chunks: Buffer[] = [];

  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    const url = new URL(req.url!, "http://127.0.0.1");
    const [, file, api, v2, ...rest] = url.pathname.split("/");
    const stateFile = decodeURIComponent(file!);
    const state = JSON.parse(readFileSync(stateFile, "utf8")) as ClickUpState;
    const text = Buffer.concat(chunks).toString("utf8");
    const body = text === "" ? undefined : (JSON.parse(text) as Record<string, unknown>);

    const send = (status: number, value: unknown) => {
      writeFileSync(stateFile, JSON.stringify(state));
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };

    state.requests.push({
      method: req.method!,
      path: `${rest.join("/")}${url.search}`,
      auth: req.headers.authorization,
      ...(body ? { body } : {}),
    });

    if (api !== "api" || v2 !== "v2") return send(404, { err: "Route not found", ECODE: "APP_001" });

    if (req.headers.authorization !== state.token) return send(401, { err: state.authErr ?? "Token invalid", ECODE: "OAUTH_025" });

    const [kind, id, sub] = rest;

    if (req.method !== "GET" && state.failWrites) return send(state.failWrites, { err: "Internal error", ECODE: "APP_500" });

    if (kind === "user" && req.method === "GET") return send(200, { user: { id: state.userId, username: state.user } });

    if (kind === "list" && sub === undefined && req.method === "GET") {
      const list = state.lists[id!];

      return list
        ? send(200, { id, statuses: list.statuses.map((s) => ({ status: s })), ...(list.space ? { space: { id: list.space } } : {}) })
        : send(404, { err: "List not found" });
    }

    if (kind === "list" && sub === "member" && req.method === "GET") {
      const list = state.lists[id!];

      return list ? send(200, { members: list.members ?? [] }) : send(404, { err: "List not found" });
    }

    const memberOf = (list: string, uid: unknown) => state.lists[list]?.members?.find((m) => m.id === uid);

    if (kind === "space" && sub === "tag" && req.method === "GET") {
      const space = state.spaces?.[id!];

      return space
        ? send(200, { tags: space.tags.map((name) => ({ name, tag_fg: "#000000", tag_bg: "#000000" })) })
        : send(404, { err: "Space not found" });
    }

    if (kind === "space" && sub === "tag" && req.method === "POST") {
      const space = state.spaces?.[id!];
      const tag = body?.tag as { name?: unknown; tag_fg?: unknown; tag_bg?: unknown } | undefined;

      if (!space) return send(404, { err: "Space not found" });

      if (![tag?.name, tag?.tag_fg, tag?.tag_bg].every((v) => typeof v === "string" && v !== ""))
        return send(400, { err: "Tag needs name, tag_fg and tag_bg" });

      space.tags.push(String(tag!.name).toLowerCase());

      return send(200, {});
    }

    if (kind === "list" && sub === "task" && req.method === "POST") {
      const list = state.lists[id!];

      if (!list) return send(404, { err: "List not found" });

      const fields = Object.keys(body ?? {});
      const stray = fields.filter((f) => !["name", "markdown_content", "description", "tags", "assignees"].includes(f));

      if (stray.length > 0) return send(400, { err: `Unexpected fields: ${stray.join(", ")}` });

      if (typeof body?.name !== "string" || body.name === "") return send(400, { err: "Task name invalid", ECODE: "INPUT_005" });

      const tags = (body.tags ?? []) as unknown[];

      if (!Array.isArray(tags) || tags.some((t) => typeof t !== "string")) return send(400, { err: "Tags must be strings" });

      const asked = (body?.assignees ?? []) as unknown[];

      if (!Array.isArray(asked) || asked.some((a) => typeof a !== "number" || !memberOf(id!, a)))
        return send(400, { err: "Assignees must be member ids" });

      const n = state.tasks.length + 1;
      const made: Task = {
        id: `86n${n}`,
        custom_id: `PD-${1000 + n}`,
        name: body.name,
        url: `https://app.clickup.com/t/86n${n}`,
        list: id!,
        status: { status: list.statuses[0]!, type: "open" },
        creator: { id: state.userId, username: state.user },
        // ClickUp keeps tags lowercase.
        tags: (tags as string[]).map((t) => ({ name: t.toLowerCase() })),
        date_created: String(Date.UTC(2026, 11, 16) + n * 1000),
        markdown_description: String(body.markdown_content ?? body.description ?? ""),
        comments: [],
        ...(asked.length > 0 ? { assignees: asked.map((a) => memberOf(id!, a)!).map(({ id, username }) => ({ id, username })) } : {}),
      };

      state.tasks.push(made);

      const shown: Partial<Task> = { ...made };

      delete shown.comments;
      delete shown.list;

      return send(200, { ...shown, list: { id: made.list } });
    }

    if (kind === "list" && sub === "task" && req.method === "GET") {
      if (!state.lists[id!]) return send(404, { err: "List not found" });

      const page = Number(url.searchParams.get("page") ?? "0");
      const closed = url.searchParams.get("include_closed") === "true";
      const tags = url.searchParams.getAll("tags[]");
      // ClickUp answers a task with any of the tags given.
      const all = state.tasks
        .filter((t) => t.list === id)
        .filter((t) => closed || t.status.type !== "closed")
        .filter((t) => tags.length === 0 || t.tags.some((g) => tags.includes(g.name)))
        .sort((a, b) => Number(b.date_created ?? 0) - Number(a.date_created ?? 0));
      const from = Math.max(0, page * 100 - (state.shiftPages ? page : 0));
      const slice = all.slice(from, from + 100).map((t) => {
        const shown: Partial<Task> = { ...t };

        delete shown.comments;
        delete shown.list;
        delete shown.markdown_description;

        return { ...shown, list: { id: t.list } };
      });

      return send(200, { tasks: slice, ...(state.noLastPage ? {} : { last_page: (page + 1) * 100 >= all.length }) });
    }

    if (kind === "comment" && sub === "reply" && req.method === "GET") {
      const parent = state.tasks.flatMap((t) => t.comments).find((c) => c.id === id);

      return parent ? send(200, { comments: parent.replies ?? [] }) : send(404, { err: "Comment not found" });
    }

    if (kind !== "task") return send(404, { err: "Route not found", ECODE: "APP_001" });

    const custom = url.searchParams.get("custom_task_ids") === "true";

    if (custom && url.searchParams.get("team_id") !== state.workspace) return send(401, { err: "Team not authorized", ECODE: "OAUTH_027" });

    const task = state.tasks.find((t) => (custom ? t.custom_id === id : t.id === id));

    if (!task) return send(404, { err: "Task not found, deleted", ECODE: "ITEM_013" });

    if (sub === undefined && req.method === "GET") {
      const shown: Partial<Task> = { ...task };
      const list = task.list;
      // Both sides, as ClickUp answers: what this task waits on and what waits on it.
      const dependencies = [
        ...(task.dependsOn ?? []).map((on) => ({ task_id: task.id, depends_on: on, type: 1 })),
        ...state.tasks.filter((x) => (x.dependsOn ?? []).includes(task.id)).map((x) => ({ task_id: x.id, depends_on: task.id, type: 1 })),
      ];
      const subtasks = url.searchParams.get("include_subtasks") === "true" ? state.tasks.filter((x) => x.parent === task.id) : undefined;

      delete shown.comments;
      delete shown.list;
      delete shown.dependsOn;
      delete shown.parent;

      Object.assign(shown, {
        dependencies,
        parent: task.parent ?? null,
        ...(subtasks ? { subtasks: subtasks.map((x) => ({ id: x.id, custom_id: x.custom_id, name: x.name, list: { id: x.list } })) } : {}),
      });

      const space = state.lists[list]?.space;

      return send(200, {
        ...shown,
        list: { id: list },
        ...(space ? { space: { id: space } } : {}),
        ...(url.searchParams.get("include_markdown_description") ? {} : { markdown_description: undefined }),
      });
    }

    if (sub === undefined && req.method === "PUT") {
      const fields = Object.keys(body ?? {});
      const stray = fields.filter((f) => !["status", "name", "markdown_content", "description", "assignees", "parent"].includes(f));

      // Update Task takes no tags: ClickUp ignores them, so the fake refuses them to catch it.
      if (stray.length > 0) return send(400, { err: `Unexpected fields: ${stray.join(", ")}` });

      if (body?.status !== undefined) {
        const status = String(body.status);
        const list = state.lists[task.list]!;

        if (!list.statuses.includes(status)) return send(400, { err: "Status does not exist", ECODE: "ITEM_114" });

        task.status = { status, type: list.closed.includes(status) ? "closed" : "custom" };
      }

      if (body?.assignees !== undefined) {
        const { add = [], rem = [] } = body.assignees as { add?: unknown[]; rem?: unknown[] };

        if ([...add, ...rem].some((a) => typeof a !== "number")) return send(400, { err: "Assignees must be numbers" });

        // ClickUp assigns only members of the task's list.
        const now = (task.assignees ?? []).filter((a) => !rem.includes(a.id));
        const added = add.map((a) => memberOf(task.list, a)).filter((m) => m !== undefined);

        task.assignees = [...now, ...added.filter((m) => !now.some((a) => a.id === m.id)).map(({ id, username }) => ({ id, username }))];
      }

      if (body?.name !== undefined) task.name = String(body.name);

      if (body?.parent !== undefined) {
        if (!state.tasks.some((x) => x.id === body.parent)) return send(400, { err: "Parent not found" });

        task.parent = String(body.parent);
      }

      if (body?.markdown_content !== undefined) task.markdown_description = String(body.markdown_content);

      return send(200, { id: task.id, custom_id: task.custom_id, url: task.url, name: task.name });
    }

    if (sub === "dependency" && req.method === "POST") {
      const on = String(body?.depends_on ?? "");

      if (!state.tasks.some((x) => x.id === on)) return send(400, { err: "Dependency not found" });

      task.dependsOn = [...new Set([...(task.dependsOn ?? []), on])];

      return send(200, {});
    }

    if (sub === "dependency" && req.method === "DELETE") {
      const on = url.searchParams.get("depends_on") ?? "";

      task.dependsOn = (task.dependsOn ?? []).filter((x) => x !== on);

      return send(200, {});
    }

    if (sub === "tag" && (req.method === "POST" || req.method === "DELETE")) {
      const name = decodeURIComponent(rest[3] ?? "");
      const space = state.spaces?.[state.lists[task.list]?.space ?? ""];

      if (req.method === "POST") {
        // A tag the space lacks would be created on the fly by ClickUp; lathe must never ask for one.
        if (!space?.tags.includes(name)) return send(400, { err: `Tag not in the space: ${name}` });

        if (!task.tags.some((g) => g.name === name)) task.tags.push({ name });
      } else {
        task.tags = task.tags.filter((g) => g.name !== name);
      }

      return send(200, {});
    }

    if (sub === "comment" && req.method === "GET") {
      const start = url.searchParams.get("start");
      const startId = url.searchParams.get("start_id");
      const older = task.comments
        .filter((c) => start === null || Number(c.date) < Number(start) || (c.date === start && c.id < startId!))
        .sort((a, b) => Number(b.date) - Number(a.date) || b.id.localeCompare(a.id));

      return send(200, {
        comments: older.slice(0, 25).map((c) => {
          const shown: Partial<Comment> = { ...c, reply_count: c.replies?.length ?? 0 };

          delete shown.replies;

          return shown;
        }),
      });
    }

    if (sub === "comment" && req.method === "POST") {
      const rich = body?.comment as { text?: string; type?: string; user?: { id?: unknown } }[] | undefined;

      if (rich !== undefined && (!Array.isArray(rich) || body?.comment_text !== undefined))
        return send(400, { err: "Send comment_text or comment, not both" });

      const tagged = (rich ?? []).filter((b) => b.type === "tag").map((b) => b.user?.id);

      if (tagged.some((u) => typeof u !== "number")) return send(400, { err: "A tag needs a user id" });

      const comment = {
        id: String(9_000_000 + task.comments.length),
        comment_text: rich
          ? rich.map((b) => (b.type === "tag" ? `@${memberOf(task.list, b.user?.id)?.username ?? "?"}` : (b.text ?? ""))).join("")
          : String(body?.comment_text ?? ""),
        ...(tagged.length > 0 ? { tagged: tagged as number[] } : {}),
        user: { id: state.userId, username: state.user },
        date: String(Date.UTC(2026, 11, 15) + task.comments.length * 1000),
      };

      task.comments.push(comment);

      return send(200, { id: comment.id, hist_id: "h", date: comment.date });
    }

    return send(404, { err: "Route not found", ECODE: "APP_001" });
  });
});

server.listen(0, "127.0.0.1", () => {
  const address = server.address();

  process.stdout.write(`${typeof address === "object" && address ? address.port : 0}\n`);
});
