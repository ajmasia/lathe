import { test } from "node:test";
import assert from "node:assert/strict";
import { cycle, prBody } from "./harness.ts";
import { onBase } from "./harness-deliver.ts";
import { renderAsRead } from "./harness-render.ts";
import { renderedHeadings, renderingOf } from "../src/deliver-render.ts";
import { LthError } from "../src/output.ts";

const TIER = "<p><strong>Tier 2</strong>: sensitive paths (risk.tier2): a.txt.</p>";

const RISK_SHOWN = `<h2 dir="auto">Risk</h2>\n${TIER}`;

/** What GitHub answered for each case left of #248 (`gh api markdown`), cut to what matters. */
const CASES = {
  // A fence right under a <details> tag, with a blank line in it, swallows </details> and all that follows.
  "C2-4": {
    body: "## What\nCloses #6\n\n<details>\n```\ncode\n\nmore\n```\n\n</details>\n\n## How\ny\n",
    html:
      '<h2 dir="auto">What</h2>\n<p dir="auto">Closes #6</p>\n<details><summary>Details</summary>\n```\ncode\n<p dir="auto">more</p>\n' +
      '<pre class="notranslate"><code class="notranslate">\n&lt;/details&gt;\n\n## How\ny\n\n## Risk\n\n**Tier 2**: sensitive paths\n</code></pre></details>',
  },
  // A fence indented with two tabs in a nested list closes, and lathe reads it as never closed.
  "C4-1": {
    body: "## What\nCloses #6\n\n- a\n  - b\n\n\t\t```\n\t\tnpm test\n\t\t```\n\n## How\ny\n",
    html:
      '<h2 dir="auto">What</h2>\n<ul dir="auto">\n<li>a\n<ul dir="auto">\n<li>b</li>\n</ul>\n</li>\n</ul>\n' +
      `${RISK_SHOWN}\n<pre><code>  \`\`\`\n  npm test\n  \`\`\`\n</code></pre>\n<h2 dir="auto">How</h2>\n<p dir="auto">y</p>`,
  },
  // A tag alone on its line with a > in an attribute starts an HTML block, where backticks mean nothing: the comment opens.
  "S3-1": {
    body: '## What\nCloses #6\n\n## How\ny\n\n<span title="a > b">\nthe `<!--` mark\n',
    html:
      '<h2 dir="auto">What</h2>\n<p dir="auto">Closes #6</p>\n<h2 dir="auto">How</h2>\n<p dir="auto">y</p>\n' +
      '<span title="a &gt; b">\nthe `</span>',
  },
};

/** A task ready for its pull request in a repo whose template has two headings; its description renders as `html`. */
function withTemplate(t: Parameters<typeof cycle>[0]) {
  const c = cycle(t);
  const template = "## What\n\n## How\n";

  onBase(c, { ".github/pull_request_template.md": template });
  c.ready();

  const renders = (html: string) => (c.mem.rendering.of = (text) => (text === template ? renderAsRead(text) : html));

  return { ...c, renders };
}

test("the preview says when the forge's rendering hides the Risk section or a template heading, and refuses nothing (C2-4, S3-1)", (t) => {
  const c = withTemplate(t);

  c.renders(CASES["C2-4"].html);

  const swallowed = c.pr({ body: CASES["C2-4"].body });

  assert.ok(swallowed.data.hash);
  assert.match(swallowed.data.warning, /Risk section/);
  assert.match(swallowed.data.warning, /`## How`/);

  c.renders(CASES["S3-1"].html);

  const commented = c.pr({ body: CASES["S3-1"].body });

  assert.match(commented.data.warning, /Risk section/);
  assert.doesNotMatch(commented.data.warning, /## /, "both headings of the template show");

  // The user decides: their OK opens it as it is.
  assert.equal(c.pr({ body: CASES["S3-1"].body, approve: commented.data.hash }).code, 0);

  // lth pr edit checks what it would write the same way.
  c.renders(CASES["C2-4"].html);
  assert.match(c.edit({ body: CASES["C2-4"].body }).data.warning, /Risk section.*`## How`/s);
});

test("a template heading lathe reads as missing and the forge shows refuses nothing, in the preview or once approved (C4-1)", (t) => {
  const c = withTemplate(t);

  c.renders(CASES["C4-1"].html);

  const preview = c.pr({ body: CASES["C4-1"].body });

  assert.ok(preview.data.hash, preview.error);
  assert.equal(preview.data.warning, undefined);
  assert.equal(c.pr({ body: CASES["C4-1"].body, approve: preview.data.hash }).code, 0);

  // One missing in both readings is still refused.
  c.mem.rendering.of = renderAsRead;
  assert.deepEqual(c.edit({ body: "## What\nCloses #6\n" }).data.problems, ["no `## How` section"]);
});

test("without a rendering, for lack of an API or a failure, lathe's own reading holds and the preview says so", (t) => {
  const c = withTemplate(t);
  const { body } = CASES["C4-1"];

  for (const of of [
    () => undefined,
    () => {
      throw new LthError("gh failed: rate limit", "wait");
    },
  ]) {
    c.mem.rendering.of = of;

    assert.deepEqual(c.pr({ body }).data.problems, ["no `## How` section"], "today's reading");
    assert.match(c.pr({ body: "## What\nCloses #6\n\n## How\ny\n" }).data.warning, /lathe's own reading/);
  }
});

test("a text goes to the forge's renderer only once the scanner found nothing in it", (t) => {
  const c = withTemplate(t);
  const token = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";

  // Lathe reads a heading missing too, which would ask the forge.
  assert.match(c.pr({ body: `## What\nCloses #6 ${token}\n` }).error!, /would publish/);
  assert.match(c.pr({ body: `## What\nCloses #6 ${token}\n\n## How\n` }).error!, /would publish/);
  assert.deepEqual(c.mem.rendering.asked, []);
});

test("without a template only the Risk section is checked, and a clean description warns of nothing", (t) => {
  const c = cycle(t);

  c.ready();
  assert.equal(c.pr({ body: prBody() }).data.warning, undefined);

  c.mem.rendering.of = () => "<h2>Problem</h2>";
  assert.match(c.pr({ body: prBody() }).data.warning, /Risk section/);
});

test("Risk shows only as a heading with lathe's own text under it, out of any code block, <details> or comment", () => {
  const risk = { tier: 2 as const, why: "sensitive paths (risk.tier2): a.txt", areas: [] };
  const warned = (html: string) => renderingOf({ name: "github", renderMarkdown: () => html }, "x", risk)().warning !== undefined;

  for (const shown of [
    RISK_SHOWN,
    `<div class="markdown-heading"><h2 class="heading-element">Risk</h2><a href="#risk"><svg></svg></a></div>${TIER}`,
    `<h2>Risk</h2><p>Mine.</p><h3>More</h3>${TIER}<h2>Next</h2>`,
    `<details><summary>s</summary><p>x</p></details>${RISK_SHOWN}`,
  ])
    assert.equal(warned(shown), false, shown);

  for (const hidden of [
    "",
    `<details>${RISK_SHOWN}</details>`,
    `<details><details>x</details>${RISK_SHOWN}</details>`,
    `<pre>${RISK_SHOWN}</pre>`,
    `<!-- ${RISK_SHOWN} -->`,
    `<p>Risk</p>${TIER}`,
    // The author's own heading shows and lathe's part of the section does not.
    `<h2>Risk</h2><details>${TIER}</details>`,
    `<h2>Risk</h2><p>Mine.</p><h2>Next</h2>${TIER}`,
  ])
    assert.equal(warned(hidden), true, hidden);
});

test("a template's headings are compared as rendered: its inline marks, and one it collapses itself, are no difference", () => {
  const html: Record<string, string> = {
    template: "<h2><code>npm</code> \u{1F4DD} Q&amp;A</h2><details><summary>s</summary><h3>More</h3></details>",
    same: `<h2><code>npm</code>  \u{1F4DD} q&amp;a</h2><details><h3>More</h3></details>${RISK_SHOWN}`,
    collapsed: `<details><h2><code>npm</code> \u{1F4DD} Q&amp;A</h2><h3>More</h3></details>${RISK_SHOWN}`,
  };
  const risk = { tier: 2 as const, why: "sensitive paths (risk.tier2): a.txt", areas: [] };
  const problems = (body: string) => renderingOf({ name: "github", renderMarkdown: (x) => html[x] }, body, risk, "template")().problems;

  assert.deepEqual(problems("same"), []);
  assert.deepEqual(problems("collapsed"), ["no `## npm \u{1F4DD} Q&A` section"]);
});

test("a heading's attributes never end its tag early", () => {
  assert.deepEqual(
    renderedHeadings("<h2 title=\"a > b\" id='x'>One</h2>").map((h) => h.words),
    ["One"],
  );
});
