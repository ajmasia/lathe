import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const folder = join(import.meta.dirname, "..", "docs", "decisions");

const records = () =>
  readdirSync(folder)
    .filter((f) => /^\d{4}-.*\.md$/.test(f))
    .map((file) => {
      const text = readFileSync(join(folder, file), "utf8");

      return { file, n: file.slice(0, 4), status: /^- Status: (.*)$/m.exec(text)?.[1] ?? "" };
    });

test("every decision record is in the index", () => {
  const index = readFileSync(join(folder, "README.md"), "utf8");

  for (const { file } of records()) assert.ok(index.includes(`(${file})`), `${file} is not in docs/decisions/README.md`);
});

test("a record that amends another is named in that one's status", () => {
  const all = records();

  for (const { n, status } of all) {
    for (const [, amended] of status.matchAll(/\bamends ADR (\d{4})/g)) {
      const target = all.find((r) => r.n === amended);

      assert.ok(target, `ADR ${n} amends ADR ${amended!}, which does not exist`);

      // Only records written since this rule: older ones were amended without saying so.
      if (Number(n) >= 18)
        assert.match(target.status, new RegExp(`amended by ADR ${n}`), `ADR ${amended!} does not say it is amended by ADR ${n}`);
    }
  }
});
