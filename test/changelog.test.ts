import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkChanges, gather, parseFragment, release, releaseNotes } from "../scripts/changelog.ts";

const changelog = `# Changelog

Intro.

## [Unreleased]

### Fixed

- An old fix
  wrapped over two lines.

### Added

- An old feature.

## [0.0.1] - 2026-01-01

### Added

- The first one.
`;

function repo(fragments: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "lth-changelog-"));

  writeFileSync(join(root, "CHANGELOG.md"), changelog);
  mkdirSync(join(root, "changes"));

  for (const [name, text] of Object.entries(fragments)) writeFileSync(join(root, "changes", name), text);

  return root;
}

test("a fragment is named by its issue, its first line the section and the rest its entries", () => {
  assert.deepEqual(parseFragment("12.md", "Fixed\n- A fix\n  wrapped.\n\n"), [
    {
      issue: 12,
      section: "Fixed",
      entries: "- A fix\n  wrapped.",
    },
  ]);

  for (const [name, text] of [
    ["12.md", "Broken\n- A fix.\n"],
    ["12.md", "fixed\n- A fix.\n"],
    ["12.md", "Fixed\n\n  \n"],
    ["12.md", "Fixed"],
    ["notes.md", "Fixed\n- A fix.\n"],
    ["12.txt", "Fixed\n- A fix.\n"],
    ["12.md", "Added\n- One.\n### Fixed\n- Two.\n"],
    ["12.md", "Added\n- One.\n## [9.9.9]\n"],
    ["12.md", "Added\n- One.\nFixed\n- Two.\nAdded\n- Three.\n"],
    ["12.md", "Added\n- One.\nFixed\n\nChanged\n- Two.\n"],
    ["12.md", "Added\n- One.\nFixed\n"],
    ["12.md", "Added\n- One.\nfixed\n- Two.\n"],
    ["12.md", "Added\n- One.\nFIXED \n- Two.\n"],
  ] as const)
    assert.throws(() => parseFragment(name, text), /changes\//, `${name}: ${JSON.stringify(text)}`);
});

test("a fragment may hold several sections, each line that is only a section's name starting the next", () => {
  assert.deepEqual(parseFragment("12.md", "Added\n\n- One,\n  wrapped.\n\nFixed\n\n- Two.\n- Three.\n"), [
    { issue: 12, section: "Added", entries: "- One,\n  wrapped." },
    { issue: 12, section: "Fixed", entries: "- Two.\n- Three." },
  ]);

  assert.deepEqual(parseFragment("13.md", "Added\n- The board shows a column named\n  Fixed\n  for closed work.\n"), [
    { issue: 13, section: "Added", entries: "- The board shows a column named\n  Fixed\n  for closed work." },
  ]);

  const root = repo({ "12.md": "Added\n- Twelve added.\nFixed\n- Twelve fixed.\n", "4.md": "Fixed\n- Four.\n" });

  assert.equal(release(root, "0.1.0", "2026-12-18").ok, true);

  const version = releaseNotes(readFileSync(join(root, "CHANGELOG.md"), "utf8"), "0.1.0");

  assert.match(version, /### Added\n\n- An old feature\.\n- Twelve added\.\n/);
  assert.match(version, /### Fixed\n\n- An old fix\n {2}wrapped over two lines\.\n- Four\.\n- Twelve fixed\.$/);
  assert.doesNotMatch(version, /^Fixed$/m);
});

test("a fragment naming a section twice, or one with no entry, stops the release and changes nothing", () => {
  for (const text of ["Added\n- One.\nAdded\n- Two.\n", "Added\n- One.\nFixed\n"]) {
    const root = repo({ "12.md": text });
    const result = release(root, "0.1.0", "2026-12-18");

    assert.equal(result.ok, false, text);
    assert.match(result.message, /changes\/12\.md/);
    assert.equal(readFileSync(join(root, "CHANGELOG.md"), "utf8"), changelog);
    assert.ok(existsSync(join(root, "changes", "12.md")));
  }
});

test("gathering puts each fragment after what Unreleased held, by section, under the version", () => {
  const fragments = [
    ...parseFragment("30.md", "Added\n- Thirty.\n"),
    ...parseFragment("4.md", "Fixed\n- Four.\n"),
    ...parseFragment("7.md", "Security\n- Seven.\n"),
    ...parseFragment("5.md", "Added\n- Five.\n"),
  ];

  assert.equal(
    gather(changelog, fragments, "0.1.0", "2026-12-18"),
    `# Changelog

Intro.

## [Unreleased]

## [0.1.0] - 2026-12-18

### Added

- An old feature.
- Five.
- Thirty.

### Fixed

- An old fix
  wrapped over two lines.
- Four.

### Security

- Seven.

## [0.0.1] - 2026-01-01

### Added

- The first one.
`,
  );
});

test("gathering refuses a version that is not SemVer or is already in the changelog", () => {
  const fragments = [...parseFragment("4.md", "Fixed\n- Four.\n")];

  assert.throws(() => gather(changelog, fragments, "v1", "2026-12-18"), /version/);
  assert.throws(() => gather(changelog, fragments, "0.0.1", "2026-12-18"), /0\.0\.1/);
  assert.throws(() => gather("# Changelog\n", fragments, "0.1.0", "2026-12-18"), /Unreleased/);
  assert.throws(
    () => gather(changelog.replace("## [Unreleased]\n", "## [Unreleased]\n\n- A loose entry.\n"), fragments, "0.1.0", "2026-12-18"),
    /Unreleased/,
    "text outside a section is refused, never lost",
  );
});

test("a release writes the changelog and removes the fragments", () => {
  const root = repo({ "4.md": "Fixed\n- Four.\n", "5.md": "Added\n- Five.\n" });
  const result = release(root, "0.1.0", "2026-12-18");

  assert.deepEqual(result, { ok: true, message: "0.1.0: 2 fragments gathered into CHANGELOG.md" });
  assert.match(
    readFileSync(join(root, "CHANGELOG.md"), "utf8"),
    /## \[0\.1\.0\] - 2026-12-18\n\n### Added\n\n- An old feature\.\n- Five\./,
  );
  assert.equal(existsSync(join(root, "changes")), false);
});

test("a release with no fragments, or an invalid one, changes nothing", () => {
  for (const fragments of [{}, { "4.md": "Fixed\n- Four.\n", "5.md": "Later\n- Five.\n" }] as Record<string, string>[]) {
    const root = repo(fragments);
    const result = release(root, "0.1.0", "2026-12-18");

    assert.equal(result.ok, false);
    assert.equal(readFileSync(join(root, "CHANGELOG.md"), "utf8"), changelog);

    for (const name of Object.keys(fragments)) assert.ok(existsSync(join(root, "changes", name)), name);
  }

  assert.match(release(repo({}), "0.1.0", "2026-12-18").message, /no fragments/);
  assert.match(release(repo({ "5.md": "Later\n- Five.\n" }), "0.1.0", "2026-12-18").message, /changes\/5\.md/);
});

test("only a release branch may change CHANGELOG.md, and an empty list of files is refused", () => {
  assert.equal(checkChanges("feat/144-fragments", "src/a.ts\nchanges/144.md\n").ok, true);
  assert.equal(checkChanges("feat/144-fragments", "src/a.ts\nCHANGELOG.md\n").ok, false);
  assert.equal(checkChanges("release/0.1.0", "CHANGELOG.md\nchanges/144.md\n").ok, true);
  assert.equal(checkChanges("fix/release/x", "CHANGELOG.md\n").ok, false);
  assert.equal(checkChanges("feat/1-x", "docs/CHANGELOG.md\n").ok, true);
  assert.equal(checkChanges("feat/1-x", "\n").ok, false, "a failed git diff lists nothing: never a pass");
});

test("a version's release notes are its section, up to the next version or the end of the file", () => {
  const released = gather(changelog, [...parseFragment("4.md", "Fixed\n- Four.\n")], "0.1.0", "2026-12-18");

  assert.equal(
    releaseNotes(released, "0.1.0"),
    "### Added\n\n- An old feature.\n\n### Fixed\n\n- An old fix\n  wrapped over two lines.\n- Four.",
  );
  assert.equal(releaseNotes(released, "0.0.1"), "### Added\n\n- The first one.");
});

test("release notes are refused for a version that is not in the changelog", () => {
  for (const version of ["9.9.9", "0.0", "0.0.10", "Unreleased", "v0.0.1"])
    assert.throws(() => releaseNotes(changelog, version), /is not in CHANGELOG\.md/, version);
});
