// lathe's project page, served on this machine to read it (#286). It serves the files under docs/ and nothing else,
// on the loopback address only, and only to read them.
//
//   npm run site               serve docs/ on http://127.0.0.1:4173
//   npm run site -- <port>     on another port

import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".md": "text/plain; charset=utf-8",
  ".json": "application/json",
};

/** The file a request's path names under the root, or null when it would leave the root or is not a served type. */
export function fileFor(root: string, urlPath: string): string | null {
  let path: string;

  try {
    path = decodeURIComponent(urlPath.split("?")[0]!.split("#")[0]!);
  } catch {
    return null;
  }

  if (path.includes("\0")) return null;

  const file = resolve(root, `.${path.endsWith("/") ? `${path}index.html` : path}`);
  const inside = relative(root, file);

  if (inside.startsWith("..") || inside.startsWith(sep) || resolve(root, inside) !== file) return null;

  // A dotfile or a dot folder (.git, .env) is never served, nor a type the page does not use.
  if (inside.split(sep).some((part) => part.startsWith("."))) return null;

  return types[extname(file)] ? file : null;
}

/** Serves the root's files on the loopback address; port 0 takes a free one. */
export function serveSite(root: string, port: number): Promise<Server> {
  const server = createServer(async (request, response) => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { Allow: "GET, HEAD" }).end();

      return;
    }

    const file = fileFor(root, request.url ?? "/");
    const body = file ? await readFile(file).catch(() => null) : null;

    if (!file || !body) {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("not found\n");

      return;
    }

    response.writeHead(200, {
      "Content-Type": types[extname(file)]!,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self'",
    });
    response.end(request.method === "HEAD" ? undefined : body);
  });

  return new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(port, "127.0.0.1", () => done(server));
  });
}

async function main(args: string[]): Promise<number> {
  const port = args[0] === undefined ? 4173 : Number(args[0]);

  if (!Number.isInteger(port) || port < 0 || port > 65535 || args.length > 1) {
    console.error("usage: npm run site [-- <port>]");

    return 1;
  }

  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "docs");
  const server = await serveSite(root, port);
  const address = server.address();

  console.log(`lathe's page: http://127.0.0.1:${typeof address === "object" && address ? address.port : port}/ (Ctrl-C stops it)`);

  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  main(process.argv.slice(2)).then(
    (code) => {
      if (code) process.exitCode = code;
    },
    (error: Error) => {
      console.error(error.message);
      process.exitCode = 1;
    },
  );
