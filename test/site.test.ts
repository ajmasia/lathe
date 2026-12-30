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

/** The stylesheet's colour variables, in the light theme and in the dark one (the system's and the chosen one alike). */
function themes(css: string): { light: Record<string, string>; dark: Record<string, string> } {
  const vars = (block: string) =>
    Object.fromEntries([...block.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})\s*;/gi)].map((m) => [m[1]!, m[2]!.toLowerCase()]));
  const light = vars(/:root\s*\{([^}]*)\}/.exec(css)![1]!);
  const system = vars(/@media \(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)\s*\{([^}]*)\}/.exec(css)![1]!);
  const chosen = vars(/:root\[data-theme="dark"\]\s*\{([^}]*)\}/.exec(css)![1]!);

  assert.deepEqual(system, chosen, "the system's dark theme and the chosen one are the same");

  return { light, dark: { ...light, ...chosen } };
}

/** WCAG's contrast ratio between two colours `#rrggbb`. */
function contrast(a: string, b: string): number {
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;

      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });

    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };

  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);

  return (hi! + 0.05) / (lo! + 0.05);
}

test("the page wears Catppuccin, Latte in light and Mocha in dark, with mauve as its accent", () => {
  const { light, dark } = themes(assets[0]!);

  assert.deepEqual(
    [
      light.bg,
      light["bg-soft"],
      light["code-bg"],
      light.text,
      light.muted,
      light.line,
      light.accent,
      light.link,
      light.box,
      light["box-on"],
      light["on-accent"],
    ],
    ["#eff1f5", "#eaedf2", "#dce0e8", "#4c4f69", "#5c5f77", "#ccd0da", "#8839ef", "#8839ef", "#e6e9ef", "#e3dbf4", "#eff1f5"],
  );
  assert.deepEqual(
    [
      dark.bg,
      dark["bg-soft"],
      dark["code-bg"],
      dark.text,
      dark.muted,
      dark.line,
      dark.accent,
      dark.link,
      dark.box,
      dark["box-on"],
      dark["on-accent"],
    ],
    ["#1e1e2e", "#181825", "#11111b", "#cdd6f4", "#bac2de", "#313244", "#cba6f7", "#cba6f7", "#181825", "#3d3752", "#11111b"],
  );
});

test("every text colour keeps 4.5:1 on the backgrounds it is drawn on, in both themes", () => {
  const pairs: [string, string][] = [
    ["text", "bg"],
    ["text", "bg-soft"],
    ["text", "code-bg"],
    ["text", "box"],
    ["text", "box-on"],
    ["muted", "bg"],
    ["muted", "bg-soft"],
    ["muted", "box"],
    ["muted", "box-on"],
    ["muted", "code-bg"],
    ["link", "bg"],
    ["link", "bg-soft"],
    ["on-accent", "accent"],
  ];

  for (const [name, theme] of Object.entries(themes(assets[0]!)))
    for (const [fg, bg] of pairs) {
      assert.ok(theme[fg] && theme[bg], `${name} lacks --${fg} or --${bg}`);
      assert.ok(contrast(theme[fg]!, theme[bg]!) >= 4.5, `${name}: --${fg} on --${bg} is ${contrast(theme[fg]!, theme[bg]!).toFixed(2)}:1`);
    }
});

test("no trace of the old orange is left in docs/ or the README", () => {
  const old = /e8590c|ad3f06|ff9a5c|fff1e8|3a2414|\borange\b/i;
  const text = /\.(html|css|js|svg|md|json|ya?ml)$/;
  const files = [
    ...readdirSync(docs, { recursive: true, encoding: "utf8" })
      .filter((f) => text.test(f))
      .map((f) => join("docs", f)),
    "README.md",
  ];

  assert.ok(files.length > 50, "every text file under docs/");

  for (const file of files) assert.doesNotMatch(readFileSync(join(root, file), "utf8"), old, file);

  assert.doesNotMatch(assets[0]!, /#000000\b/, "text on the accent takes --on-accent");
});

test("the logos and the README's badges are mauve", () => {
  const read = (file: string) => readFileSync(join(root, file), "utf8");

  assert.match(read("docs/assets/logo-light.svg"), /fill="#8839EF"/);
  assert.match(read("docs/assets/logo-dark.svg"), /fill="#CBA6F7"/);
  assert.match(read("docs/assets/logo-avatar.svg"), /fill="#1E1E2E"[\s\S]*fill="#CBA6F7"/);
  assert.match(read("README.md"), /color=8839EF/);
  assert.match(read("README.md"), /Keep%20a%20Changelog-8839ef/);
});

const sectionIds = [...page.matchAll(/<section id="([a-z]+)">/g)].map((m) => m[1]!);

test("the reader picks a theme: a button beside the language, a choice that wins over the system's, logos that follow", () => {
  const css = assets[0]!;
  const script = assets[1]!;

  assert.match(page, /<button type="button" class="theme"[^>]*data-state="system"/);

  for (const state of ["system", "light", "dark"]) assert.match(page, new RegExp(`class="i-${state}"`), state);

  assert.match(css, /:root\[data-theme="light"\]\s*\{\s*color-scheme: light;/);
  assert.match(script, /lathe-site-theme/);
  assert.match(script, /\["system", "light", "dark"\]/);
  assert.ok(script.indexOf("applyTheme(chosenTheme());") < script.indexOf("DOMContentLoaded"), "set before the page paints");
  assert.equal([...page.matchAll(/<img class="logo-dark" src="assets\/logo-dark\.svg"/g)].length, 2, "both logos have a dark one");
  assert.match(css, /:root\[data-theme="dark"\] \.logo-light \{\s*display: none;/, "the stylesheet picks the logo, before any script");
  assert.match(script, /"Theme: Auto"/, "the button's name holds the word it shows");
  assert.match(script, /if \(current === undefined\)/, "a browser that keeps nothing still cycles through the themes");
});

test("a glow behind the hero and a dot grid, both still with reduced motion", () => {
  const css = assets[0]!;

  assert.match(css, /body \{\s*position: relative;\s*background-image: radial-gradient\(var\(--dot\)/);

  const glow = /body::before \{([^}]*)\}/.exec(css)![1]!;
  const breathe = /@keyframes breathe \{([\s\S]*?)\n\}/.exec(css)![1]!;

  // The page's own glow: the window's width, no edge, nothing clipped.
  assert.match(glow, /left: 0;\s*right: 0;/);
  assert.match(glow, /height: 40rem;/, "the glow stays behind the hero, where no mauve link is drawn");
  assert.match(glow, /radial-gradient\(closest-side, var\(--glow\), transparent\)/);
  assert.match(glow, /animation: breathe 12s ease-in-out infinite;/);
  assert.doesNotMatch(css, /overflow-x: clip/, "nothing is clipped");
  assert.doesNotMatch(css, /hero::before/);

  // It breathes by its background, never a transform, so the page never grows wider; it peaks at full opacity.
  assert.doesNotMatch(breathe, /transform/);
  assert.match(breathe, /background-position: 30% 10%;[\s\S]*background-position: 70% 20%;/, "it drifts from side to side");
  assert.match(breathe, /opacity: 1;/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*body::before \{\s*animation: none;\s*opacity: 1;/);

  // The hero's muted text keeps 4.5:1 over the glow's centre, where it is strongest, in both themes.
  const glows = [...css.matchAll(/--glow: (#[0-9a-f]{8});/g)].map((m) => m[1]!);
  const { light, dark } = themes(css);

  assert.equal(glows.length, 3, "one glow for light, the system's dark and the chosen dark");

  for (const [theme, glow] of [
    [light, glows[0]!],
    [dark, glows[1]!],
  ] as const) {
    const alpha = parseInt(glow.slice(7, 9), 16) / 255;
    const over = (i: number) =>
      Math.round(parseInt(theme.bg!.slice(i, i + 2), 16) * (1 - alpha) + parseInt(glow.slice(i, i + 2), 16) * alpha);
    const mixed = "#" + [1, 3, 5].map((i) => over(i).toString(16).padStart(2, "0")).join("");

    assert.ok(contrast(theme.muted!, mixed) >= 4.5, `muted on the glow over ${theme.bg}: ${contrast(theme.muted!, mixed).toFixed(2)}`);
  }
});

test("a way around the page: contents, the current section, back to top, and a link on each heading", () => {
  const toc = /<nav class="toc"[\s\S]*?<\/nav>/.exec(page)![0];

  assert.ok(sectionIds.length >= 10);

  for (const id of sectionIds) {
    assert.match(toc, new RegExp(`href="#${id}"`), `the contents lack #${id}`);
    assert.match(
      page,
      new RegExp(
        `<section id="${id}">\\n<h2>[\\s\\S]*?<a class="anchor" href="#${id}" aria-label="Link to this section" data-en="Link to this section" data-es="Enlace a esta sección">#</a></h2>`,
      ),
      `#${id}'s heading lacks its link`,
    );
  }

  assert.match(page, /<a class="to-top" href="#top" aria-label="Back to top" data-en="Back to top" data-es="Volver arriba">/);
  assert.match(page, /<main id="top">/);
  assert.match(assets[1]!, /setAttribute\("aria-current", "true"\)/);
  assert.match(assets[1]!, /var id = reached\(\);/, "the section reached by a link first");

  // The header marks the page's last sections too: it links them, as the contents do.
  const header = /<header class="top">[\s\S]*?<\/nav>/.exec(page)![0];

  for (const id of ["glossary", "more"]) assert.match(header, new RegExp(`href="#${id}"`), `the header lacks #${id}`);
  assert.match(
    assets[1]!,
    /var line = window\.innerHeight \/ 4 \+ last \* \(window\.innerHeight \* 0\.7\);/,
    "the marking line moves down over the last screen, so every section gets a turn",
  );
  assert.match(assets[1]!, /function showInRow\(link\)/, "on a phone the header's row shows the marked link");
  assert.match(assets[0]!, /@media \(min-width: 1200px\)[\s\S]*?\.toc \{\s*display: block;/);

  // Four cards of 12rem and their gaps fit the column at 1200 px with the contents shown (17 px a rem there).
  const css = assets[0]!;
  const rem = 17;
  const reserve = Number(/margin-right: calc\(max\(0px, \(100vw - 1100px - ([\d.]+)rem\) \/ 2\) \+ \1rem\);/.exec(css)![1]) * rem;
  const column = 1200 - 1.25 * rem - reserve - 2 * 1.25 * rem;

  assert.match(css, /main \{\s*max-width: 1100px;/);
  assert.match(css, /grid-template-columns: repeat\(auto-fit, minmax\(12rem, 1fr\)\);/);
  assert.match(css, /\.toc \{[^}]*width: 11rem;/);
  assert.ok(4 * 12 * rem + 3 * rem <= column, `four cards need ${4 * 12 * rem + 3 * rem} px, the column has ${column}`);

  // Narrower, the four cards go two by two (never three and one), from 920 px four in a row: they fit there too.
  assert.match(page, /<section id="what">[\s\S]*?<div class="cards four">/);
  assert.match(css, /\.cards\.four \{\s*grid-template-columns: repeat\(2, 1fr\);/);
  assert.match(css, /@media \(min-width: 920px\) \{\s*\.cards\.four \{\s*grid-template-columns: repeat\(4, 1fr\);/);
  assert.ok(4 * 12 * rem + 3 * rem <= 920 - 2 * 1.25 * rem, "four cards fit from 920 px without the contents");
  assert.match(
    css,
    /\.toc \{[^}]*background: var\(--veil\);\s*box-shadow: 0 0 1\.5rem 1rem var\(--veil\);/,
    "the contents keep their links' contrast over the glow, with no hard edge",
  );
  assert.equal(themes(css).light.veil, themes(css).light.bg, "in light the veil is the page's colour");
  assert.equal([...css.matchAll(/--veil: #1e1e2e00;/g)].length, 2, "in dark it is clear");
});

test("copy buttons, the install line in the hero, tables on a phone, the skip link and the sharing card", () => {
  const hero = /<div class="hero">[\s\S]*?<\/div>/.exec(page)![0];

  const line = /<section id="install">[\s\S]*?<pre><code>(curl -fsSL [^\n<]*\| sh)\n/.exec(page)![1]!;

  assert.ok(hero.includes(`<pre class="install"><code>${line}</code></pre>`), "the hero's install line is the Install section's");
  assert.match(
    hero,
    /<a class="cta" href="#guides"><span class="t" lang="en">Get started<\/span><span class="t" lang="es">Empezar<\/span><\/a>/,
  );
  assert.match(assets[1]!, /"Copy"[\s\S]*"Copiar"[\s\S]*"Copied"[\s\S]*"Copiado"/);
  assert.match(assets[1]!, /if \(!navigator\.clipboard \|\| !window\.isSecureContext\) return;/);
  assert.match(assets[1]!, /selectNodeContents\(pre\)/, "a refused copy selects the code instead");
  assert.match(assets[1]!, /region\.setAttribute\("aria-live", "polite"\)/, "what a copy did is told to a screen reader");
  assert.match(
    assets[1]!,
    /"Code selected: copy it with the keyboard"[\s\S]*?"Código seleccionado: cópialo con el teclado"|"Código seleccionado: cópialo con el teclado"[\s\S]*?"Code selected: copy it with the keyboard"/,
  );
  assert.match(page, /<div class="table glossary">/);
  assert.match(assets[0]!, /@media \(max-width: 600px\)[\s\S]*?\.glossary td \{\s*display: block;/);
  assert.match(
    assets[0]!,
    /linear-gradient\(to right, var\(--shade\), transparent\) left \/ 0\.9rem 100% no-repeat scroll,\s*linear-gradient\(to left, var\(--shade\), transparent\) right \/ 0\.9rem 100% no-repeat scroll;/,
    "a scrolling table's edge shade, the same strength at every row",
  );
  assert.doesNotMatch(assets[0]!, /radial-gradient\(farthest-side/);
  assert.match(
    page,
    /<body>\s*<a class="skip" href="#top"><span class="t" lang="en">Skip to content<\/span><span class="t" lang="es">Saltar al contenido<\/span><\/a>/,
  );
  assert.match(assets[0]!, /a:focus-visible,\s*button:focus-visible,\s*summary:focus-visible \{/);

  for (const [property, value] of [
    ["og:title", "lathe"],
    ["og:image", "assets/social.png"],
    ["og:image:width", "1200"],
    ["og:image:height", "630"],
  ])
    assert.match(page, new RegExp(`<meta property="${property}" content="${value}`), property);

  const png = readFileSync(join(docs, "assets", "social.png"));

  assert.equal(png.subarray(1, 4).toString(), "PNG");
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1200, 630]);
});

/** A colour over another at an alpha (`#rrggbbaa` over `#rrggbb`), as the browser paints it. */
function over(base: string, top: string): string {
  const alpha = top.length === 9 ? parseInt(top.slice(7, 9), 16) / 255 : 1;
  const channel = (i: number) => Math.round(parseInt(base.slice(i, i + 2), 16) * (1 - alpha) + parseInt(top.slice(i, i + 2), 16) * alpha);

  return "#" + [1, 3, 5].map((i) => channel(i).toString(16).padStart(2, "0")).join("");
}

/** The 8-digit colours of a variable, in the light theme and the dark one. */
function alphas(css: string, name: string): { light: string; dark: string } {
  const all = [...css.matchAll(new RegExp(`--${name}: (#[0-9a-f]{8});`, "g"))].map((m) => m[1]!);

  assert.equal(all.length, 3, `--${name} in light, the system's dark and the chosen dark`);
  assert.equal(all[1], all[2]);

  return { light: all[0]!, dark: all[1]! };
}

test("the header links every section, blends with the page, and once scrolled blurs and fills with the share read", () => {
  const css = assets[0]!;
  const script = assets[1]!;
  const header = /<header class="top">[\s\S]*?<\/header>/.exec(page)![0];

  for (const id of sectionIds) assert.match(header, new RegExp(`href="#${id}"`), `the header lacks #${id}`);

  assert.match(header, /<a href="#concepts"><span class="t" lang="en">Ideas<\/span><span class="t" lang="es">Ideas<\/span><\/a>/);
  assert.match(css, /background: transparent;\s*border-bottom: 1px solid transparent;/, "clear and lineless at the top");
  assert.match(css, /html:not\(\.js\) header\.top,\s*html\.scrolled header\.top \{/, "without the script the header keeps its veil");
  assert.match(
    css,
    /html\.scrolled header\.top \{\s*background: color-mix\(in srgb, var\(--bg\) 80%, transparent\);\s*border-bottom-color: var\(--line\);\s*backdrop-filter: blur\(12px\)/,
  );
  assert.match(css, /body::before \{[^}]*top: var\(--header-h, 3\.6rem\);/, "the glow starts under the header");
  assert.match(script, /root\.style\.setProperty\("--header-h", header\.offsetHeight \+ "px"\);/);
  assert.match(
    script,
    /measure\(\);\s*if \("ResizeObserver" in window\) new ResizeObserver\(measure\)\.observe\(header\);/,
    "measured at once, then kept",
  );
  assert.ok(
    script.indexOf("headerOnScroll();") < script.indexOf("guideLinks();"),
    "the header is measured before a guide opens from the address",
  );
  assert.match(script, /new ResizeObserver\(queue\)\.observe\(document\.body\);/, "the share read follows the page's height");
  assert.match(header, /<div class="progress" aria-hidden="true"><\/div>/);
  assert.match(css, /header\.top \.progress \{[^}]*transform: scaleX\(var\(--read, 0\)\);/);
  assert.match(script, /root\.classList\.toggle\("scrolled", window\.scrollY > 4\);/);
  assert.match(script, /root\.style\.setProperty\("--read", room > 0 \? String\(Math\.min\(1, window\.scrollY \/ room\)\) : "0"\);/);
});

test("the hero's install box is as wide as the command", () => {
  const css = assets[0]!;
  const command = /<pre class="install"><code>([^<]*)<\/code><\/pre>/.exec(page)![1]!;

  assert.match(css, /\.hero \.code \{\s*max-width: 54rem;/);
  assert.match(css, /\.hero pre\.install \{\s*max-width: 54rem;/);

  // A monospace character is about 0.6 of its 16 px size; the block's padding is 1rem a side (17 px).
  assert.ok(command.length * 0.6 * 16 + 2 * 17 <= 54 * 17, `${command.length} characters need more than 54rem`);
});

test("a spotlight follows the mouse with inertia, brightens the dots under it, and keeps every text at 4.5:1", () => {
  const css = assets[0]!;
  const script = assets[1]!;
  const spot = /\.spot \{([^}]*)\}/.exec(css)![1]!;

  assert.match(spot, /position: fixed;\s*inset: 0;\s*z-index: -1;\s*pointer-events: none;/);
  assert.match(spot, /radial-gradient\(circle 20rem at var\(--mx, 50%\) var\(--my, 50%\), var\(--spot\), transparent 70%\)/);
  assert.match(
    css,
    /\.spot::before \{[^}]*var\(--dot-on\)[^}]*mask-image: radial-gradient\(circle 11rem at var\(--mx, 50%\) var\(--my, 50%\)/,
  );

  // Not on a touch screen, with reduced motion, nor paused; only the mouse; it glides and fades out on leaving.
  assert.match(script, /if \(window\.matchMedia\("\(pointer: coarse\)"\)\.matches\) return;/);
  assert.match(script, /if \(event\.pointerType !== "mouse" \|\| still\.matches \|\| root\.classList\.contains\("paused"\)\) return;/);
  assert.match(script, /at\.x \+= \(to\.x - at\.x\) \* 0\.15;/);
  assert.match(script, /addEventListener\("pointerleave", function \(\) \{\s*spot\.classList\.remove\("on"\);/);
  assert.match(
    script,
    /if \(still\.matches \|\| root\.classList\.contains\("paused"\)\) spot\.classList\.remove\("on"\);/,
    "it goes when motion stops",
  );

  // Over the spotlight, alone or on the hero's glow, and under the header's veil: 4.5:1 in both themes.
  const { light, dark } = themes(css);
  const spots = alphas(css, "spot");
  const glows = alphas(css, "glow");

  for (const [theme, name] of [
    [light, "light"],
    [dark, "dark"],
  ] as const) {
    const onSpot = over(theme.bg!, spots[name]);
    const onBoth = over(over(theme.bg!, glows[name]), spots[name]);
    const veil = over(onBoth, theme.bg! + "cc");

    // At the top the header is clear over the grid and the spotlight alone; scrolled, its veil lies over the glow.
    assert.ok(contrast(theme.link!, onSpot) >= 4.5, `${name}: link on the spotlight ${contrast(theme.link!, onSpot).toFixed(2)}`);
    assert.ok(contrast(theme.muted!, onBoth) >= 4.5, `${name}: muted on glow and spotlight ${contrast(theme.muted!, onBoth).toFixed(2)}`);
    assert.ok(contrast(theme.link!, veil) >= 4.5, `${name}: a header link ${contrast(theme.link!, veil).toFixed(2)}`);
  }
});

test("cards lift and light their border around the pointer, never on a touch screen nor with reduced motion", () => {
  const css = assets[0]!;
  const cards = /@media \(prefers-reduced-motion: no-preference\) and \(not \(pointer: coarse\)\) \{([\s\S]*?)\n\}/.exec(css)![1]!;

  assert.match(cards, /\.card::before \{[^}]*radial-gradient\(circle 9rem at var\(--cx, 50%\) var\(--cy, 50%\), var\(--accent\)/);
  assert.match(cards, /mask-composite: exclude;/);
  assert.match(cards, /\.card:hover \{\s*transform: translateY\(-3px\);/);
  assert.match(cards, /\.card:hover::after \{[^}]*bottom: -4px;\s*height: 4px;/, "only the lifted card keeps the strip under the pointer");
  assert.match(assets[1]!, /card\.style\.setProperty\("--cx", event\.clientX - box\.left \+ "px"\);/);
});

test("a pause button stops the diagrams, the glow and the spotlight, and is kept", () => {
  const css = assets[0]!;
  const script = assets[1]!;

  assert.match(
    page,
    /<button type="button" class="pause" aria-pressed="false" aria-label="Pause animations" data-en="Pause animations" data-es="Pausar animaciones">/,
  );
  assert.match(script, /var motionKey = "lathe-site-motion";/);
  assert.match(script, /var stop = still\.matches \|\| paused;/);
  assert.match(script, /if \(stop\) svgs\[j\]\.pauseAnimations\(\);/);
  assert.match(script, /keep\(paused \? "paused" : "moving", motionKey\);/);
  assert.match(css, /html\.paused body::before,\s*html\.paused svg \.lit \{\s*animation-play-state: paused;/);
  assert.match(css, /html\.paused \.spot \{\s*display: none;/);
});

test("guides open one at a time, each with its own link, and a jump flashes where it landed", () => {
  const guides = [...page.matchAll(/<details( open)? name="guide" id="(guide-[a-z0-9-]+)">/g)].map((m) => m[2]!);
  const section = /<section id="guides">[\s\S]*?<\/section>/.exec(page)![0];

  assert.equal(guides.length, 9);
  assert.equal(new Set(guides).size, 9, "every guide has an id of its own");
  assert.doesNotMatch(section, /<details>/, "every guide is in the group");
  assert.match(assets[1]!, /history\.replaceState\(null, "", "#" \+ guide\.id\)/);
  assert.match(assets[1]!, /if \(guide !== chosen \|\| !guide\.open\) return;/, "only a guide the reader opens changes the address");
  assert.match(
    assets[1]!,
    /if \(top < \(header \? header\.offsetHeight : 0\)\) guide\.scrollIntoView\(\{ block: "start" \}\);/,
    "under the header is out of view",
  );
  assert.match(
    assets[1]!,
    /target\.open = true;\s*window\.requestAnimationFrame\(function \(\) \{\s*target\.scrollIntoView/,
    "a guide opened by its # is placed again",
  );
  assert.match(
    assets[1]!,
    /openFromHash\(\);\s*flash\(document\.getElementById\(location\.hash\.slice\(1\)\)\);/,
    "the same link again reopens and flashes",
  );
  assert.match(
    assets[0]!,
    /main section > h2\.landed,\s*main details > summary\.landed \{\s*animation: landed-again 1\.6s ease-out;/,
    "a copy, which restarts",
  );
  assert.match(assets[0]!, /main figure\.landed \{\s*animation: landed-frame-again 1\.6s ease-out;/);
  assert.doesNotMatch(
    assets[1]!,
    /setTimeout\(function \(\) \{\s*mark\.classList\.remove\("landed"\);/,
    "taken off, :target would flash again",
  );
  assert.match(
    assets[1]!,
    /var last = document\.querySelector\("\.landed"\);\s*if \(last\) last\.classList\.remove\("landed"\);/,
    "the class stays until the next flash",
  );
  assert.match(
    assets[1]!,
    /addEventListener\("hashchange", function \(\) \{[\s\S]*?if \(last\) last\.classList\.remove\("landed"\);\s*openFromHash\(\);/,
    "a jump that changes the address clears it, so :target flashes again",
  );
  assert.match(assets[0]!, /scroll-padding-top: calc\(var\(--header-h, 3\.6rem\) \+ 1rem\);/, "a jump lands below the header");
  assert.match(assets[0]!, /figure:target \{\s*animation: landed-frame 1\.6s ease-out;/);
  assert.match(assets[1]!, /if \(!target \|\| target\.tagName !== "DETAILS"\) return;\s*target\.open = true;/);
  assert.match(assets[0]!, /@media \(prefers-reduced-motion: no-preference\) \{\s*section:target > h2,\s*details:target > summary \{/);
});
