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
import { DEFAULT_VIEW, type View, VIEW_HEIGHT } from "./view.ts";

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
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  emulateMedia(options: { colorScheme: "light" | "dark" }): Promise<void>;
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

/** What Playwright says of a step it could not do, each in lathe's words; the first that is in its error is the cause. */
const CAUSES: [RegExp, (found: RegExpExecArray) => string][] = [
  [/strict mode violation[^]*?resolved to (\d+) elements/, ([, n]) => `the selector finds ${n} elements, and a step takes one`],
  [/Timeout (\d+)ms exceeded/, ([, ms]) => `it was not done in ${Math.ceil(Number(ms) / 1000)} s`],
  [/interrupted by another navigation/, () => "the page went to another address meanwhile"],
  [/while parsing|Unknown engine|Unexpected token/, () => "the selector cannot be read"],
  [/Element is not an? <input>/, () => "the element takes no text"],
  [/has been closed|Target closed|crashed/, () => "the page or the browser closed"],
];

/** What a step that ran out of time was waiting for, when Playwright's log says it. */
const WAITING: [RegExp, string][] = [
  [/intercepts pointer events/, "another element covers it"],
  [/element is not enabled/, "the element is disabled"],
  [/element is not visible/, "the element is hidden"],
  [/element is not stable/, "the element keeps moving"],
];

/**
 * Why a step failed. Playwright's own error is never repeated: it holds whole addresses, elements with their values and
 * what a fill typed, anywhere in its text (ADR 0038).
 */
function whyFailed(step: Step, e: unknown): string {
  const error = e instanceof Error ? e.message : String(e);
  const code = step.kind === "goto" ? /^(?:page\.goto: )?(net::ERR_[A-Z_]+)/.exec(error)?.[1] : undefined;

  if (code) return `the page did not load: ${code}`;

  for (const [pattern, words] of CAUSES) {
    const found = pattern.exec(error);

    if (!found) continue;

    const waited = found[0].startsWith("Timeout") ? WAITING.find(([p]) => p.test(error))?.[1] : undefined;

    return `${words(found)}${waited ? `: ${waited}` : ""}`;
  }

  return "the browser gave an error lathe does not know, not repeated here as it may hold what the page shows";
}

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

  // What a view step leaves out stays as it was.
  const view: View = { ...DEFAULT_VIEW };

  const act = async (page: Page, step: Step): Promise<void> => {
    switch (step.kind) {
      case "goto":
        await page.goto(step.path, within(LOAD_MS));

        return;
      case "click":
        return page.locator(step.selector).click(within(STEP_MS));
      case "fill":
        return page.locator(step.selector).fill(step.text, within(STEP_MS));
      case "expect":
        // Any place that shows it: the first that holds it may be hidden.
        return page.getByText(step.text).locator("visible=true").first().waitFor(within(STEP_MS));
      case "screenshot":
        await page.waitForTimeout(SETTLE_MS);
        await page.screenshot({ path: join(plan.folder, `${step.name}.png`), fullPage: true, ...within(STEP_MS) });

        return;
      case "view":
        view.width = step.width ?? view.width;
        view.scheme = step.scheme ?? view.scheme;
        await page.setViewportSize({ width: view.width, height: VIEW_HEIGHT });
        await page.emulateMedia({ colorScheme: view.scheme });
    }
  };

  let browser: Awaited<ReturnType<Playwright["chromium"]["launch"]>>;
  let page: Page;

  try {
    const { chromium } = createRequire(join(plan.playwright, "package.json"))(plan.playwright) as Playwright;

    browser = await chromium.launch({ headless: true, proxy: plan.proxy, ...within(LOAD_MS) });

    // As in lth capture: a local app's certificate is its own, so it is not checked.
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      acceptDownloads: false,
      viewport: { width: DEFAULT_VIEW.width, height: VIEW_HEIGHT },
      colorScheme: DEFAULT_VIEW.scheme,
    });

    // Every page, one the app opens in a tab of its own too.
    context.on("page", listen);
    page = await context.newPage();
  } catch (e) {
    return save({ ...out, noBrowser: said(e) });
  }

  save(out);

  for (const step of plan.steps) {
    try {
      await act(page, step);
    } catch (e) {
      out.why = whyFailed(step, e);
      break;
    }

    out.done++;
    save(out);
  }

  // For what the page still has to say; one that closed itself says nothing more.
  await page.waitForTimeout(SETTLE_MS).catch(() => {});

  out.ended = true;
  save(out);
  await browser.close();
}

// Run whenever it is loaded, as group-run.ts is: a module cannot ask whether it is the main one before Node 24.2.
const plan = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as Plan;

await walk(plan, (walked) => {
  writeFileSync(`${plan.answer}.tmp`, JSON.stringify(walked), { mode: 0o600 });
  renameSync(`${plan.answer}.tmp`, plan.answer);
});
process.exit(0);
