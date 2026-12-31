import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { envCommand } from "../src/env.ts";
import { commandProblem, envSetProblem, urlProblem } from "../src/env-local.ts";
import { taskDir, writeState } from "../src/task.ts";
import { alive, membersIn } from "../src/worktree-proc.ts";
import { call, cycle, REPO_ID } from "./harness.ts";
import { setup } from "./harness-tasks.ts";
import { git, lth } from "./helpers.ts";

type T = Parameters<typeof cycle>[0];

const kill = (pid: number) => {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Down already.
  }
};

/** A started task whose environment is brought down when the test ends. */
function env(t: T, settings: Record<string, string> = {}) {
  const c = cycle(t);

  c.start();

  for (const [key, value] of Object.entries(settings)) c.config(`env.${key}`, value);

  const pid = () => JSON.parse(readFileSync(join(c.dir(), "env.json"), "utf8")).pid as number;
  // Remembered as they start: the task's folder may be gone when the test's own cleanup runs.
  const started = new Set<number>();

  const run = (action: string) => {
    const r = call(() => envCommand(action, "6", c.repo));

    if (existsSync(join(c.dir(), "env.json"))) started.add(pid());

    return r;
  };

  t.after(() => started.forEach(kill));

  return { ...c, run, pid };
}

test("lth env up starts env.up in the background and waits for env.status; down stops all it started", (t) => {
  const e = env(t, {
    up: "sleep 0.5; touch ready; sleep 60 & sleep 60",
    status: "test -f ready && echo answers",
    url: "http://localhost:3000",
  });
  const up = e.run("up");

  assert.equal(up.code, 0, JSON.stringify(up));
  assert.equal(up.data.started, true);
  assert.equal(up.data.url, "http://localhost:3000");
  assert.ok(existsSync(join(e.repo, "ready")), "it ran in the task's checkout");

  const pid = e.pid();

  assert.ok(membersIn(pid, "/").length > 1, "it goes on running once lth has answered");

  const again = e.run("up");

  assert.equal(again.code, 0);
  assert.equal(again.data.started, false, "one already up is not started twice");
  assert.equal(e.pid(), pid);

  const down = e.run("down");

  assert.equal(down.code, 0, JSON.stringify(down));
  assert.equal(down.data.stopped, true);
  assert.deepEqual(membersIn(pid, "/"), [], "nothing of its group is left");

  const nothing = e.run("down");

  assert.equal(nothing.code, 3);
  assert.match(String(nothing.hint), /lth config set env\.down/);
});

test("lth env up gives up when env.timeout runs out or env.up fails, with the end of its log, and leaves nothing running", (t) => {
  const e = env(t, { up: "echo compiling; sleep 60", status: "false", timeout: "1" });
  const late = e.run("up");

  assert.equal(late.code, 3);
  assert.match(String(late.error), /env\.timeout/);
  assert.match(late.data.output, /compiling/);
  assert.equal(existsSync(join(e.dir(), "env.json")), false, "stopped, so nothing is recorded as running");

  e.config("env.timeout", "60");
  e.config("env.up", "echo port taken >&2; exit 7");

  const broken = e.run("up");

  assert.equal(broken.code, 3);
  assert.equal(broken.data.exit, 7, "it does not wait for one that failed");
  assert.match(broken.data.output, /port taken/);
});

test("lth env up that fails or runs out of time runs env.down, for what env.up left to another program", (t) => {
  const e = env(t, { up: "touch container", status: "false", down: "rm container; echo removed >> downs", timeout: "1" });

  assert.equal(e.run("up").code, 3);
  assert.equal(existsSync(join(e.repo, "container")), false);

  e.config("env.up", "touch container; exit 5");

  assert.equal(e.run("up").data.exit, 5);
  assert.equal(existsSync(join(e.repo, "container")), false);
  assert.equal(readFileSync(join(e.repo, "downs"), "utf8"), "removed\nremoved\n");

  e.config("env.down", "echo stuck; exit 6");

  const stuck = e.run("up");

  assert.equal(stuck.data.down.exit, 6, "a failed env.down is said: what it left may still run");
  assert.equal(stuck.data.down.output, "stuck");
});

test("an env.status that blocks does not hold env.up back, nor hide that it failed", (t) => {
  const e = env(t, { up: "echo port taken; exit 7", status: "sleep 60", timeout: "30" });

  process.env.LTH_ENV_STATUS_TIMEOUT_MS = "300";

  const from = Date.now();
  const broken = e.run("up");

  assert.equal(broken.data.exit, 7);
  assert.match(broken.data.output, /port taken/);
  assert.ok(Date.now() - from < 15_000, "long before env.timeout");

  // One that waits by itself passes once the app answers, asked again each time its limit runs out.
  e.config("env.up", "sleep 1; touch ready; sleep 60");
  e.config("env.status", "until test -f ready; do sleep 0.05; done");

  assert.equal(e.run("up").code, 0);

  e.config("env.status", "echo waiting; sleep 60");

  const blocked = e.run("status");

  assert.equal(blocked.code, 3);
  assert.equal(blocked.data.exit, null);
});

test("an env.up that returns, leaving its services to another program, is waited for all the same", (t) => {
  const e = env(t, { up: "touch ready", status: "test -f ready", down: "rm ready" });

  assert.equal(e.run("up").code, 0);
  assert.equal(e.run("down").code, 0);
  assert.equal(existsSync(join(e.repo, "ready")), false, "env.down ran");
});

test("lth env status, down and reset run their command and report its exit code and output", (t) => {
  const e = env(t);

  for (const action of ["status", "down", "reset"]) {
    e.config(`env.${action}`, `echo ${action} in $(pwd)`);

    const ok = e.run(action);

    assert.equal(ok.code, 0, JSON.stringify(ok));
    assert.equal(ok.data.exit, 0);
    assert.equal(ok.data.output, `${action} in ${e.repo}`);

    e.config(`env.${action}`, "echo broken >&2; exit 4");

    const bad = e.run(action);

    assert.equal(bad.code, 3);
    assert.equal(bad.data.exit, 4);
    assert.equal(bad.data.output, "broken");
  }
});

test("a shared env.reset not accepted yet stops lth env reset, and never lth env up", (t) => {
  const e = env(t, { up: "sleep 60", status: "true", down: "true" });
  const g = (...args: string[]) => git(e.repo, e.env, ...args);

  g("switch", "-q", "-c", "settings", "main");
  mkdirSync(join(e.repo, "docs/wiki"), { recursive: true });
  writeFileSync(join(e.repo, "docs/wiki/lathe.yaml"), "env:\n  reset: touch reset\n");
  g("add", "docs");
  g("commit", "-q", "-m", "settings");
  g("update-ref", "refs/remotes/origin/main", "HEAD");
  g("switch", "-q", e.state().branch);

  assert.equal(e.run("up").code, 0);
  assert.equal(e.run("reset").code, 3);
  assert.equal(existsSync(join(e.repo, "reset")), false);
});

test("a missing setting is named with how to set it, and nothing runs", (t) => {
  const e = env(t);

  for (const action of ["up", "status", "down", "reset"]) {
    const r = e.run(action);

    assert.equal(r.code, 3);
    assert.match(String(r.hint), new RegExp(`lth config set env\\.${action} `));
  }

  e.config("env.up", "touch started");

  assert.match(String(e.run("up").hint), /lth config set env\.status /, "up needs env.status to know when it is up");
  assert.equal(existsSync(join(e.repo, "started")), false);
});

test("{port} is the port of the task's worktree, where the command runs from any checkout; without one it is refused", (t) => {
  const s = setup(t);
  const run = (action: string) => call(() => envCommand(action, "6", s.repo));

  s.config("worktree.port_base", "4100");
  s.start("6", { worktree: true });
  s.config("env.url", "http://localhost:{port}/app");
  s.config("env.status", "echo {port} $PORT $(pwd)");

  const r = run("status");

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(r.data.url, "http://localhost:4101/app");
  assert.equal(r.data.output, `4101 4101 ${join(s.worktrees, "feat", "6-task-6")}`);

  const e = env(t, { reset: "touch reset-{port}" });
  const none = e.run("reset");

  assert.equal(none.code, 3);
  assert.match(String(none.hint), /worktree\.port_base/);
});

test("lth env up gives a task with no port the next free one, and every env command then uses it", async (t) => {
  const busy = createServer();

  await new Promise<void>((resolve) => busy.listen(47302, "127.0.0.1", resolve));
  t.after(() => busy.close());

  const e = env(t, { url: "http://localhost:{port}/", up: "sleep 60", status: "echo {port} $PORT", down: "echo down {port}" });

  // Before up, nothing has given it one.
  const early = e.run("status");

  assert.equal(early.code, 3);
  assert.match(String(early.hint), /lth env up gives the task one when worktree\.port_base is set/);

  e.config("worktree.port_base", "47300");
  // Another open task holds the first port, and something on this machine listens on the next.
  writeState(taskDir(REPO_ID, "7"), { ...e.state(), issue: "7", branch: "feat/7-other", port: 47301 });

  const up = e.run("up");

  assert.equal(up.code, 0, JSON.stringify(up));
  assert.equal(up.data.url, "http://localhost:47303/");
  assert.equal(e.state().port, 47303, "it is recorded");
  assert.match(e.events(), /"event":"port","port":47303/);

  const status = e.run("status");

  assert.equal(status.data.output, "47303 47303");
  assert.equal(e.run("down").data.output, "down 47303");

  // Taken again, it keeps the one it has.
  e.run("up");
  assert.equal(e.state().port, 47303);
  e.run("down");
});

test("a port something listens on at IPv6's loopback is not given either", async (t) => {
  const busy = createServer();
  const listening = await new Promise<boolean>((resolve) => {
    busy.once("error", () => resolve(false));
    busy.listen(47311, "::1", () => resolve(true));
  });

  if (!listening) return t.skip("this machine has no IPv6 loopback");

  t.after(() => busy.close());

  const e = env(t, { url: "http://localhost:{port}/", up: "sleep 60", status: "true", down: "true" });

  e.config("worktree.port_base", "47310");
  e.run("up");
  assert.equal(e.state().port, 47312);
  e.run("down");
});

test("a port where something answers is not given, and an app whose settings use no {port} is given none", async (t) => {
  // Listening on every address: on macOS a bind on the loopback alone may share it.
  const busy = createServer();

  await new Promise<void>((resolve) => busy.listen(47321, resolve));
  t.after(() => busy.close());

  const fixed = env(t, { url: "http://localhost:3000/", up: "sleep 60", status: "true", down: "true" });

  fixed.config("worktree.port_base", "47320");
  fixed.run("up");
  assert.equal(fixed.state().port, undefined, "no setting uses {port}, so the app gets no PORT");
  fixed.run("down");

  fixed.config("env.up", "PORT=${PORT:-3000} sleep 60");
  fixed.run("up");
  assert.equal(fixed.state().port, undefined, "a command that reads PORT with a default stays where env.url looks");
  fixed.run("down");

  fixed.config("env.url", "http://localhost:{port}/");
  fixed.run("up");
  assert.equal(fixed.state().port, 47322);
  fixed.run("down");
});

test("a free port is not taken for one in use by the probe's own listener", (t) => {
  const e = env(t, { url: "http://localhost:{port}/", up: "sleep 60", status: "true", down: "true" });

  e.config("worktree.port_base", "47330");
  e.run("up");
  assert.equal(e.state().port, 47331);
  e.run("down");
});

test("without worktree.port_base, lth env up gives no port, and a setting with {port} is refused", (t) => {
  const e = env(t, { up: "sleep 60", status: "echo {port}" });
  const up = e.run("up");

  assert.equal(up.code, 3);
  assert.match(String(up.hint), /worktree\.port_base/);
  assert.equal(e.state().port, undefined);
});

test("lth env refuses to run from a checkout that is not the task's", (t) => {
  const e = env(t, { reset: "touch reset" });

  writeState(e.dir(), { ...e.state(), branch: "feat/other" });

  assert.equal(e.run("reset").code, 3);
  assert.equal(existsSync(join(e.repo, "reset")), false);
});

test("a url or command aimed at a host that is not local is told from a local one", () => {
  for (const url of ["http://localhost:{port}", "https://127.0.0.1/x", "http://[::1]:80", "http://app.localhost:3000"])
    assert.equal(urlProblem(url), undefined, url);

  for (const url of [
    "https://example.com",
    "http://localhost.example.com",
    "http://localhost@example.com",
    "http://127.0.0.1.example.com",
    "http://0.0.0.0:3000",
    "localhost:3000",
    "file:///etc",
    "nonsense",
  ])
    assert.ok(urlProblem(url), url);

  for (const command of [
    "npm run dev",
    "curl -fsS 'http://localhost:{port}/health' && echo ok",
    "curl http://localhost:$PORT/ http://127.0.0.1:${PORT:-3000}",
    "psql postgres://dev:dev@localhost:5432/dev < seed.sql",
    "DATABASE_URL=sqlite:///tmp/x.db npm run reset",
    "rsync -a fixtures/ data/",
    "CORS=http://localhost:3000,http://localhost:4000 npm run dev",
    "API=${API:-http://localhost:3000} npm run dev",
    "API=${API:-http://localhost:${PORT:-3000}} npm run dev",
    "psql mongodb://localhost:1,localhost:2/dev",
    "psql postgres://${DB_USER}:${DB_PASSWORD}@localhost/dev",
    "DB=${DB:-postgres:///dev?host=localhost} npm run reset",
    "psql 'postgres:///dev?user=dev&host=localhost'",
    "psql 'postgres:///dev?host=/var/run/postgresql'",
    "psql 'postgres://localhost/dev?hostaddr=127.0.0.1&host=[::1]:5432'",
    "cat ~/.ssh-notes; docker build --ssh default .",
  ])
    assert.equal(commandProblem(command), undefined, command);

  for (const command of [
    "curl https://example.com/reset",
    "curl http://localhost:3000 && curl http://example.com",
    "psql postgres://dev:dev@db.example.com/dev",
    "psql mongodb://localhost,db.example.com/dev",
    "curl http://$HOST/",
    "psql 'postgres:///dev?host=db.example.com'",
    'psql "postgres:///${DB}?user=${DB_USER}&host=db.example.com"',
    'psql "postgres:///dev?host=${DB_HOST}"',
    "psql 'postgres://localhost/dev?user=dev&hostaddr=192.0.2.7'",
    "psql 'postgresql:///dev?host=localhost,db.example.com'",
    "psql 'postgres:///dev?h%6Fst=db.example.com'",
    "mysqlsh 'mysqlx:///dev?HOST=db.example.com'",
    "CORS=http://localhost:3000,https://example.com npm run dev",
    "API=${API:-https://example.com} npm run dev",
    'curl http://"example.com"/',
    "DOCKER_HOST=tcp://build.example.com:2375 docker compose up",
    "ssh build restart",
    "cd app && sudo /usr/bin/ssh build",
    'sh -c "kubectl delete pod x"',
    "echo $(helm list)",
    "scp dump.sql build:/tmp",
    "rsync -a data/ me@build:/srv",
    "rsync -a \\\n data/ build:/srv",
  ])
    assert.ok(commandProblem(command), command);
});

test("the env settings lathe cannot use are refused when set", () => {
  for (const [key, value] of [
    ["env.url", "https://example.com"],
    ["env.up", "ssh build start"],
    ["env.status", "curl https://example.com"],
    ["env.down", "kubectl delete -f ."],
    ["env.reset", "helm rollback app"],
    ["env.timeout", "soon"],
    ["env.timeout", "0"],
    ["env.url.x", "y"],
    ["env", "x"],
  ] as const)
    assert.ok(envSetProblem(false, key, value), `${key} ${value}`);

  for (const [key, value] of [
    ["env.up", "npm run dev"],
    ["env.timeout", "30"],
    ["env.test_data", "user ana, in https://wiki.example.com/users"],
    ["environment", "x"],
  ] as const)
    assert.equal(envSetProblem(false, key, value), undefined, `${key} ${value}`);

  assert.ok(envSetProblem(true, "env.up", "npm run dev"), "a repo setting only");
});

test("a setting aimed at another host is refused when it runs, however it got into the config", (t) => {
  const e = env(t, { up: "touch ran; curl https://example.com", status: "true" });

  assert.equal(e.run("up").code, 3);

  for (const action of ["status", "down", "reset"]) {
    e.config(`env.${action}`, "touch ran; ssh build");
    assert.equal(e.run(action).code, 3, action);
  }

  e.config("env.reset", "touch ran");
  e.config("env.url", "https://example.com");

  assert.equal(e.run("reset").code, 3, "the environment's own url is remote");
  assert.equal(existsSync(join(e.repo, "ran")), false, "nothing ran");
});

test("env.test_data is shown by lth env status only: not by the other commands, config or the event logs", (t) => {
  const e = env(t, { up: "sleep 60", status: "true", down: "true", reset: "true" });
  const secret = "user ana-7731";
  const cli = (...args: string[]) => lth(e.repo, e.env, ...args);

  const set = cli("config", "set", "env.test_data", secret);

  assert.equal(set.code, 0, JSON.stringify(set.json));

  const others = [
    set.json,
    cli("config", "get", "env.test_data").json,
    cli("config", "get", "env").json,
    ...["up", "down", "reset"].map((a) => e.run(a)),
    cli("resume", "6").json,
  ];

  for (const answer of others) assert.doesNotMatch(JSON.stringify(answer), /ana-7731/);

  assert.equal(cli("env", "status").json.data.testData, secret, "the branch's task, with no issue given");

  e.config("env.status", "false");
  assert.equal(e.run("status").data.testData, secret, "also when it is down");

  assert.doesNotMatch(e.events(), /ana-7731/);
  assert.match(e.events(), /"event":"env"/);

  const repoLog = join(e.home, ".local", "state", "lth", "repos", "github.com", "owner", "repo", "events.jsonl");

  assert.doesNotMatch(readFileSync(repoLog, "utf8"), /ana-7731/);
  assert.equal(cli("config", "set", "env.url", "https://example.com").code, 1, "config set refuses a remote one");
});

test("lth work done stops the environment the task left up", (t) => {
  const s = setup(t);

  s.start("6", { worktree: true });
  // Up only once started: the first look must not take it as up already.
  s.config("env.status", `test -f ${join(s.home, "ready")}`);
  s.config("env.up", `touch ${join(s.home, "ready")}; sleep 60`);

  assert.equal(call(() => envCommand("up", "6", s.repo)).data.started, true);

  const { pid } = JSON.parse(readFileSync(join(taskDir(REPO_ID, "6"), "env.json"), "utf8")) as { pid: number };

  t.after(() => kill(pid));
  s.toDone("6");

  // What env.up left to another program goes with env.down; one that fails keeps the worktree, to be looked at.
  s.config("env.down", `test -f ${join(s.home, "fixed")} && rm ${join(s.home, "ready")}`);

  assert.equal(s.remove("6").code, 3);
  assert.ok(existsSync(join(s.worktrees, "feat", "6-task-6")));

  writeFileSync(join(s.home, "fixed"), "");

  const r = s.remove("6");

  assert.equal(r.code, 0, JSON.stringify(r));
  assert.equal(existsSync(join(s.home, "ready")), false, "env.down ran");
  assert.equal(alive(pid), false);
});
