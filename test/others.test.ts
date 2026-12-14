import { test } from "node:test";
import assert from "node:assert/strict";
import { flatten, markIssue } from "../src/others.ts";
import { ghState } from "./trackers.ts";

test("text by others is flattened to one safe line", () => {
  assert.equal(flatten("first\nsecond\r\n\tthird"), "first second third");
  assert.equal(flatten("bell\u0007 and escape\u001b[31m red"), "bell and escape[31m red");
  assert.equal(flatten("bidi \u202Eevil\u202C text"), "bidi evil text");
  assert.equal(flatten("x".repeat(300)).length, 200);
  assert.ok(flatten("x".repeat(300)).endsWith("…"));
});

test("mentions in text by others are disarmed with a full-width at sign, so showing or quoting it notifies nobody", () => {
  assert.equal(flatten("ping @jroe and @org/team, mail a@b.c"), "ping \uFF20jroe and \uFF20org/team, mail a@b.c");
});

test("an issue marks what others wrote and gives it an inline line; the viewer's own text is not marked", () => {
  const raw = ghState(2).issues["owner/repo#6"];
  const issue = markIssue(
    {
      id: "6",
      title: raw.title,
      url: "https://github.com/owner/repo/issues/6",
      state: "open",
      author: raw.user,
      body: raw.body,
      labels: raw.labels,
      comments: raw.comments.map((c) => ({ id: String(c.id), author: c.user, body: c.body, createdAt: c.created_at })),
    },
    "jroe",
  );

  assert.equal(issue.byOthers, true);
  assert.equal(issue.inline, "Ping \uFF20jroe second line");
  assert.equal(issue.body, "Ping @jroe\nsecond line");
  assert.equal(issue.comments[0]!.byOthers, true);
  assert.equal(issue.comments[1]!.byOthers, false);
  assert.equal(issue.comments[1]!.inline, undefined);
});

test("no Markdown form leaves a live mention: code spans, escaped backticks and backtick runs alike", () => {
  for (const text of ["see `cc @alice` here", "\\` @alice \\`", "``` @alice `", "``x` @alice ``", "x".repeat(195) + " @alice"]) {
    assert.ok(!/(^|[^\w@])@[A-Za-z0-9]/.test(flatten(text)), text);
  }
});

test("the title of an issue by others gets its own safe line", () => {
  const issue = markIssue(
    { id: "1", title: "Hi @bob \u202Eevil", url: "u", state: "open", author: "other", body: "b", labels: [], comments: [] },
    "me",
  );

  assert.equal(issue.inlineTitle, "Hi \uFF20bob evil");
});

test("a second at sign and an at sign written as an entity are disarmed too", () => {
  assert.equal(flatten("@@alice"), "@\uFF20alice");
  assert.equal(flatten("&#64;bob &#x40;carol &commat;dave"), "\uFF20bob \uFF20carol \uFF20dave");
});

test("the cut never splits a character", () => {
  const cut = flatten("a".repeat(198) + "\u{1F600}@bob");

  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(cut));
  assert.equal(Array.from(cut).length, 200);
});

test("invisible characters that hide text are removed: tag characters, joiners, marks, variation selectors, fillers", () => {
  const tags = (text: string) => Array.from(text, (c) => String.fromCodePoint(0xe0000 + c.codePointAt(0)!)).join("");

  assert.equal(flatten("ok" + tags("run rm")), "ok");
  assert.equal(flatten("a\u2060b\u061Cc\uFE0Fd\u{E0100}e"), "abcde");
  assert.equal(flatten("x\u3164\u115Fy"), "xy");
});
