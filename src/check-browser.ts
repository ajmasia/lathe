/**
 * Walks one flow in a headless Chromium (ADR 0038), as a process of its own that `lth check` starts:
 * `node check-browser.ts <plan.json>`. It loads this machine's Playwright from the folder the plan names, does the
 * plan's steps in order until one fails, and writes what happened to the plan's `answer` file after each, so a run
 * that is stopped leaves what it did. Nothing in the plan is run as code.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { Step } from "./check-flow.ts";
import { oneLine } from "./check-record.ts";

export interface Plan {
  /** The folder of the Playwright package. */
  playwright: string;
  proxy: { server: string; bypass: string };
  steps: Step[];
  /** Where the screenshots go. */
  folder: string;
  answer: string;
  /** How long the whole walk may take. */
  limitMs: number;
}

/** What a page said, by how many there were and the first of them. */
export interface Heard {
  count: number;
  first: string[];
}

export interface Walk {
  /** Why the browser did not start: nothing was walked. */
  noBrowser?: string;
  /** How many steps were done, in order. */
  done: number;
  /** Why the step after them failed. */
  why?: string;
  /** Whether it came to its end: every step done, or one failed. */
  ended: boolean;
  consoleErrors: Heard;
  failedRequests: Heard;
}

/** The part of Playwright's API this uses. */
interface Locator {
  click(options: object): Promise<void>;
  fill(text: string, options: object): Promise<void>;
  waitFor(options: object): Promise<void>;
  locator(selector: string): Locator;
  first(): Locator;
}

interface Request {
  method(): string;
  url(): string;
  failure(): { errorText: string } | null;
}

interface Page {
  on(event: "console", f: (message: { type(): string; text(): string }) => void): void;
  on(event: "pageerror", f: (error: unknown) => void): void;
  on(event: "requestfailed", f: (request: Request) => void): void;
  on(event: "response", f: (response: { status(): number; url(): string; request(): Request }) => void): void;
  goto(url: string, options: object): Promise<unknown>;
  locator(selector: string): Locator;
  getByText(text: string): Locator;
  waitForTimeout(ms: number): Promise<void>;
  screenshot(options: object): Promise<unknown>;
}

interface Playwright {
  chromium: {
    launch(options: object): Promise<{
      newContext(options: object): Promise<{ on(event: "page", f: (page: Page) => void): void; newPage(): Promise<Page> }>;
      close(): Promise<void>;
    }>;
  };
}

/** How long a page has to load, any other step to be done, and the page to draw itself or say what it still has to. */
const LOAD_MS = 30_000;
const STEP_MS = 10_000;
const SETTLE_MS = 500;

const KEPT = 50;

const hear = (heard: Heard, text: string) => {
  heard.count++;

  if (heard.first.length < KEPT) heard.first.push(oneLine(text));
};

/** A request's address without what may hold a secret: its credentials, its query and its fragment. */
const plainUrl = (url: string) => {
  if (!URL.canParse(url)) return "(an address that cannot be read)";

  const { protocol, host, pathname } = new URL(url);

  return /^(https?|wss?):$/.test(protocol) ? `${protocol}//${host}${pathname}` : protocol;
};

const said = (e: unknown) => oneLine(e instanceof Error ? e.message : String(e));

async function walk(plan: Plan, save: (walk: Walk) => void): Promise<void> {
  const out: Walk = { done: 0, ended: false, consoleErrors: { count: 0, first: [] }, failedRequests: { count: 0, first: [] } };
  const until = Date.now() + plan.limitMs;
  // A timeout of 0 would be none at all.
  const within = (ms: number) => ({ timeout: Math.max(1, Math.min(ms, until - Date.now())) });

  const listen = (page: Page) => {
    page.on("console", (m) => {
      if (m.type() === "error") hear(out.consoleErrors, m.text());
    });
    page.on("pageerror", (e) => hear(out.consoleErrors, said(e)));
    page.on("requestfailed", (r) =>
      hear(out.failedRequests, `${r.method()} ${plainUrl(r.url())}: ${r.failure()?.errorText ?? "it failed"}`),
    );
    page.on("response", (r) => {
      if (r.status() >= 400) hear(out.failedRequests, `${r.request().method()} ${plainUrl(r.url())}: ${r.status()}`);
    });
  };

  const act = async (page: Page, step: Step): Promise<void> => {
    switch (step.kind) {
      case "goto":
        await page.goto(step.path, within(LOAD_MS));

        return;
      case "click":
        return page.locator(step.selector).click(within(STEP_MS));
      case "fill":
        // Playwright's log of a fill repeats what it types, which is never recorded.
        return page
          .locator(step.selector)
          .fill(step.text, within(STEP_MS))
          .catch((e: unknown) => {
            throw new Error(said(e).split("Call log:")[0]);
          });
      case "expect":
        // Any place that shows it: the first that holds it may be hidden.
        return page.getByText(step.text).locator("visible=true").first().waitFor(within(STEP_MS));
      case "screenshot":
        await page.waitForTimeout(SETTLE_MS);
        await page.screenshot({ path: join(plan.folder, `${step.name}.png`), fullPage: true, ...within(STEP_MS) });
    }
  };

  let browser: Awaited<ReturnType<Playwright["chromium"]["launch"]>>;
  let page: Page;

  try {
    const { chromium } = createRequire(join(plan.playwright, "package.json"))(plan.playwright) as Playwright;

    browser = await chromium.launch({ headless: true, proxy: plan.proxy, ...within(LOAD_MS) });

    // As in lth capture: a local app's certificate is its own, so it is not checked.
    const context = await browser.newContext({ ignoreHTTPSErrors: true, acceptDownloads: false, viewport: { width: 1280, height: 800 } });

    // Every page, one the app opens in a tab of its own too.
    context.on("page", listen);
    page = await context.newPage();
  } catch (e) {
    return save({ ...out, noBrowser: said(e) });
  }

  save(out);

  try {
    for (const step of plan.steps) {
      await act(page, step);
      out.done++;
      save(out);
    }

    await page.waitForTimeout(SETTLE_MS);
  } catch (e) {
    out.why = said(e);
  }

  out.ended = true;
  save(out);
  await browser.close();
}

if (import.meta.main) {
  const plan = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as Plan;

  await walk(plan, (walked) => {
    writeFileSync(`${plan.answer}.tmp`, JSON.stringify(walked), { mode: 0o600 });
    renameSync(`${plan.answer}.tmp`, plan.answer);
  });
  process.exit(0);
}
