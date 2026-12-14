import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { ESLint } from "eslint";

const root = join(import.meta.dirname, "..");

const packed = `#!/usr/bin/env node
import { a } from "./a.ts";
const value = a(1);
if (value) {
  console.log(value);
}
export function f(x: number): number {
  const y = x + 1;
  if (y > 2) return y;
  return 0;
}
`;

const spaced = `#!/usr/bin/env node

import { a } from "./a.ts";

const value = a(1);

if (value) {
  console.log(value);
}

export function f(x: number): number {
  const y = x + 1;

  if (y > 2) return y;

  return 0;
}
`;

const testStyle = `import { test } from "node:test";

test("x", () => {
  const ok = run();
  assert.equal(ok, 0);
  const bad = run();
  assert.equal(bad, 1);
});
`;

async function lint(code: string, fix = false) {
  const eslint = new ESLint({ cwd: root, fix });
  const [result] = await eslint.lintText(code, { filePath: join(root, "src", "sample.ts") });

  return result!;
}

test("packed code fails the spacing rules", async () => {
  const result = await lint(packed);
  const rules = new Set(result.messages.map((m) => m.ruleId));

  assert.ok(rules.has("@stylistic/padding-line-between-statements"), JSON.stringify(result.messages));
  assert.ok(rules.has("lathe/blank-after-shebang"), JSON.stringify(result.messages));
});

test("the fix lays packed code out in blocks", async () => {
  const result = await lint(packed, true);

  assert.equal(result.output, spaced);
});

test("spaced code passes", async () => {
  const result = await lint(spaced);

  assert.deepEqual(result.messages, []);
});

test("declarations, then assertions, then the next action are blocks", async () => {
  const result = await lint(testStyle, true);

  assert.match(
    result.output ?? "",
    /const ok = run\(\);\n\n {2}assert\.equal\(ok, 0\);\n\n {2}const bad = run\(\);\n\n {2}assert\.equal\(bad, 1\);/,
  );
});

test("review 1: exported declarations, types and interfaces are blocks too", async () => {
  const result = await lint("g();\nexport const a = 1;\ng();\ntype T = string;\ng();\n", true);

  assert.equal(result.output, "g();\n\nexport const a = 1;\n\ng();\n\ntype T = string;\n\ng();\n");
});

test("review 1: a CRLF file with its blank line after the shebang passes the shebang rule", async () => {
  const result = await lint("#!/usr/bin/env node\r\n\r\ng();\r\n");

  assert.ok(!result.messages.some((m) => m.ruleId === "lathe/blank-after-shebang"), JSON.stringify(result.messages));
});

test("review 1: a CRLF file without it gets a CRLF blank line", async () => {
  const result = await lint("#!/usr/bin/env node\r\ng();\r\n", true);

  assert.equal(result.output, "#!/usr/bin/env node\r\n\r\ng();\r\n");
});

test("review 2: exported classes and plain exports keep their blank lines", async () => {
  const result = await lint("const a = 1;\nexport class C {\n  x = a;\n}\nconst b = 2;\nexport { b };\n", true);

  assert.equal(result.output, "const a = 1;\n\nexport class C {\n  x = a;\n}\n\nconst b = 2;\n\nexport { b };\n");
});

test("review 2: a run of exports may stay together", async () => {
  const code = "export const a = 1;\nexport const b = 2;\n";
  const result = await lint(code);

  assert.deepEqual(result.messages, []);
});

test("review 3: a class that is not exported is a block too", async () => {
  const result = await lint("g();\nclass C {\n  x = 1;\n}\nnew C();\n", true);

  assert.equal(result.output, "g();\n\nclass C {\n  x = 1;\n}\n\nnew C();\n");
});

test("review 3: an enum that is not exported is a block too", async () => {
  const result = await lint("g();\nenum E {\n  A,\n}\ng();\n", true);

  assert.equal(result.output, "g();\n\nenum E {\n  A,\n}\n\ng();\n");
});
