/**
 * `lth check` (ADR 0038): walks a flow in the task's running app, in a headless Chromium that reaches this machine
 * only, and records what it did, its screenshots, the console's errors and the requests that failed.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { INSTALL, INSTALL_BROWSER, LOCAL_PROXY, NO_CHROMIUM } from "./capture.ts";
import type { Plan, Walk } from "./check-browser.ts";
import { inWords, readFlow, underUrl, type Flow, type Step } from "./check-flow.ts";
import { checksFolder, keepRecord, oneLine, type FlowRecord } from "./check-record.ts";
import { currentTask } from "./deliver-push.ts";
import { checkoutOf } from "./env.ts";
import { Environment, why, type Ran } from "./env-settings.ts";
import { git } from "./git.ts";
import { config } from "./inspect.ts";
import { act, done, type Result } from "./output.ts";
import { onPath } from "./paths.ts";
import { quoted } from "./publish.ts";
import { isPng } from "./screenshots.ts";
import { appendEvent, type TaskState } from "./task.ts";

const BROWSER = join(import.meta.dirname, "check-browser.ts");

/** How long a whole flow may take, and how long the browser then has to close before it is stopped. */
const WALK_MS = 5 * 60_000;
const CLOSE_MS = 10_000;

const PACKAGES = ["playwright", "@playwright/test", "playwright-core"];

/** Why a flow is not run, as the evidence says it, and what to do about it. */
interface NotRun {
  reason: string;
  hint: string;
}

/** Where the task's own app answers, or why the flow has none to walk. */
function appOf(env: Environment, task: TaskState): { url: string } | NotRun {
  const raw = config(env.checkout, "env.url");
  const ownPort = typeof raw === "string" && raw.includes("{port}");

  if (typeof raw !== "string" || raw.trim() === "")
    return { reason: "the repo has no env.url", hint: "set it from the main checkout: lth config set env.url <url>" };

  // Without a port of its own, what answers there is another checkout's app.
  if (task.worktree !== undefined && !ownPort)
    return {
      reason: "worktree",
      hint: "the task's worktree has no app of its own: from the main checkout, put {port} in env.url (and start env.up on it) and set worktree.port_base",
    };

  if (ownPort && task.port === undefined)
    return {
      reason: "env.url uses {port}, and the task has none yet",
      hint: `bring its app up first: lth env up ${task.issue} gives it a port when worktree.port_base is set`,
    };

  return { url: env.url().url! };
}

/** The folder of the package the `playwright` on PATH belongs to, or why its flows cannot be walked. */
function playwrightPackage(): { folder: string } | NotRun {
  const command = onPath("playwright");

  if (command === undefined) return { reason: "Playwright is not on PATH", hint: `install it: ${INSTALL}` };

  for (let dir = dirname(realpathSync(command)); ; dir = dirname(dir)) {
    const file = join(dir, "package.json");

    if (existsSync(file)) {
      try {
        if (PACKAGES.includes((JSON.parse(readFileSync(file, "utf8")) as { name: string }).name)) return { folder: dir };
      } catch {
        // Not a package that can be read: not Playwright's.
      }
    }

    if (dir === dirname(dir))
      return { reason: "the playwright on PATH is not in its package, so it cannot be loaded", hint: `install it with npm: ${INSTALL}` };
  }
}

/** `lth check <issue> --flow <file>`: a flow walked before takes the new record. */
export function checkFlow(issue: string, file: string, cwd: string): Result {
  const flow = readFlow(file, cwd);
  const { dir, task } = currentTask(cwd, issue);
  const env = new Environment(dir, checkoutOf(cwd, task), task);
  const app = appOf(env, task);
  // Refused here, before anything is run or recorded: a page of another app on this machine.
  const steps = "url" in app ? underUrl(flow.steps, app.url) : flow.steps;
  const browser = "url" in app ? playwrightPackage() : app;

  // A walk's own folder, which takes the earlier one's place whole once it is over.
  const folder = join(checksFolder(dir), `.${flow.name}.${process.pid}`);

  mkdirSync(folder, { recursive: true, mode: 0o700 });

  try {
    const base = {
      flow: flow.name,
      head: git(env.checkout, "rev-parse", "HEAD").out,
      uncommitted: git(env.checkout, "status", "--porcelain").out !== "",
      at: new Date().toISOString(),
    };

    if (!("url" in app) || "reason" in browser) return notRun(dir, base, flow, folder, browser as NotRun);

    const { walked, ran } = walk(env, { playwright: browser.folder, steps, folder });

    if (walked?.noBrowser !== undefined || !walked) {
      const said = walked?.noBrowser ?? oneLine(ran.output);

      return notRun(
        dir,
        base,
        flow,
        folder,
        NO_CHROMIUM.test(said)
          ? { reason: "Playwright has no Chromium on this machine", hint: `install it: ${INSTALL_BROWSER}` }
          : { reason: `the browser did not start: ${said || why(ran)}`, hint: "fix what it says, then run lth check again" },
      );
    }

    const record = recordOf(base, flow, app.url, folder, walked);
    const kept = keepRecord(dir, record, folder);

    appendEvent(dir, { event: "check", flow: flow.name, result: record.result });

    if (record.result === "passed") return done({ ...record, folder: kept });

    return act(
      `the flow ${flow.name} failed at step ${record.steps.findIndex((s) => s.did === "failed") + 1}`,
      "read why in its steps: the app must be up (lth env up) and the page must stay on this machine; then run it again",
      { ...record, folder: kept },
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

type Base = Pick<FlowRecord, "flow" | "head" | "uncommitted" | "at">;

const NOTHING = { count: 0, first: [] };

function notRun(dir: string, base: Base, flow: Flow, folder: string, { reason, hint }: NotRun): Result {
  const record: FlowRecord = {
    ...base,
    result: "not run",
    reason,
    steps: flow.steps.map((s) => ({ step: inWords(s), did: "not reached" })),
    screenshots: [],
    consoleErrors: NOTHING,
    failedRequests: NOTHING,
  };

  keepRecord(dir, record, folder);
  appendEvent(dir, { event: "check", flow: flow.name, result: "not run" });

  return act(`the flow ${flow.name} was not run: ${reason}`, hint, record);
}

/** Runs the browser's process on the steps; no `walked` when it answered nothing. */
function walk(env: Environment, what: Pick<Plan, "playwright" | "steps" | "folder">): { walked?: Walk; ran: Ran } {
  const own = Number(process.env.LTH_CHECK_TIMEOUT_MS);
  const limitMs = own > 0 ? own : WALK_MS;
  const plan = join(what.folder, "plan.json");
  const answer = join(what.folder, "answer.json");

  writeFileSync(plan, JSON.stringify({ ...what, proxy: LOCAL_PROXY, answer, limitMs } satisfies Plan), { mode: 0o600 });

  const ran = env.run([process.execPath, BROWSER, plan].map(quoted).join(" "), own > 0 ? own : limitMs + CLOSE_MS);
  const walked = existsSync(answer) ? (JSON.parse(readFileSync(answer, "utf8")) as Walk) : undefined;

  // The plan holds what the flow types, and is not kept.
  for (const file of [plan, answer, `${answer}.tmp`]) rmSync(file, { force: true });

  return { ran, ...(walked ? { walked } : {}) };
}

const holdsPng = (file: string) => existsSync(file) && isPng(readFileSync(file));

function recordOf(base: Base, flow: Flow, url: string, folder: string, walked: Walk): FlowRecord {
  const taken = flow.steps.slice(0, walked.done).flatMap((s) => (s.kind === "screenshot" ? [`${s.name}.png`] : []));
  const bad = taken.filter((f) => !holdsPng(join(folder, f)));

  for (const f of bad) rmSync(join(folder, f), { force: true });

  const isBad = (s: Step) => s.kind === "screenshot" && bad.includes(`${s.name}.png`);

  const steps = flow.steps.map((s, i): FlowRecord["steps"][number] => {
    const step = inWords(s);

    if (i > walked.done) return { step, did: "not reached" };

    if (i === walked.done)
      return { step, did: "failed", why: walked.why ?? (walked.ended ? "it failed" : "the browser did not finish in time") };

    return isBad(s) ? { step, did: "failed", why: "the browser saved no picture" } : { step, did: "done" };
  });

  return {
    ...base,
    result: steps.every((s) => s.did === "done") ? "passed" : "failed",
    url,
    steps,
    screenshots: taken.filter((f) => !bad.includes(f)),
    consoleErrors: walked.consoleErrors,
    failedRequests: walked.failedRequests,
  };
}
