import { test } from "node:test";
import assert from "node:assert/strict";
import { blankAllowed, entropy, scanChunk, type Private } from "../src/scanner.ts";

const priv: Private = {
  identity: ["Jane Roe", "jane@example.org", "jroe", "jane-laptop"],
  homes: ["/home/jroe", "/Users/jroe"],
  words: ["Project Falcon"],
  allow: [],
};

const kinds = (text: string, p: Private = priv) => scanChunk({ where: "x", text }, p).map((f) => f.kind);

test("secrets by pattern are found", () => {
  const fakes = [
    "-----BEGIN OPENSSH " + "PRIVATE KEY-----",
    "key AKIA" + "ABCDEFGHIJKLMNOP",
    "ghp_" + "a".repeat(36),
    "xoxb-" + "1234567890-abc",
    "sk-ant-" + "b".repeat(40),
  ];

  for (const text of fakes) assert.ok(kinds(text).length > 0, text);
});

test("a secret-looking value is found by its name and entropy, a plain one is not", () => {
  // Built from parts, so this file holds no secret-looking value for the scanner itself to find.
  assert.deepEqual(kinds("api_key = " + '"Zx8qL2vN9rT4mK7pW3sB"'), ["a secret-looking value"]);
  assert.deepEqual(kinds('token: "aaaaaaaaaaaaaaaaaaaa"'), []);
  assert.deepEqual(kinds("const tokenCount = computeTokens(input)"), []);
});

test("home paths, identity and the user's words are found as whole words", () => {
  assert.deepEqual(kinds("see /home/jroe/notes.md"), ["a home path"]);
  assert.deepEqual(kinds("written by Jane Roe"), ["the user's identity"]);
  assert.deepEqual(kinds("mail JANE@example.org"), ["the user's identity"]);
  assert.deepEqual(kinds("for project falcon only"), ["a word from the user's list"]);
  assert.deepEqual(kinds("jroeville and /home/jroey"), []);
});

test("allowed strings are not findings", () => {
  assert.deepEqual(kinds("github.com/jroe/tool", { ...priv, allow: ["jroe/tool"] }), []);
});

test("a finding says the kind and where, never the value", () => {
  const [f] = scanChunk({ where: "src/a.ts", line: 10, text: "ok\nok\nghp_" + "c".repeat(36) }, priv);

  assert.equal(f!.where, "src/a.ts:12");
  assert.ok(!JSON.stringify(f).includes("ghp_"));
});

test("entropy", () => {
  assert.equal(entropy("aaaa"), 0);
  assert.ok(entropy("Zx8qL2vN9rT4mK7p") > 3.5);
});

test("code that reads a secret from elsewhere is not a secret-looking value", () => {
  for (const text of [
    "const token = process.env.GITHUB_TOKEN;",
    "const apiKey = config.getApiKeyFromEnvironment();",
    "author: Jane.Doe-Contributor",
  ]) {
    assert.deepEqual(kinds(text, { ...priv, identity: [] }), [], text);
  }

  assert.deepEqual(kinds("API_KEY=" + "Zx8qL2vN9rT4mK7pW3sB"), ["a secret-looking value"]);
});

test("allowed strings are blanked, keeping lengths", () => {
  assert.equal(blankAllowed("see jroe/tool here", ["jroe/tool"]), "see           here");
});

test("unquoted literal secrets in YAML, export lines and env files with comments are found", () => {
  const value = "s3cr3tP4ssw0rd" + "XyZ12q";

  for (const text of [`  POSTGRES_PASSWORD: ${value}`, `password: ${value}`, `export API_KEY=${value}`, `API_TOKEN=${value} # prod`]) {
    assert.deepEqual(kinds(text, { ...priv, identity: [] }), ["a secret-looking value"], text);
  }

  assert.deepEqual(kinds("const token = SOME_CONSTANT_NAME_HERE;", { ...priv, identity: [] }), []);
});
