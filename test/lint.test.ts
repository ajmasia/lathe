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
