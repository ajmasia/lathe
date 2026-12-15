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
  markdown_description?: string;
  checklists?: { name: string; items: { name: string; resolved: boolean }[] }[];
  comments: Comment[];
}

export interface ClickUpState {
  token: string;
  user: string;
  userId: number;
  workspace: string;
  lists: Record<string, { statuses: string[]; closed: string[] }>;
  tasks: Task[];
  requests: { method: string; path: string; auth?: string; body?: unknown }[];
  /** What a refused token is told, `Token invalid` by default. */
  authErr?: string;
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

    if (kind === "list" && req.method === "GET") {
      const list = state.lists[id!];

      return list ? send(200, { id, statuses: list.statuses.map((s) => ({ status: s })) }) : send(404, { err: "List not found" });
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

      delete shown.comments;
      delete shown.list;

      return send(200, {
        ...shown,
        list: { id: list },
        ...(url.searchParams.get("include_markdown_description") ? {} : { markdown_description: undefined }),
      });
    }

    if (sub === undefined && req.method === "PUT") {
      const status = String(body?.status ?? "");
      const list = state.lists[task.list]!;

      if (!list.statuses.includes(status)) return send(400, { err: "Status does not exist", ECODE: "ITEM_114" });

      task.status = { status, type: list.closed.includes(status) ? "closed" : "custom" };

      return send(200, { id: task.id });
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
      const comment = {
        id: String(9_000_000 + task.comments.length),
        comment_text: String(body?.comment_text ?? ""),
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
