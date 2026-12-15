/**
 * One request to ClickUp's API, run as its own process so the tracker contract stays synchronous
 * (`spawnSync` on this file). It reads `{token, base, method, path, body}` as JSON on stdin, never from
 * its arguments or environment, so the token shows in no process listing; it writes
 * `{status, body}` on stdout, or `{error}` when the request did not complete.
 */
import { writeSync } from "node:fs";

interface Ask {
  token: string;
  base: string;
  method: string;
  path: string;
  body?: unknown;
}

const answer = (value: unknown) => writeSync(1, JSON.stringify(value));

async function main() {
  const chunks: Buffer[] = [];

  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);

  const ask = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Ask;

  try {
    const res = await fetch(new URL(ask.path.replace(/^\//, ""), ask.base.endsWith("/") ? ask.base : `${ask.base}/`), {
      method: ask.method,
      headers: { Authorization: ask.token, "Content-Type": "application/json" },
      ...(ask.body === undefined ? {} : { body: JSON.stringify(ask.body) }),
      redirect: "error",
    });
    const text = await res.text();
    let body: unknown = text;

    try {
      body = JSON.parse(text);
    } catch {
      // Not JSON: an error page, answered as text.
    }

    answer({ status: res.status, body });
  } catch (e) {
    const why = e instanceof Error ? (e.cause instanceof Error ? `${e.message}: ${e.cause.message}` : e.message) : String(e);

    // An error may quote what was sent, headers included: never the token.
    answer({ error: ask.token === "" ? why : why.split(ask.token).join("<token>") });
  }
}

await main();
