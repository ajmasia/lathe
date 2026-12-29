import { test } from "node:test";
import assert from "node:assert/strict";
import { cycle, prBody } from "./harness.ts";
import { RISK, onBase } from "./harness-deliver.ts";
import { bodyProblems } from "../src/deliver-pr.ts";
import { templateProblems } from "../src/deliver-template.ts";
import { withoutComments } from "../src/markdown.ts";

const TEMPLATE = "## What <!-- one line -->\n\n<!--\n## Not a heading\n-->\n\n### Checklist\n- [ ] Tests\n\n```\n## A sample\n```\n";

const FILLED = "## what\nThe change.\n\nCloses #6\n\n### Checklist\n- [x] Tests\n";

test("a repo's template is in the preview and its headings are asked for instead of lathe's sections, with Closes and Risk kept", (t) => {
  const c = cycle(t);

  onBase(c, { ".github/Pull_Request_Template.md": TEMPLATE });
  c.ready();

  const template = { path: ".github/Pull_Request_Template.md", text: TEMPLATE };
  const refused = c.pr({ body: prBody().replace("Closes #6", "<!-- Closes #6 -->") });

  assert.equal(refused.code, 3);
  assert.equal(refused.data.hash, undefined);
  assert.deepEqual(refused.data.problems, ["no `## What` section", "no `### Checklist` section", "no `Closes #6` in the description"]);
  assert.deepEqual(refused.data.template, template, "given with the refusal too: the description is written from it");

  const preview = c.pr({ body: FILLED });

  assert.deepEqual(preview.data.template, template);
  assert.equal(preview.data.body, `${FILLED}\n## Risk\n${RISK("a.txt")}`);
  assert.equal(c.pr({ body: FILLED, approve: preview.data.hash }).code, 0);

  // lth pr edit holds the new description to the same headings.
  assert.deepEqual(c.edit({ body: "Closes #6\n\n## What\nx\n" }).data.problems, ["no `### Checklist` section"]);
  assert.ok(c.edit({ body: FILLED.replace("The change.", "Another.") }).data.hash);
});

test("a folder of several templates uses none, and the preview says so", (t) => {
  const c = cycle(t);

  onBase(c, { ".github/PULL_REQUEST_TEMPLATE/bug.md": "## Bug\n", ".github/PULL_REQUEST_TEMPLATE/feature.md": "## Feature\n" });
  c.ready();

  const preview = c.pr();

  assert.ok(preview.data.hash, "lathe's own sections hold");
  assert.equal(preview.data.template, undefined);
  assert.deepEqual(preview.data.templatesNotUsed, [".github/PULL_REQUEST_TEMPLATE/bug.md", ".github/PULL_REQUEST_TEMPLATE/feature.md"]);
  assert.match(preview.error ?? "", /several pull request templates/, "the user must see that none was followed");
  assert.equal(c.pr({ body: FILLED }).data.hash, undefined);
});

test("the template is the base's: the task's own change to it does not loosen what its pull request is held to", (t) => {
  const c = cycle(t);

  onBase(c, { "docs/pull_request_template.md": "## What\n" });
  c.start();
  c.criteria();
  c.commit("docs/pull_request_template.md", "## Loosened\n");
  c.move("6", "aligned", "building", "built");
  c.judge();
  c.review("code");
  c.review("security");
  c.push();

  assert.equal(c.pr({ body: FILLED }).data.template.text, "## What\n");
});

test("a template's headings are held to its order, a repeated one as many times as it has it", () => {
  const template = "## A\n## B\n## A\n";

  assert.deepEqual(templateProblems("## A\n## Extra\n## B\n## a ##\n", template), []);
  assert.deepEqual(templateProblems("## A\n## B\n", template), ["no `## A` section"]);
  assert.deepEqual(templateProblems("## A\n## A\n## B\n", template), ["the template's sections are not in its order: ## A, ## B, ## A"]);
  assert.deepEqual(templateProblems("## A\n```\n## B\n```\n## A\n", template), ["no `## B` section"]);
  // A code span in three backticks on one line opens no fence.
  assert.deepEqual(templateProblems("## A\n```npm test```\n## B\n## A\n", template), []);
});

test("a comment's opening shown as code hides nothing after it, and a real comment still does", () => {
  const rest = "\n\nCloses #6\n\n## Solution\nx\n\n## Testing\nx\n\n## How to revert\nx\n";

  for (const shown of [
    "The `<!--` marker.",
    "The `` a ` <!-- `` marker.",
    "```html\n<!-- open\n```",
    "~~~\n<!--\n~~~",
    "An escaped \\<!-- one.",
    "Such as:\n\n    <!-- open",
  ])
    assert.deepEqual(bodyProblems(`## Problem\n${shown}${rest}`, "Closes #6"), [], shown);

  assert.equal(withoutComments("a <!-- `x\ny` --> b"), "a  b");
  assert.equal(withoutComments("a\n<!--\n```\n\n## No\n--> b"), "a\n b");
  assert.equal(withoutComments("a\n<!-- never closed\n\nCloses #6"), "a\n", "one that starts a line runs to the end");
  assert.equal(withoutComments("one ` alone <!-- c -->\n"), "one ` alone \n");
});

test("a template's headings underlined with = or - are checked as # and ## ones, in either form (#248)", () => {
  const template = "What <!-- one line -->\n===\n\nHow it\nwas tested\n---\n";

  assert.deepEqual(templateProblems("x\n", template), ["no `# What` section", "no `## How it was tested` section"]);
  assert.deepEqual(templateProblems("# What\nx\n\n## how it was tested\ny\n", template), []);
  assert.deepEqual(templateProblems("What\n=\nx\n\nHow it was tested\n------\ny\n", "# What\n## How it was tested\n"), []);

  // A line under anything but a paragraph is a rule, or text: no heading to ask for.
  for (const rule of [
    "text\n\n---\n",
    "- item\n---\n",
    "> quote\nmore\n---\n",
    "```\ncode\n---\n```\n",
    "<!--\nx\n---\n-->\n",
    "  <!-- x -->\n---\n",
    "# A\n---\n",
    "***\n---\n",
    "| Q | A |\n|---|---|\n| Bug fix? | |\n---\n",
  ])
    assert.deepEqual(templateProblems("# A\n", rule), [], rule);
});
