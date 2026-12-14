import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { LthError } from "../output.ts";
import { stateHome } from "../paths.ts";
import type { AgentAdapter, HookAnswer, HookEvent, InstallReport, Status } from "./adapter.ts";

type Json = Record<string, unknown>;

interface HookEntry {
  matcher?: string;
  hooks?: { type?: string; command?: string; timeout?: number; onFailure?: string }[];
}

const MARK = "hook pre-tool";
const MATCHER = "Read|NotebookRead|Edit|MultiEdit|Write|NotebookEdit|Grep|Glob|Bash";
const bin = join(import.meta.dirname, "..", "..", "bin", "lth.js");
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

const configDir = () => process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME || homedir(), ".claude");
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

function writeSettings(json: Json): void {
  const file = settingsFile();

  mkdirSync(dirname(file), { recursive: true });

  const tmp = `${file}.${process.pid}.tmp`;

  writeFileSync(tmp, JSON.stringify(json, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}

/** A copy of the settings as they are now (or a note that there were none), mode 600, before any change. */
function backup(text: string | undefined): string {
  const dir = join(stateHome(), "lth", "backups", "claude", new Date().toISOString().replaceAll(":", "-"));

  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const file = join(dir, text === undefined ? "settings.json.absent" : "settings.json");

  writeFileSync(file, text ?? "", { mode: 0o600 });

  return file;
}

/** Marks that lathe created the settings file, so uninstalling removes it again when nothing else is left. */
const createdMark = () => join(stateHome(), "lth", "claude-created-settings");

const isOurs = (entry: HookEntry) => entry.hooks?.some((h) => h.command?.includes(MARK)) ?? false;

function preToolEntries(json: Json): HookEntry[] {
  const hooks = json.hooks as Json | undefined;
  const list = hooks?.PreToolUse;

  return Array.isArray(list) ? (list as HookEntry[]) : [];
}

function withoutOurs(json: Json): Json {
  const hooks = { ...((json.hooks as Json | undefined) ?? {}) };
  const kept = preToolEntries(json).filter((e) => !isOurs(e));

  if (kept.length > 0) hooks.PreToolUse = kept;
  else delete hooks.PreToolUse;

  const out = { ...json, hooks };

  if (Object.keys(hooks).length === 0) delete (out as Json).hooks;

  return out;
}

function managedOnlyHooks(): boolean {
  for (const file of ["/etc/claude-code/managed-settings.json", join(configDir(), "remote-settings.json")]) {
    try {
      if (readJson(file)?.allowManagedHooksOnly === true) return true;
    } catch {
      // An unreadable managed file says nothing either way.
    }
  }

  return false;
}

const str = (value: unknown, what: string): string => {
  if (typeof value !== "string" || value === "") throw new LthError(`hook input without ${what}`, "this is a bug in lth");

  return value;
};

const optional = (value: unknown, what: string): string | undefined => (value === undefined ? undefined : str(value, what));

export const claude: AgentAdapter = {
  name: "claude",
  capabilities: { hooks: true, subagent: true, otherModel: true, session: true },
  credentialFiles: [".claude/.credentials.json", ".claude.json"],

  install(): InstallReport {
    const { text, json } = readSettings();
    const command = `${quote(process.execPath)} ${quote(bin)} ${MARK}`;
    const entry: HookEntry = { matcher: MATCHER, hooks: [{ type: "command", command, timeout: 10, onFailure: "block" }] };
    const next = withoutOurs(json);

    next.hooks = { ...((next.hooks as Json | undefined) ?? {}), PreToolUse: [...preToolEntries(next), entry] };

    if (JSON.stringify(next) === JSON.stringify(json)) return { settings: settingsFile(), changed: false };

    const saved = backup(text);

    if (text === undefined) {
      mkdirSync(dirname(createdMark()), { recursive: true, mode: 0o700 });
      writeFileSync(createdMark(), settingsFile() + "\n", { mode: 0o600 });
    }

    writeSettings(next);

    return { settings: settingsFile(), backup: saved, changed: true };
  },

  uninstall(): InstallReport {
    const { text, json } = readSettings();

    if (!preToolEntries(json).some(isOurs)) return { settings: settingsFile(), changed: false };

    const saved = backup(text);
    const next = withoutOurs(json);

    if (Object.keys(next).length === 0 && existsSync(createdMark())) rmSync(settingsFile());
    else writeSettings(next);

    rmSync(createdMark(), { force: true });

    return { settings: settingsFile(), backup: saved, changed: true };
  },

  hookStatus(): Status {
    let entries: HookEntry[];

    try {
      entries = preToolEntries(readSettings().json);
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e) };
    }

    const ours = entries.find(isOurs);

    if (!ours) return { ok: false, detail: "the read hook is not installed: run lth install" };

    if (!ours.hooks?.every((h) => !h.command?.includes(MARK) || h.onFailure === "block")) {
      return { ok: false, detail: "the read hook is installed without onFailure block: run lth install again" };
    }

    if (managedOnlyHooks()) return { ok: false, detail: "installed, but the organisation's managed settings run only their own hooks" };

    return { ok: true, detail: `installed in ${settingsFile()}` };
  },

  sandboxStatus(): Status {
    let sandbox: Json | undefined;

    try {
      sandbox = readSettings().json.sandbox as Json | undefined;
    } catch {
      sandbox = undefined;
    }

    return sandbox?.enabled === true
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

    switch (tool) {
      case "Read":
      case "Edit":
      case "MultiEdit":
      case "Write":
        return { cwd, request: { kind: "paths", paths: [str(a.file_path, "file_path")] } };

      case "NotebookRead":
      case "NotebookEdit":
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

  subagentCommand({ prompt, tools, model }) {
    return ["claude", "-p", prompt, "--allowedTools", tools.join(","), ...(model ? ["--model", model] : [])];
  },

  sessionCommand({ prompt }) {
    return ["claude", prompt];
  },
};
