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

test("mentions in text by others are quoted, so showing or quoting it notifies nobody", () => {
  assert.equal(flatten("ping @jroe and @org/team, mail a@b.c"), "ping `@jroe` and `@org/team`, mail a@b.c");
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
  assert.equal(issue.inline, "Ping `@jroe` second line");
  assert.equal(issue.body, "Ping @jroe\nsecond line");
  assert.equal(issue.comments[0]!.byOthers, true);
  assert.equal(issue.comments[1]!.byOthers, false);
  assert.equal(issue.comments[1]!.inline, undefined);
});
