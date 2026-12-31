import type { AgentAdapter, CallEvent } from "./adapter.ts";

type Json = Record<string, unknown>;

/** What a call is shown with, at most. */
const SHOWN = 300;

const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

/** On one line, with no terminal codes, and cut: it is shown to the user. */
function shown(s: string): string {
  // eslint-disable-next-line no-control-regex
  const line = s.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, " ").trim();

  return line.length > SHOWN ? `${line.slice(0, SHOWN - 3)}...` : line;
}

/** A tool and what it is called on: its command, file or address, or else all its input. */
function callOf(tool: string, input: Json): string {
  const on = text(input.command) ?? text(input.file_path) ?? text(input.notebook_path) ?? text(input.url) ?? JSON.stringify(input);

  return shown(`${tool}: ${on}`);
}

/** Claude Code's events of a prompt: the user's message that starts a turn, and a call that may ask for permission. */
export const promptEvents: Pick<AgentAdapter, "promptEvent" | "promptAnswer" | "callEvent"> = {
  promptEvent(input) {
    const json = (input ?? {}) as Json;
    const cwd = text(json.cwd);

    return { ...(cwd ? { cwd } : {}), prompt: typeof json.prompt === "string" ? json.prompt : "" };
  },

  promptAnswer(context) {
    return JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: context } });
  },

  callEvent(input) {
    const json = (input ?? {}) as Json;
    const [cwd, agent, id, tool, message, main] = [
      json.cwd,
      json.agent_id,
      json.tool_use_id,
      json.tool_name,
      json.message,
      json.transcript_path,
    ].map(text);
    const event: CallEvent = { transcripts: main ? [main] : [] };

    // A subagent's calls are written in a file of its own, beside the session's (seen in 2.1.358).
    if (main && agent) event.transcripts.push(`${main.replace(/\.jsonl$/, "")}/subagents/agent-${agent}.jsonl`);

    if (cwd) event.cwd = cwd;

    if (agent) event.agent = agent;

    if (id) event.id = id;

    if (tool) event.call = callOf(tool, (json.tool_input ?? {}) as Json);

    if (message) event.message = shown(message);

    return event;
  },
};
