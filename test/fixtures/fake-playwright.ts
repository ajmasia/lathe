/**
 * A stand-in for the `playwright` package: a browser that opens nothing. It logs every call it gets to FAKE_BROWSER_LOG
 * and does what FAKE_BROWSER, as JSON, says.
 */
import { appendFileSync, writeFileSync } from "node:fs";

interface Script {
  /** Why the browser does not start. */
  launch?: string;
  /** Why a call fails, by `<call> <argument>`. */
  fail?: Record<string, string>;
  /** The call that never ends. */
  hang?: string;
  /** What the page says while it loads: errors in its console, requests that fail, answers with their status. */
  console?: string[];
  failed?: [url: string, why: string][];
  responses?: [url: string, status: number][];
  /** What a screenshot saves, in place of a picture. */
  picture?: string;
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const script = JSON.parse(process.env.FAKE_BROWSER ?? "{}") as Script;

async function did(call: string, argument = "", rest: object = {}): Promise<void> {
  appendFileSync(process.env.FAKE_BROWSER_LOG!, JSON.stringify({ call, argument, ...rest }) + "\n");

  if (script.hang === `${call} ${argument}`) await new Promise((resolve) => setTimeout(resolve, 60_000));

  const problem = script.fail?.[`${call} ${argument}`];

  if (problem) throw new Error(problem);
}

function newPage() {
  const on: Record<string, ((value: unknown) => void)[]> = {};
  const say = (event: string, value: unknown) => on[event]?.forEach((f) => f(value));

  return {
    on: (event: string, f: (value: unknown) => void) => (on[event] ??= []).push(f),
    async goto(url: string) {
      await did("goto", url);

      for (const text of script.console ?? []) say("console", { type: () => "error", text: () => text });

      say("console", { type: () => "log", text: () => "only a log" });

      for (const [url, errorText] of script.failed ?? [])
        say("requestfailed", { method: () => "GET", url: () => url, failure: () => ({ errorText }) });

      for (const [url, status] of [...(script.responses ?? []), ["http://localhost/fine", 200]])
        say("response", { status: () => status, url: () => url, request: () => ({ method: () => "GET" }) });
    },
    locator: (selector: string) => ({
      click: () => did("click", selector),
      fill: (text: string) => did("fill", selector, { text }),
    }),
    getByText: (text: string) => ({ locator: () => ({ first: () => ({ waitFor: () => did("expect", text) }) }) }),
    waitForTimeout: async () => {},
    setViewportSize: ({ width, height }: { width: number; height: number }) => did("viewport", `${width}x${height}`),
    emulateMedia: ({ colorScheme }: { colorScheme: string }) => did("scheme", colorScheme),
    async screenshot({ path }: { path: string }) {
      await did("screenshot");
      writeFileSync(path, script.picture ?? PNG);
    },
  };
}

export const chromium = {
  async launch(options: object) {
    await did("launch", "", { options });

    if (script.launch) throw new Error(script.launch);

    return {
      async newContext(options: object) {
        await did("context", "", { options });

        const page = newPage();

        return {
          on: (_: "page", f: (opened: typeof page) => void) => f(page),
          newPage: async () => page,
        };
      },
      close: () => did("close"),
    };
  },
};
