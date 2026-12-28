import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, parse } from "node:path";
import { LthError } from "../output.ts";
import { stateHome } from "../paths.ts";
import type { AgentAdapter, HookAnswer, HookEvent, InstallReport, JudgeRun, Status } from "./adapter.ts";
import type { ReadRequest } from "../guard.ts";

type Json = Record<string, unknown>;

interface HookEntry {
  matcher?: string;
  hooks?: { type?: string; command?: string; timeout?: number; onFailure?: string }[];
}

const MARK = "hook pre-tool";
/** The session-start hook's own words in its command (#221). */
const START = "hook session-start";
const MATCHER = "Read|NotebookRead|Edit|MultiEdit|Write|NotebookEdit|Grep|Glob|Bash|Monitor|PowerShell";
const bin = join(import.meta.dirname, "..", "..", "bin", "lth.js");
const skillsSource = join(import.meta.dirname, "..", "..", "skills");
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

const home = () => process.env.HOME || homedir();

const accountHome = () => {
  try {
    return userInfo().homedir;
  } catch {
    return "";
  }
};

const configDir = () => process.env.CLAUDE_CONFIG_DIR || join(home(), ".claude");
const settingsFile = () => join(configDir(), "settings.json");

function readJson(file: string): Json | undefined {
  if (!existsSync(file)) return undefined;

  const value: unknown = JSON.parse(readFileSync(file, "utf8"));

  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new LthError(`${file} is not a JSON object`, "fix the file, then run lth again");
  }

  return value as Json;
}

function readSettings(): { text?: string; json: Json } {
  const file = settingsFile();

  try {
    return existsSync(file) ? { text: readFileSync(file, "utf8"), json: readJson(file)! } : { json: {} };
  } catch (e) {
    if (e instanceof LthError) throw e;

    throw new LthError(`cannot read ${file}: ${e instanceof Error ? e.message : String(e)}`, "fix the file, then run lth again");
  }
}

/** Writes the settings atomically; a symlinked file is written through to its target (a dotfiles link stays a link). */
function writeSettings(json: Json): void {
  const file = settingsFile();

  mkdirSync(dirname(file), { recursive: true });

  const target = existsSync(file) && lstatSync(file).isSymbolicLink() ? realpathSync(file) : file;
  const tmp = `${target}.${process.pid}.tmp`;

  writeFileSync(tmp, JSON.stringify(json, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, target);
}

/** A copy of the settings as they are now (or a note that there were none), mode 600, before any change. */
function backup(text: string | undefined, name?: string): string {
  const dir = join(stateHome(), "lth", "backups", "claude", new Date().toISOString().replaceAll(":", "-"));

  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const file = join(dir, name ?? (text === undefined ? "settings.json.absent" : "settings.json"));

  writeFileSync(file, text ?? "", { mode: 0o600 });

  return file;
}

/** Lists the settings files lathe created, one per line, so uninstalling removes each again when nothing else is left in it. */
const createdMark = () => join(stateHome(), "lth", "claude-created-settings");

function created(): string[] {
  try {
    return readFileSync(createdMark(), "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

function setCreated(files: string[]): void {
  if (files.length === 0) return rmSync(createdMark(), { force: true });

  mkdirSync(dirname(createdMark()), { recursive: true, mode: 0o700 });
  writeFileSync(createdMark(), files.join("\n") + "\n", { mode: 0o600 });
}

/** lathe's skills, by folder name in the source: each installs as `lth-<name>` in the user's skills folder. */
function ourSkills(): { name: string; text: string }[] {
  return readdirSync(skillsSource, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(skillsSource, e.name, "SKILL.md")))
    .map((e) => ({ name: `lth-${e.name}`, text: readFileSync(join(skillsSource, e.name, "SKILL.md"), "utf8") }));
}

const skillFile = (name: string) => join(configDir(), "skills", name, "SKILL.md");

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/**
 * What lathe installed, by the skill file's full path (one agent config folder or several): the hash
 * of the text it wrote, so an older copy of its own is told from the user's edit.
 */
const installedMark = () => join(stateHome(), "lth", "claude-installed-skills.json");

function installed(): Record<string, string> {
  try {
    const value: unknown = JSON.parse(readFileSync(installedMark(), "utf8"));

    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function setInstalled(record: Record<string, string>): void {
  if (Object.keys(record).length === 0) return rmSync(installedMark(), { force: true });

  mkdirSync(dirname(installedMark()), { recursive: true, mode: 0o700 });
  writeFileSync(installedMark(), JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
}

/** Whether the copy on disk is one lathe wrote (as recorded, or this lathe's own text), not one the user changed. */
function oursOnDisk(file: string, record: Record<string, string>, current?: string): boolean {
  const text = readFileSync(file, "utf8");

  return (record[file] !== undefined && sha(text) === record[file]) || text === current;
}

/** Whether a recorded skill file is in this agent config folder's skills. */
const isHere = (file: string) => file.startsWith(join(configDir(), "skills") + "/");

/** Removes a skill's SKILL.md, and its folder only when nothing else is left in it. */
function removeSkill(file: string): void {
  rmSync(file, { force: true });

  if (readdirSync(dirname(file)).length === 0) rmSync(dirname(file), { recursive: true, force: true });
}

/**
 * Writes each skill whose copy differs. A copy the user changed is backed up before it is replaced,
 * and a skill of an earlier lathe that is no longer shipped is removed when it is still lathe's own.
 */
function installSkills(): { files: string[]; backups: string[]; changed: boolean } {
  const record = installed();
  const next: Record<string, string> = Object.fromEntries(Object.entries(record).filter(([file]) => !isHere(file)));
  const backups: string[] = [];
  let changed = false;

  const files = ourSkills().map(({ name, text }) => {
    const file = skillFile(name);

    next[file] = sha(text);

    if (existsSync(file) && readFileSync(file, "utf8") === text) return file;

    if (existsSync(file) && !oursOnDisk(file, record)) backups.push(backup(readFileSync(file, "utf8"), `skill-${name}.md`));

    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    changed = true;

    return file;
  });

  for (const file of Object.keys(record).filter(isHere)) {
    if (next[file] || !existsSync(file) || !oursOnDisk(file, record)) continue;

    removeSkill(file);
    changed = true;
  }

  setInstalled(next);

  return { files, backups, changed };
}

/**
 * Removes lathe's skills from this agent config folder: those it recorded, and any copy of this
 * lathe's own text should the record be lost. A copy the user changed, and any file the user added,
 * is left where it is.
 */
function uninstallSkills(): { files: string[]; changed: boolean } {
  const record = installed();
  const shipped = new Map(ourSkills().map(({ name, text }) => [skillFile(name), text]));
  const kept: string[] = [];
  let changed = false;

  for (const file of new Set([...Object.keys(record).filter(isHere), ...shipped.keys()])) {
    if (!existsSync(file)) continue;

    if (!oursOnDisk(file, record, shipped.get(file))) {
      if (record[file] !== undefined) kept.push(file);

      continue;
    }

    removeSkill(file);
    changed = true;
  }

  setInstalled(Object.fromEntries(Object.entries(record).filter(([file]) => !isHere(file))));

  return { files: kept, changed };
}

const isOurs = (entry: HookEntry) => entry.hooks?.some((h) => h.command?.includes(MARK)) ?? false;
const isOurStart = (entry: HookEntry) => entry.hooks?.some((h) => h.command?.includes(START)) ?? false;

function entriesOf(json: Json, event: "PreToolUse" | "SessionStart"): HookEntry[] {
  const list = (json.hooks as Json | undefined)?.[event];

  return Array.isArray(list) ? (list as HookEntry[]) : [];
}

const preToolEntries = (json: Json) => entriesOf(json, "PreToolUse");

function withoutOurs(json: Json): Json {
  const hooks = { ...((json.hooks as Json | undefined) ?? {}) };
  const kept = preToolEntries(json).filter((e) => !isOurs(e));
  const starts = entriesOf(json, "SessionStart").filter((e) => !isOurStart(e));

  if (kept.length > 0) hooks.PreToolUse = kept;
  else delete hooks.PreToolUse;

  if (starts.length > 0) hooks.SessionStart = starts;
  else delete hooks.SessionStart;

  const out = { ...json, hooks };

  if (Object.keys(hooks).length === 0) delete (out as Json).hooks;

  return out;
}

/** The repo's own settings files, shared then local, from the nearest folder up from `cwd` that holds `.git`. */
function projectSettings(cwd: string | undefined): { file: string; json: Json }[] {
  if (!cwd) return [];

  let dir = cwd;

  while (!existsSync(join(dir, ".git"))) {
    if (dir === parse(dir).root) return [];

    dir = dirname(dir);
  }

  const out: { file: string; json: Json }[] = [];

  for (const name of ["settings.json", "settings.local.json"]) {
    const file = join(dir, ".claude", name);

    try {
      const json = readJson(file);

      if (json) out.push({ file, json });
    } catch {
      // A broken project file is Claude Code's to report.
    }
  }

  return out;
}

/** Where Claude Code reads the organisation's managed settings on each system. */
export function managedSettingsFiles(platform: NodeJS.Platform = process.platform): string[] {
  switch (platform) {
    case "darwin":
      return ["/Library/Application Support/ClaudeCode/managed-settings.json"];

    case "win32":
      return ["C:\\Program Files\\ClaudeCode\\managed-settings.json", "C:\\ProgramData\\ClaudeCode\\managed-settings.json"];

    default:
      return ["/etc/claude-code/managed-settings.json"];
  }
}

/** The first of the managed files that sets `key` to true, or undefined. */
function managedSays(key: string): string | undefined {
  for (const file of [...managedSettingsFiles(), join(configDir(), "remote-settings.json")]) {
    try {
      if (readJson(file)?.[key] === true) return file;
    } catch {
      // An unreadable managed file says nothing either way.
    }
  }

  return undefined;
}

const unquote = (s: string) => s.replaceAll("'\\''", "'");

/** Whether the Node and the lth an installed hook command names are still there. */
function commandCanStart(command: string): boolean {
  const parts = /^'((?:[^']|'\\'')*)' '((?:[^']|'\\'')*)' /.exec(command);

  return parts !== null && existsSync(unquote(parts[1]!)) && existsSync(unquote(parts[2]!));
}

const str = (value: unknown, what: string): string => {
  if (typeof value !== "string" || value === "") throw new LthError(`hook input without ${what}`, "this is a bug in lth");

  return value;
};

const optional = (value: unknown, what: string): string | undefined => (value === undefined ? undefined : str(value, what));

/** A tool that may run a shell command: judged like Bash when it does, passed when it does not (a WebSocket Monitor). */
const shellCommand = (value: unknown): ReadRequest => {
  const command = optional(value, "command");

  return command ? { kind: "command", command } : { kind: "none" };
};

/** The tools that write a file, by the argument that names it. */
const WRITERS: Record<string, string> = { Edit: "file_path", MultiEdit: "file_path", Write: "file_path", NotebookEdit: "notebook_path" };

/** The command that runs lathe's read hook, as the agent's settings name it. */
const hookCommand = (entry: string = bin, kind: string = MARK) => `${quote(process.execPath)} ${quote(entry)} ${kind}`;

/** Claude Code's own words when it did not run a command: a permission it lacked, or a hook that denied it. */
const REFUSAL =
  /^(This (Bash )?command (contains multiple operations\. The following part )?requires approval|This command requires approval|Permission to use \S+ .*has been denied|PreToolUse:\S+ hook error|Claude requested permissions to use \S+, but you haven't granted it yet)/;

/** A tool result's text: a plain string, or the text parts of a list. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;

  if (!Array.isArray(content)) return "";

  return content.map((c) => (typeof (c as Json).text === "string" ? (c as Json).text : "")).join("\n");
}

export const claude: AgentAdapter = {
  name: "claude",
  capabilities: { hooks: true, subagent: true, otherModel: true, session: true },
  attribution: /generated with \[?claude|🤖 generated/i,
  // Claude Code's sandbox writes .claude/.cc-writes/ in the folder a command runs in (any depth).
  runLeftovers: [".claude"],
  runScratch: [".cc-writes"],
  // What Claude Code reads as its instructions, at any depth: its memory files and its project folder.
  instructionFiles: ["**/CLAUDE.md", "**/CLAUDE.local.md", "**/.claude/**"],
  /** In `HOME` and in the account's home from the user database, and under `CLAUDE_CONFIG_DIR`. */
  get credentialFiles() {
    const homes = [...new Set([home(), accountHome()].filter(Boolean))];
    const dirs = [...new Set([...homes.map((h) => join(h, ".claude")), configDir()])];

    return [
      ...homes.map((h) => join(h, ".claude.json")),
      ...dirs.flatMap((dir) => [join(dir, ".credentials.json"), join(dir, ".claude.json")]),
    ];
  },

  install(options?: { hookBin?: string }): InstallReport {
    // Read first: a settings file lathe cannot read stops the install before anything changes.
    const { text, json } = readSettings();
    const skills = installSkills();
    const saved = skills.backups.length > 0 ? { skillBackups: skills.backups } : {};
    const command = hookCommand(options?.hookBin);
    const entry: HookEntry = { matcher: MATCHER, hooks: [{ type: "command", command, timeout: 10, onFailure: "block" }] };
    // Every start (new, resumed, cleared, compacted): no matcher. It fails open, so no onFailure block.
    const start: HookEntry = { hooks: [{ type: "command", command: hookCommand(options?.hookBin, START), timeout: 10 }] };
    const next = withoutOurs(json);

    next.hooks = {
      ...((next.hooks as Json | undefined) ?? {}),
      PreToolUse: [...preToolEntries(next), entry],
      SessionStart: [...entriesOf(next, "SessionStart"), start],
    };

    if (JSON.stringify(next) === JSON.stringify(json))
      return { settings: settingsFile(), changed: skills.changed, skills: skills.files, ...saved };

    const backedUp = backup(text);

    if (text === undefined) setCreated([...created().filter((f) => f !== settingsFile()), settingsFile()]);

    writeSettings(next);

    return { settings: settingsFile(), backup: backedUp, changed: true, skills: skills.files, ...saved };
  },

  uninstall(): InstallReport {
    const { text, json } = readSettings();
    const skills = uninstallSkills();
    // Copies the user changed stay; they are named so the user can remove them.
    const kept = skills.files.length > 0 ? { skills: skills.files } : {};

    if (!preToolEntries(json).some(isOurs) && !entriesOf(json, "SessionStart").some(isOurStart))
      return { settings: settingsFile(), changed: skills.changed, ...kept };

    const saved = backup(text);
    const next = withoutOurs(json);

    const ours = created().includes(settingsFile());

    if (Object.keys(next).length === 0 && ours) rmSync(settingsFile());
    else writeSettings(next);

    if (ours) setCreated(created().filter((f) => f !== settingsFile()));

    return { settings: settingsFile(), backup: saved, changed: true, ...kept };
  },

  sessionStartStatus(): Status {
    let json: Json;

    try {
      json = readSettings().json;
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e) };
    }

    const hook = entriesOf(json, "SessionStart")
      .find(isOurStart)
      ?.hooks?.find((h) => h.command?.includes(START));

    if (!hook?.command) return { ok: false, detail: "the session-start hook is not installed: run lth install" };

    // Asked outside any task: in one it would read, and mark read, the task's inbox.
    const cwd = tmpdir();
    const input = JSON.stringify({ hook_event_name: "SessionStart", source: "startup", cwd });
    const r = spawnSync(hook.command, { shell: true, cwd, input, timeout: 10_000, encoding: "utf8" });

    if (r.status !== 0) return { ok: false, detail: "the session-start hook does not answer: run lth install again" };

    return { ok: true, detail: "a session starting in a task's checkout is told its state, criteria and next step" };
  },

  sessionStartCwd(input: unknown): string | undefined {
    const cwd = (input as Json | null)?.cwd;

    return typeof cwd === "string" && cwd !== "" ? cwd : undefined;
  },

  sessionStartAnswer(context: string): string {
    return JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } });
  },

  hookProbe(cwd: string, file: string): string {
    return JSON.stringify({ hook_event_name: "PreToolUse", cwd, tool_name: "Read", tool_input: { file_path: file } });
  },

  hookStatus(cwd?: string): Status {
    let json: Json;

    try {
      json = readSettings().json;
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e) };
    }

    const ours = preToolEntries(json).find(isOurs);

    if (!ours) return { ok: false, detail: "the read hook is not installed: run lth install" };

    if (!ours.hooks?.every((h) => !h.command?.includes(MARK) || h.onFailure === "block")) {
      return { ok: false, detail: "the read hook is installed without onFailure block: run lth install again" };
    }

    if (ours.matcher !== MATCHER) {
      return { ok: false, detail: "the read hook is installed for fewer tools than this lth guards: run lth install again" };
    }

    if (!ours.hooks?.every((h) => !h.command?.includes(MARK) || commandCanStart(h.command))) {
      return {
        ok: false,
        detail: "the read hook's command names a Node or an lth that is gone, so every guarded call is blocked: run lth install again",
      };
    }

    if (json.disableAllHooks === true)
      return { ok: false, detail: `installed, but disableAllHooks in ${settingsFile()} turns every hook off` };

    const project = projectSettings(cwd).find((p) => p.json.disableAllHooks === true);

    if (project) return { ok: false, detail: `installed, but disableAllHooks in ${project.file} turns every hook off` };

    if (managedSays("disableAllHooks"))
      return { ok: false, detail: "installed, but the organisation's managed settings turn every hook off" };

    if (managedSays("allowManagedHooksOnly"))
      return { ok: false, detail: "installed, but the organisation's managed settings run only their own hooks" };

    return { ok: true, detail: `installed in ${settingsFile()}` };
  },

  gitGuardStatus(cwd: string): Status {
    const installed = claude.hookStatus(cwd);

    if (!installed.ok) return installed;

    const hook = preToolEntries(readSettings().json)
      .find(isOurs)!
      .hooks!.find((h) => h.command?.includes(MARK))!;

    /** What the hook exits with when the agent is about to run `command`, which is never run. */
    const answers = (command: string) => {
      const input = JSON.stringify({ hook_event_name: "PreToolUse", cwd, tool_name: "Bash", tool_input: { command } });

      return spawnSync(hook.command!, { shell: true, cwd, input, timeout: 10_000 }).status;
    };

    // A hook that fails refuses everything: that is not the guard at work.
    if (answers("git status") !== 0) return { ok: false, detail: "the installed hook refuses every command: run lth install again" };

    if (answers("gh pr merge 1") !== 2)
      return { ok: false, detail: "the installed hook runs a copy of lathe without the git guard: run lth install again" };

    return {
      ok: true,
      detail: "the installed hook refuses a commit or push on the base branch, a force push, a merge and git add --force",
    };
  },

  sandboxStatus(cwd?: string): Status {
    let user: Json = {};

    try {
      user = readSettings().json;
    } catch {
      // Unreadable user settings enable nothing.
    }

    let enabled: unknown;

    for (const json of [user, ...projectSettings(cwd).map((p) => p.json)]) {
      const value = (json.sandbox as Json | undefined)?.enabled;

      if (value !== undefined) enabled = value;
    }

    return enabled === true
      ? { ok: true, detail: "Claude Code's sandbox is enabled" }
      : { ok: false, detail: "no network sandbox: what is already in the agent's context could still leave" };
  },

  hookEvent(input: unknown): HookEvent {
    if (input === null || typeof input !== "object") throw new LthError("hook input is not an object", "this is a bug in lth");

    const event = input as Json;
    const cwd = str(event.cwd, "cwd");
    const tool = str(event.tool_name, "tool_name");
    const args = event.tool_input;

    if (args === null || typeof args !== "object") throw new LthError(`hook input for ${tool} without tool_input`, "this is a bug in lth");

    const a = args as Json;
    const writer = WRITERS[tool];

    // A tool that writes is judged as a read of the same file, and its file is named as written.
    if (writer) {
      const path = str(a[writer], writer);

      return { cwd, request: { kind: "paths", paths: [path] }, writes: [path] };
    }

    switch (tool) {
      case "Read":
        return { cwd, request: { kind: "paths", paths: [str(a.file_path, "file_path")] } };

      case "NotebookRead":
        return { cwd, request: { kind: "paths", paths: [str(a.notebook_path, "notebook_path")] } };

      case "Grep": {
        const path = optional(a.path, "path");
        const glob = optional(a.glob, "glob");

        return { cwd, request: { kind: "patterns", base: path, paths: path ? [path] : [], patterns: glob ? [glob] : [] } };
      }

      case "Glob": {
        const path = optional(a.path, "path");

        return { cwd, request: { kind: "patterns", base: path, paths: path ? [path] : [], patterns: [str(a.pattern, "pattern")] } };
      }

      case "Bash":
        return { cwd, request: { kind: "command", command: str(a.command, "command") } };

      case "Monitor":
      case "PowerShell":
        return { cwd, request: shellCommand(a.command) };

      default:
        return { cwd, request: { kind: "none" } };
    }
  },

  allow(): HookAnswer {
    return { stdout: "", stderr: "", exitCode: 0 };
  },

  deny(reason: string): HookAnswer {
    const output = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };

    return { stdout: JSON.stringify(output) + "\n", stderr: reason + "\n", exitCode: 2 };
  },

  warn(message: string): HookAnswer {
    return { stdout: JSON.stringify({ systemMessage: message }) + "\n", stderr: message + "\n", exitCode: 0 };
  },

  subagentCommand({ system, tools, model }) {
    const list = tools.join(",");

    // `--opt=value` keeps a value that starts with a dash a value. Safe mode keeps the user's own
    // instructions, memory, hooks and plugins out (not the login); no MCP server and no session kept.
    return [
      "claude",
      "-p",
      "--safe-mode",
      `--system-prompt=${system}`,
      `--tools=${list}`,
      ...(tools.length > 0 ? [`--allowedTools=${list}`] : []),
      "--strict-mcp-config",
      "--no-session-persistence",
      ...(model ? [`--model=${model}`] : []),
    ];
  },

  judgeCommand({ system, tests, model }) {
    const allowed = ["Read", "Grep", "Glob", ...tests.map((t) => `Bash(${t}:*)`)];
    // The sandbox keeps the judge's commands off the network and their writes inside the folder, and
    // lets them run without asking: where an organisation allows only its own permission rules, the
    // rules below are ignored and nothing else would run the tests. A command the sandbox cannot
    // contain is refused, not run outside it. lth checks the checkout did not change (ADR 0012).
    // No user, project or local settings (their hooks, plugins and rules stay out), but lathe's read
    // hook, given here: safe mode would turn it off, and the judge has tools that read (ADR 0003).
    const hook: HookEntry = { matcher: MATCHER, hooks: [{ type: "command", command: hookCommand(), timeout: 10, onFailure: "block" }] };
    const settings = {
      sandbox: { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false },
      hooks: { PreToolUse: [hook] },
    };

    return [
      "claude",
      "-p",
      "--setting-sources=",
      `--system-prompt=${system}`,
      `--tools=Read,Grep,Glob${tests.length > 0 ? ",Bash" : ""}`,
      // One argument per rule: the CLI splits a single value at spaces, so `Bash(npm test:*)` would break.
      "--allowedTools",
      ...allowed,
      `--settings=${JSON.stringify(settings)}`,
      "--strict-mcp-config",
      "--no-session-persistence",
      "--output-format=stream-json",
      "--verbose",
      ...(model ? [`--model=${model}`] : []),
    ];
  },

  judgeRun(stdout) {
    const calls = new Map<string, string>();
    const commands: JudgeRun["commands"] = [];
    let answer = "";

    for (const line of stdout.split("\n")) {
      let event: Json;

      try {
        event = JSON.parse(line) as Json;
      } catch {
        continue;
      }

      const content = ((event.message as Json | undefined)?.content ?? []) as Json[];

      if (event.type === "result" && typeof event.result === "string") answer = event.result;

      if (!Array.isArray(content)) continue;

      for (const part of content) {
        const input = part.input as Json | undefined;

        if (part.type === "tool_use" && part.name === "Bash" && typeof input?.command === "string") {
          calls.set(String(part.id), input.command);
        }

        if (part.type === "tool_result" && calls.has(String(part.tool_use_id))) {
          const output = resultText(part.content);
          // A command the permission rules stopped never ran: its "output" is Claude Code's refusal.
          const refused = part.is_error === true && REFUSAL.test(output.trim());

          commands.push({ command: calls.get(String(part.tool_use_id))!, output, ...(refused ? { refused } : {}) });
        }
      }
    }

    return { answer, commands };
  },

  taskPrompt(issue) {
    return (
      `Run \`lth resume ${issue}\`, then build the task with the lth-build skill. ` +
      "No one is attached to this session: ask nothing, and hand over as the skill says."
    );
  },

  agentSession(pid) {
    // Claude Code gives every command it runs CLAUDE_PID, its own process; a process keeps it even once
    // orphaned. Read from /proc for another process (Linux), from lth's own environment otherwise.
    if (pid === undefined) return process.env.CLAUDE_PID || undefined;

    try {
      const entry = readFileSync(`/proc/${pid}/environ`, "utf8")
        .split("\0")
        .find((e) => e.startsWith("CLAUDE_PID="));

      return entry ? entry.slice("CLAUDE_PID=".length) || undefined : undefined;
    } catch {
      return undefined;
    }
  },

  subagentBrief({ issue, worktree, lth, port }) {
    // Quoted for the shell: a worktree under a folder with a space or a shell character still works.
    const at = `'${worktree.replaceAll("'", "'\\''")}'`;

    return [
      `You build lathe task #${issue} to built, in its own git worktree, then hand back. You are a subagent of the orchestrating session: no one is attached to you, so never ask anything. The orchestrating session talks to the user and does everything that publishes.`,
      "",
      "## Where you work",
      `- The task's worktree, your only working folder: ${worktree}`,
      `- Your shell does not stay there: start every shell command with \`cd ${at} && ${port ? `PORT=${port} ` : ""}\`, and give the file tools absolute paths inside it.`,
      ...(port
        ? [`- The task's own port is ${port}: tasks built in parallel each have theirs, so a server or a test binds no other.`]
        : []),
      `- Run git as \`git -C ${at} ...\`: your own folder is the repo's main checkout, and a commit there lands on the wrong branch.`,
      `- Run lathe as \`${lth}\` from inside the worktree; it finds the task from the folder.`,
      "- Never push, open a pull request, or comment on or edit an issue: lathe refuses them here.",
      "",
      "## The task",
      `Run \`${lth} resume ${issue}\`, then build the task with the lth-build skill, sections 1 to 5: you are a task session. Tests first, evidence per criterion, then the review lenses \`${lth} review ${issue}\` names for the change's risk tier, and the judge.`,
      "",
      "## When you stop",
      "- Leave no process of your own running: wait for or stop anything you started in the background.",
      `- Built: write \`## Summary\` and \`## Pull request\` in the work file as the skill says, run \`${lth} work report ${issue}\`, and finish.`,
      `- A doubt the work can go on from, with a proposal easy to change later: write it in the work file's \`## Decisions\` as \`- [queue] <the doubt> — Proposal: <what you do>\` and go on with your proposal; the user answers it later, and lathe records it: never mark a \`[queue]\` line answered yourself. A different answer sent back later finds the task back in building: change the work, then the lenses of its tier, the judge and the report again.`,
      "- A doubt whose proposal is costly to undo or that stops the work, a decision a review raises, or the task blocked: write it in `## Decisions` as a `[blocking]` line with your proposal, and finish.",
      "- Finish with a short message: STATUS (BUILT, DECISION or BLOCKED), the HEAD commit, the judge's verdict per criterion, each lens's last round and findings, and any decision.",
    ].join("\n");
  },

  sessionCommand({ prompt, permissions }) {
    return ["claude", ...(permissions ? ["--permission-mode", permissions] : []), "--", prompt];
  },

  canContinue(folder) {
    // Claude Code keeps a folder's conversations in its projects folder, named by the path with every other character a dash.
    const config = process.env.CLAUDE_CONFIG_DIR || join(home(), ".claude");
    // Named after the session's cwd as the system gives it: symlinks resolved.
    let real = folder;

    try {
      real = realpathSync(folder);
    } catch {
      // A folder that is gone holds no conversation to continue either.
    }

    const projects = join(config, "projects", real.replace(/[^A-Za-z0-9]/g, "-"));

    try {
      return readdirSync(projects).some((f) => f.endsWith(".jsonl"));
    } catch {
      return false;
    }
  },

  backgroundCommand({ prompt, permissions, resume }) {
    return ["claude", "-p", ...(resume ? ["--continue"] : []), "--permission-mode", permissions, "--", prompt];
  },
};
