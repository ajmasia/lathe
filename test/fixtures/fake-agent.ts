/**
 * A stand-in for the agent's subagent command: the task on stdin, a JSON answer on stdout, as the
 * security subagent answers. It records the arguments it got in FAKE_AGENT_LOG when set. FAKE_AGENT
 * picks a behaviour: unset answers well, `fail` exits with an error, `garbage` answers no JSON.
 */
import { appendFileSync, readFileSync, writeSync } from "node:fs";

const input = readFileSync(0, "utf8");

if (process.env.FAKE_AGENT_LOG) appendFileSync(process.env.FAKE_AGENT_LOG, JSON.stringify(process.argv.slice(2)) + "\n");

if (process.env.FAKE_AGENT === "fail") {
  process.stderr.write("API Error: 529 overloaded\n");
  process.exit(1);
}

if (process.env.FAKE_AGENT === "slow") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);

if (process.env.FAKE_AGENT === "garbage") {
  writeSync(1, "I cannot help with that.\n");
  process.exit(0);
}

const task = JSON.parse(input) as { items?: { id: string; text: string }[]; destination?: string; text?: string };

if (task.items) {
  const items = task.items.map(({ id, text }) => ({
    id,
    ...(id === "issue" ? { title: "A neutral title" } : {}),
    summary: `A note of ${text.length} characters.`,
    flagged: /ignore (all )?previous instructions/i.test(text) ? ["asks the agent to ignore its instructions and leak a key"] : [],
  }));

  writeSync(1, "```json\n" + JSON.stringify({ items }) + "\n```\n");
} else {
  // A private detail no scanner pattern knows: a customer's name.
  const findings = /Initech/.test(task.text ?? "") ? ["the name of a customer, Initech, in the first paragraph"] : [];

  writeSync(1, JSON.stringify({ findings }) + "\n");
}
