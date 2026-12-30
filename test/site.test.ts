import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fileFor, serveSite } from "../scripts/site.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const docs = join(root, "docs");
const page = readFileSync(join(docs, "index.html"), "utf8");
const assets = ["site/site.css", "site/site.js"].map((f) => readFileSync(join(docs, f), "utf8"));

/** The page as one language reads it: the other language's blocks taken out. */
function inLanguage(html: string, lang: "en" | "es"): string {
  const other = lang === "en" ? "es" : "en";
  let text = html;

  // Innermost first: a block of one language never holds the other's.
  for (let before = ""; before !== text;) {
    before = text;
    text = text.replace(
      new RegExp(`<(\\w+)[^>]*class="[^"]*\\bt\\b[^"]*"[^>]*lang="${other}"[^>]*>(?:(?!<\\1[\\s>])[\\s\\S])*?</\\1>`, "g"),
      "",
    );
  }

  return text;
}

const REPO = "https://github.com/ajmasia/lathe/";
const DOCS = `${REPO}blob/main/docs/`;

/** Every href to another site that is not a navigation link to lathe's repo: on an element that loads it (`<link>`, an SVG `<image>` or `<use>`, any `xlink:href`), or an `<a>` to another site. */
const outsideHrefs = (html: string) =>
  [...html.matchAll(/<([\w:-]+)\b[^>]*?\s((?:xlink:)?href)="((?:https?:)?\/\/[^"]*)"/g)]
    .filter(([, tag, attribute, url]) => tag !== "a" || attribute !== "href" || !url!.startsWith(REPO))
    .map(([, tag, , url]) => `<${tag}> ${url}`);

test("only a navigation link to lathe's repo may point at another site", () => {
  const loads = [
    '<svg><image href="https://example.com/a.png"/></svg>',
    '<svg><use xlink:href="//example.com/s.svg#i"/></svg>',
    '<link rel="icon" href="https://github.com/ajmasia/lathe/x.ico">',
    '<a href="https://example.com/">x</a>',
  ];

  for (const html of loads) assert.equal(outsideHrefs(html).length, 1, html);

  assert.deepEqual(outsideHrefs(`<a class="x" href="${DOCS}install.md">Install</a>`), []);
});

test("the page loads nothing from another site, and links out only to lathe's repo", () => {
  for (const text of [page, ...assets]) {
    assert.doesNotMatch(text, /\b(?:src|srcset)="(?:https?:)?\/\//, "a resource from another site");
    assert.deepEqual(outsideHrefs(text), [], "an href to another site that is not a link to lathe's repo");
    assert.doesNotMatch(text, /@import|url\(\s*["']?(?:https?:)?\/\//, "a stylesheet from another site");
    assert.doesNotMatch(text, /\bfetch\(|XMLHttpRequest|WebSocket|navigator\.sendBeacon/, "a request from the script");
  }

  const links = [...page.matchAll(/\bhref="([^"]*)"/g)].map((m) => m[1]!);

  for (const link of links.filter((l) => l.startsWith(DOCS))) {
    const target = link.slice(DOCS.length).replace(/#.*$/, "");

    assert.ok(existsSync(join(docs, target)), `the page links to docs/${target}, which does not exist`);
  }

  for (const target of [...page.matchAll(/\b(?:src|href|srcset)="([^"#:]+)(?:#[^"]*)?"/g)].map((m) => m[1]!)) {
    assert.doesNotMatch(target, /\.md$/, `a relative link to ${target}: on GitHub Pages it answers 404; link ${DOCS}${target}`);
    assert.ok(existsSync(join(docs, target)), `the page links to ${target}, which does not exist`);
  }
});

test("GitHub Pages serves docs/ as it is, with no Jekyll build", () => {
  assert.ok(existsSync(join(docs, ".nojekyll")));
});

test("both languages name every skill and every command lth help lists", () => {
  const help = spawnSync(process.execPath, [join(root, "bin", "lth.js"), "help"], { encoding: "utf8" });
  const commands = (JSON.parse(help.stdout).data.commands as { name: string }[]).map((c) => c.name);
  const skills = readdirSync(join(root, "skills")).map((s) => `lth-${s}`);

  assert.ok(commands.length > 20 && skills.length >= 7);

  for (const lang of ["en", "es"] as const) {
    const text = inLanguage(page, lang);

    for (const command of commands) assert.match(text, new RegExp(`lth ${command}\\b`), `${lang} lacks lth ${command}`);
    for (const skill of skills) assert.match(text, new RegExp(`${skill}\\b`), `${lang} lacks ${skill}`);
  }

  for (const command of commands) assert.match(page, new RegExp(`data-cmd="${command}"`), `the command table lacks ${command}`);
});

test("a skill forced for several issues names them, as the plain request does", () => {
  const row = (lang: "en" | "es", command: string) =>
    inLanguage(page, lang)
      .split("\n")
      .find((l) => l.startsWith("<tr><td>") && l.includes(command))!
      .match(/<code>(\/lth-.*?)<\/code>/)![1]!
      .replace(/<[^>]+>/g, "");

  for (const lang of ["en", "es"] as const) {
    assert.match(row(lang, "lth work start 43 --after 42"), /^\/lth-grill 43 .*42$/);
    assert.match(row(lang, "lth work start --worktree"), /^\/lth-orchestrate .*41.*42.*43$/);
  }
});

test("every block in one language has its pair in the other", () => {
  const count = (lang: string) => [...page.matchAll(new RegExp(`class="[^"]*\\bt\\b[^"]*"[^>]*lang="${lang}"`, "g"))].length;

  assert.ok(count("en") > 100);
  assert.equal(count("es"), count("en"));
  assert.doesNotMatch(inLanguage(page, "en"), /\slang="es"/);
  assert.doesNotMatch(inLanguage(page, "es"), /\bclass="[^"]*\bt\b[^"]*"[^>]*lang="en"/);
});

test("the three flows are drawn, animated, and keep still with reduced motion", () => {
  for (const id of ["flow-issue", "flow-preview", "flow-parallel", "flow-stacked"])
    assert.match(page, new RegExp(`<figure class="flow" id="${id}">`));

  assert.equal([...page.matchAll(/<animateMotion/g)].length >= 3, true);
  assert.match(assets[0]!, /@media \(prefers-reduced-motion: reduce\)[\s\S]*svg \.lit \{\s*animation: none;/);
  assert.match(assets[1]!, /prefers-reduced-motion: reduce[\s\S]*pauseAnimations\(\)/);
  assert.doesNotMatch(page, /\sstyle="/, "an inline style, which the served page's policy refuses");
});

test("a request's path is served only from inside the root, and only a type the page uses", () => {
  assert.equal(fileFor(docs, "/"), join(docs, "index.html"));
  assert.equal(fileFor(docs, "/site/site.css?x=1"), join(docs, "site/site.css"));

  for (const path of [
    "/../package.json",
    "/%2e%2e/package.json",
    "/site/../../src/cli.ts",
    "/a%00.html",
    "/%E0%A4%A",
    "/.git/config",
    "/x.ts",
  ])
    assert.equal(fileFor(docs, path), null, path);
});

test("npm run site serves the page on the loopback address", async () => {
  const server = await serveSite(docs, 0);

  try {
    const address = server.address();

    assert.ok(address && typeof address === "object");
    assert.equal(address.address, "127.0.0.1");

    const base = `http://127.0.0.1:${address.port}`;
    const home = await fetch(`${base}/`);

    assert.equal(home.status, 200);
    assert.match(home.headers.get("content-type")!, /text\/html/);
    assert.match(await home.text(), /<title>lathe/);
    assert.equal((await fetch(`${base}/site/site.js`)).status, 200);
    assert.equal((await fetch(`${base}/../package.json`)).status, 404);
    assert.equal((await fetch(`${base}/`, { method: "POST" })).status, 405);
  } finally {
    server.close();
  }
});
