import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { capture, pageUrl } from "../src/capture.ts";
import { screenshotsOf } from "../src/screenshots.ts";
import { notes } from "../src/doctor.ts";
import { onPath } from "../src/paths.ts";
import { call, cycle } from "./harness.ts";
import { lth, tempDir } from "./helpers.ts";

type T = Parameters<typeof cycle>[0];

/** What a PNG file starts with; the fake browser writes it, then the URL it was given. */
const PNG = "\\211PNG\\r\\n\\032\\n";

/** Saves the "picture" at its last argument, after recording every argument. */
const SAVES = `for last; do url="$file"; file="$last"; done; printf '${PNG}%s' "$url" > "$file"`;

/** A started task, on a PATH with only git, node and sh, and a stand-in for `playwright` that runs `script`. */
function app(t: T, script?: string) {
  const c = cycle(t);
  const bin = tempDir(t);
  const log = join(bin, "asked");

  c.start();
  c.config("env.url", "http://localhost:3000");

  for (const program of ["git", "node", "sh"]) symlinkSync(onPath(program)!, join(bin, program));

  if (script !== undefined)
    writeFileSync(join(bin, "playwright"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\n${script}\n`, { mode: 0o755 });

  process.env.PATH = bin;

  const shots = join(c.dir(), "screenshots");

  return {
    ...c,
    bin,
    shots,
    take: (path = "/", name: string | undefined = "home", view: { width?: string; scheme?: string } = {}) =>
      call(() => capture("6", path, name, c.repo, view)),
    asked: () => (existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n") : undefined),
    saved: () => (existsSync(shots) ? readdirSync(shots).filter((f) => !f.startsWith(".")) : []),
  };
}

test("lth capture saves a page of env.url in the task's folder, in a browser that reaches this machine only", (t) => {
  const a = app(t, SAVES);
  const r = a.take("/settings?tab=team", "team-settings");
  const file = join(a.shots, "team-settings.png");

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.deepEqual(r.data, {
    file,
    name: "team-settings",
    url: "http://localhost:3000/settings?tab=team",
    width: 1280,
    scheme: "light",
    replaced: false,
  });
  assert.match(readFileSync(file, "utf8"), /http:\/\/localhost:3000\/settings\?tab=team$/);
  assert.equal(statSync(a.shots).mode & 0o777, 0o700);
  assert.deepEqual(
    a.saved().filter((f) => !f.startsWith(".")),
    ["team-settings.png"],
    "nothing else is left",
  );

  // Everything but this machine goes through a proxy nothing listens on, whatever the page asks for or redirects to.
  const asked = a.asked()!;

  assert.equal(asked[0], "screenshot");
  assert.equal(asked[asked.indexOf("--proxy-server") + 1], "http://127.0.0.1:9");
  assert.equal(asked[asked.indexOf("--proxy-bypass") + 1], "<-loopback>,localhost,*.localhost,127.0.0.1,[::1]");

  assert.match(a.events(), /"event":"capture","name":"team-settings","width":1280,"scheme":"light","ok":true/);
  assert.doesNotMatch(a.events(), /tab=team/, "the page's address is not logged");
  assert.equal(a.take("/", "team-settings").data.replaced, true);
});

test("a page's address is read under env.url, and one of another origin is refused", () => {
  assert.equal(pageUrl("http://localhost:3000/app", "settings"), "http://localhost:3000/app/settings");
  assert.equal(pageUrl("http://localhost:3000/app", "/settings"), "http://localhost:3000/settings");
  assert.equal(pageUrl("http://app.localhost:3000", "#/a b"), "http://app.localhost:3000/#/a%20b");
  assert.equal(pageUrl("http://localhost:3000", "http://localhost:3000/x"), "http://localhost:3000/x");

  for (const path of [
    "https://example.com/",
    "//example.com/",
    "\\\\example.com\\x",
    "http://localhost:3000@example.com/",
    "http://localhost:4000/",
    "file:///etc/passwd",
    "blob:http://localhost:3000/x",
    "javascript:alert(1)",
    "http://[",
  ])
    assert.throws(() => pageUrl("http://localhost:3000", path), { code: 3 }, path);
});

test("lth capture starts no browser without an env.url, with one that is not local, or with a name it cannot keep", (t) => {
  const a = app(t, SAVES);

  assert.equal(a.take("https://example.com/").code, 3);

  a.config("env.url", "https://example.com");
  assert.equal(a.take().code, 3);

  a.config("env.url", "");

  const unset = a.take();

  assert.equal(unset.code, 3);
  assert.match(unset.hint!, /lth config set env\.url/);

  a.config("env.url", "http://localhost:$PORT");
  assert.equal(a.take().code, 3, "a port only a shell could fill in");

  a.config("env.url", "http://localhost:3000");

  for (const name of ["../../state", "a/b", ".hidden", "", "Two Words", "x".repeat(81)]) assert.equal(a.take("/", name).ok, false, name);

  assert.equal(call(() => capture("6", "/", undefined, a.repo)).ok, false);
  assert.equal(a.asked(), undefined);
  assert.deepEqual(a.saved(), []);
});

test("without Playwright, lth capture and lth doctor say how to install it", (t) => {
  const a = app(t);
  const note = () => notes(a.repo).find((n) => n.name === "screenshots");
  const r = a.take();

  assert.equal(r.code, 3);
  assert.match(r.hint!, /npm install -g playwright && playwright install chromium/);
  assert.equal(note()?.ok, false);
  assert.match(note()!.detail, /npm install -g playwright && playwright install chromium/);

  writeFileSync(join(a.bin, "playwright"), "#!/bin/sh\n", { mode: 0o755 });
  assert.equal(note()?.ok, true);
});

test("a Playwright with no Chromium says to install it", (t) => {
  const r = app(t, 'echo "Error: Executable doesn\'t exist at /x/chrome" >&2; exit 1').take();

  assert.equal(r.code, 3);
  assert.match(r.hint!, /playwright install chromium/);
});

test("a page that does not open leaves the earlier screenshot as it was, and what the browser said is given", (t) => {
  const a = app(t, SAVES);

  a.take();

  const before = readFileSync(join(a.shots, "home.png"));

  for (const script of [
    "echo half > \"$file\"; echo 'net::ERR_CONNECTION_REFUSED' >&2; exit 1",
    "echo 'not a picture' > \"$file\"; echo net::ERR_CONNECTION_REFUSED",
    "echo net::ERR_CONNECTION_REFUSED",
  ]) {
    writeFileSync(join(a.bin, "playwright"), `#!/bin/sh\nfor file; do :; done\n${script}\n`, { mode: 0o755 });

    const r = a.take();

    assert.equal(r.code, 3, script);
    assert.match(r.data.output, /ERR_CONNECTION_REFUSED/);
    assert.match(r.hint!, /lth env up/);
    assert.deepEqual(a.saved(), ["home.png"]);
    assert.deepEqual(readFileSync(join(a.shots, "home.png")), before);
  }
});

test("lth capture needs the issue, the page and the name", (t) => {
  const dir = tempDir(t);

  mkdirSync(join(dir, "x"));

  for (const args of [[], ["6"], ["6", "/"]]) assert.equal(lth(dir, process.env, "capture", ...args).code, 1);
});

test("lth capture takes a page at the width and colour scheme asked for, and keeps them with the screenshot", (t) => {
  const a = app(t, SAVES);
  const arg = (flag: string) => a.asked()![a.asked()!.indexOf(flag) + 1];

  a.take("/", "home");
  assert.equal(arg("--viewport-size"), "1280, 800");
  assert.equal(arg("--color-scheme"), "light");

  const r = a.take("/", "home-phone-dark", { width: "375", scheme: "dark" });

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.data.width, 375);
  assert.equal(r.data.scheme, "dark");
  assert.equal(arg("--viewport-size"), "375, 800");
  assert.equal(arg("--color-scheme"), "dark");
  assert.match(a.events(), /"event":"capture","name":"home-phone-dark","width":375,"scheme":"dark","ok":true/);

  const views = Object.fromEntries(screenshotsOf(a.dir()).map((s) => [s.name, s.view]));

  assert.deepEqual(views, { home: { width: 1280, scheme: "light" }, "home-phone-dark": { width: 375, scheme: "dark" } });

  // The same name taken again keeps the new view.
  a.take("/", "home-phone-dark", { scheme: "dark" });
  assert.deepEqual(screenshotsOf(a.dir()).find((s) => s.name === "home-phone-dark")!.view, { width: 1280, scheme: "dark" });
});

test("lth capture refuses a width or a scheme it does not take, before any browser starts", (t) => {
  const a = app(t, SAVES);

  for (const view of [{ width: "319" }, { width: "3841" }, { width: "375px" }, { width: "" }, { scheme: "sepia" }, { scheme: "" }]) {
    const r = a.take("/", "home", view);

    assert.equal(r.code, 1, JSON.stringify(view));
    assert.match(r.hint!, /--width 375|--scheme dark/);
  }

  assert.equal(a.asked(), undefined);
  assert.deepEqual(a.saved(), []);
});
