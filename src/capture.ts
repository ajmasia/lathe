/**
 * `lth capture` (ADR 0034): a screenshot of a page of the task's running app, taken by the Playwright on this machine
 * in a headless Chromium of its own, and kept in the task's folder. Only this machine is ever opened.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { currentTask } from "./deliver-push.ts";
import { checkoutOf } from "./env.ts";
import { urlProblem } from "./env-local.ts";
import { Environment, why } from "./env-settings.ts";
import { act, done, fail, LthError, type Result } from "./output.ts";
import { onPath } from "./paths.ts";
import { quoted } from "./publish.ts";
import { isPng, keepView, SHOT_NAME, shotsFolder, type View, viewOf } from "./screenshots.ts";
import { appendEvent } from "./task.ts";

export const INSTALL_BROWSER = "playwright install chromium";
export const INSTALL = `npm install -g playwright && ${INSTALL_BROWSER}`;

/** How long the page has to load, how long it then has to draw itself, and how long the whole run may take. */
const LOAD_MS = 30_000;
const DRAW_MS = 1000;
const RUN_MS = 60_000;

/** The window's height: the screenshot is of the whole page, whatever it is. */
export const VIEW_HEIGHT = 800;

/**
 * What keeps the browser on this machine, wherever a page redirects to or asks for: everything goes through a proxy
 * nothing listens on, but these hosts. `<-loopback>` comes first, or Playwright adds it last and it undoes them.
 */
export const LOCAL_PROXY = { server: "http://127.0.0.1:9", bypass: "<-loopback>,localhost,*.localhost,127.0.0.1,[::1]" };

/** What Playwright says when its own Chromium was never installed. */
export const NO_CHROMIUM = /Executable doesn't exist/i;

const holdsPng = (file: string) => existsSync(file) && isPng(readFileSync(file));

/** The page's whole URL: `path` under `env.url`, refused when it is not a local page of that same app. */
export function pageUrl(envUrl: string, path: string): string {
  if (!URL.canParse(envUrl))
    throw new LthError("env.url is not a whole URL", "set one with its port, or {port}: lth config set env.url <url>", 3);

  const base = new URL(envUrl);

  if (!base.pathname.endsWith("/")) base.pathname += "/";

  const page = URL.canParse(path, base) ? new URL(path, base) : undefined;

  if (!page || page.origin !== base.origin || urlProblem(page.href))
    throw new LthError("only a local page of env.url is opened", "give the page's path, such as /settings", 3);

  return page.href;
}

/**
 * `lth capture <issue> <path> --name <what-it-shows> [--width <px>] [--scheme light|dark]`: a name used before takes the
 * new screenshot.
 */
export function capture(
  issue: string,
  path: string,
  name: string | undefined,
  cwd: string,
  asked: { width?: string; scheme?: string } = {},
): Result {
  if (name === undefined || !SHOT_NAME.test(name))
    return fail(
      "--name says what the screenshot shows, in lowercase letters, digits and dashes",
      `lth capture ${issue} <path> --name team-settings`,
    );

  const view = viewOf(asked);
  const { dir, task } = currentTask(cwd, issue);
  const env = new Environment(dir, checkoutOf(cwd, task), task);
  const envUrl = env.url().url;

  if (envUrl === undefined)
    return act("the repo has no env.url, so there is no app to capture", "set it from the main checkout: lth config set env.url <url>");

  const url = pageUrl(envUrl, path);
  const playwright = onPath("playwright");

  if (playwright === undefined)
    return act("Playwright is not on PATH, and lth capture takes its screenshots with it", `install it: ${INSTALL}`);

  const folder = shotsFolder(dir);
  const file = join(folder, `${name}.png`);
  // Taken apart, so a page that fails leaves the earlier screenshot as it was.
  const taken = join(folder, `.${name}.${process.pid}.png`);

  mkdirSync(folder, { recursive: true, mode: 0o700 });

  try {
    const ran = env.run(command(playwright, url, taken, view), RUN_MS);
    const ok = ran.exit === 0 && holdsPng(taken);
    const replaced = existsSync(file);

    if (ok) {
      renameSync(taken, file);
      keepView(dir, name, view);
    }

    appendEvent(dir, { event: "capture", name, ...view, ok });

    if (ok) return done({ file, name, url, ...view, replaced });

    const data = { url, exit: ran.exit, output: ran.output };

    if (NO_CHROMIUM.test(ran.output)) return act("Playwright has no Chromium on this machine", `install it: ${INSTALL_BROWSER}`, data);

    return act(
      ran.exit === 0 ? "Playwright saved no picture" : `the screenshot ${why(ran)}`,
      "read its output; the app must be up (lth env up) and the page must stay on this machine",
      data,
    );
  } finally {
    rmSync(taken, { force: true });
  }
}

/** Playwright's own command for a full-page screenshot; a local app's certificate is its own, so it is not checked. */
const command = (playwright: string, url: string, file: string, view: View) =>
  [
    playwright,
    "screenshot",
    ...["--browser", "chromium", "--full-page", "--ignore-https-errors"],
    ...["--viewport-size", `${view.width}, ${VIEW_HEIGHT}`, "--color-scheme", view.scheme],
    ...["--timeout", String(LOAD_MS), "--wait-for-timeout", String(DRAW_MS)],
    ...["--proxy-server", LOCAL_PROXY.server, "--proxy-bypass", LOCAL_PROXY.bypass],
    url,
    file,
  ]
    .map(quoted)
    .join(" ");

/** For lth doctor: whether Playwright is here to take screenshots with. */
export function captureNote(): { name: string; ok: boolean; detail: string } {
  const found = onPath("playwright");

  return {
    name: "screenshots",
    ok: found !== undefined,
    detail: found
      ? `lth capture and lth check run ${found}`
      : `Playwright is not on PATH, so lth capture takes no screenshot and lth check walks no flow: ${INSTALL}`,
  };
}
