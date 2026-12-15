import { test } from "node:test";
import assert from "node:assert/strict";
import { issueNumber, literalReplace, nfc, parseBool, parseOptions, sameName } from "../src/text.ts";

test('"false" and other words stay what they say', () => {
  assert.equal(parseBool("false"), false);
  assert.equal(parseBool("FALSE"), false);
  assert.equal(parseBool("no"), false);
  assert.equal(parseBool("0"), false);
  assert.equal(parseBool("true"), true);
  assert.equal(parseBool("yes"), true);
  assert.throws(() => parseBool("maybe"), /true or false/);
  assert.throws(() => parseBool(""), /true or false/);
});

test("#4, ##4 and 4 mean issue 4; anything else is refused", () => {
  for (const ref of ["4", "#4", "##4", " #4 "]) assert.equal(issueNumber(ref), 4, ref);

  for (const ref of ["", "#", "4a", "#-4", "0", "#0", "1e3", "4.0", "0x4", "###"]) {
    assert.throws(() => issueNumber(ref), /issue number/, ref);
  }
});

test("$& and other replacement patterns are literal", () => {
  assert.equal(literalReplace("a {x} b", "{x}", "$&$1$$"), "a $&$1$$ b");
  assert.equal(literalReplace("{x}{x}", "{x}", "$'"), "$'$'");
});

test("names in different Unicode normalisations compare equal", () => {
  const nfd = "répö";
  const composed = "répö";

  assert.notEqual(nfd, composed);
  assert.ok(sameName(nfd, composed));
  assert.equal(nfc(nfd), composed);
});

const spec = { usage: "lth x [--base <branch>] [--dry-run]", values: ["base"], flags: ["dry-run"] };

test("options: values and flags as the usage gives them", () => {
  const plain = (r: ReturnType<typeof parseOptions>) => ({ positional: r.positional, values: { ...r.values }, flags: { ...r.flags } });

  assert.deepEqual(plain(parseOptions(["a", "--base", "main", "--dry-run", "b"], spec)), {
    positional: ["a", "b"],
    values: { base: "main" },
    flags: { "dry-run": true },
  });
  assert.deepEqual(plain(parseOptions(["--", "--base"], spec)), { positional: ["--base"], values: {}, flags: {} });
});

test("options: a value option without a value is refused", () => {
  assert.throws(() => parseOptions(["--base"], spec), /--base needs a value/);
  assert.throws(() => parseOptions(["--base", "--dry-run"], spec), /--base needs a value/);
  assert.throws(() => parseOptions(["--base", ""], spec), /--base needs a value/);
});

test("options: unknown options, --x=v forms and repeated values are refused", () => {
  assert.throws(() => parseOptions(["--nope"], spec), /unknown option --nope/);
  assert.throws(() => parseOptions(["-x"], spec), /unknown option -x/);
  assert.throws(() => parseOptions(["--base=main"], spec), /--base main/);
  assert.throws(() => parseOptions(["--base", "a", "--base", "b"], spec), /once/);
  assert.throws(() => parseOptions(["--dry-run=yes"], spec), /unknown option/);
});

test("options: a list option is given as many times as needed, in order, and still needs a value", () => {
  const lists = { usage: "lth x [--label <l>]...", values: ["title"], flags: [], lists: ["label"] };
  const r = parseOptions(["--label", "a", "--title", "t", "--label", "b"], lists);

  assert.deepEqual([...r.lists.label!], ["a", "b"]);
  assert.equal(r.values.title, "t");
  assert.deepEqual(Object.keys(parseOptions([], lists).lists), []);
  assert.throws(() => parseOptions(["--label"], lists), /--label needs a value/);
  assert.throws(() => parseOptions(["--label=a"], lists), /--label a/);
});

test("options: prototype names are never options", () => {
  assert.throws(() => parseOptions(["--__proto__", "x"], { usage: "", values: [], flags: [] }), /unknown option/);

  const r = parseOptions([], spec);

  assert.equal(Object.getPrototypeOf(r.values), null);
});
