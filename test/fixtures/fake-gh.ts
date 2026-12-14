/**
 * A stand-in for `gh`, as strict as the real one for the calls lathe makes: an unknown call fails as
 * gh does, comments come in pages of 100, a missing login and a missing issue fail with gh's exit
 * codes and messages. Its state is a JSON file named by FAKE_GH_STATE; posted comments are added to it.
 */
import { readFileSync, writeFileSync, writeSync } from "node:fs";

interface State {
  loggedIn: boolean;
  login: string;
  host: string;
  /** By `owner/name`; a repo missing here answers 404. */
  visibility?: Record<string, string>;
  issues: Record<
    string,
    {
      number: number;
      title: string;
      state: string;
      user: string;
      body: string;
      labels: string[];
      comments: { id: number; user: string; body: string; created_at: string }[];
    }
  >;
}

const file = process.env.FAKE_GH_STATE!;
const state = JSON.parse(readFileSync(file, "utf8")) as State;
const argv = process.argv.slice(2);

function die(code: number, message: string): never {
  process.stderr.write(message + "\n");
  process.exit(code);
}

function out(value: unknown): never {
  // Written synchronously: a large answer on a pipe would be cut by exit otherwise.
  writeSync(1, JSON.stringify(value) + "\n");
  process.exit(0);
}

if (!state.loggedIn) die(4, "To get started with GitHub CLI, please run:  gh auth login");

if (argv[0] !== "api" || argv[1] !== "--hostname") die(1, `unknown command ${JSON.stringify(argv)} for fake gh`);

if (argv[2] !== state.host) die(1, `none of the git remotes configured for this repository point to a known GitHub host: ${argv[2]}`);

const rest = argv.slice(3);

const issueOf = (path: string) => {
  const m = /^repos\/([^/]+\/[^/]+)\/issues\/(\d+)/.exec(path);
  const issue = m ? state.issues[`${m[1]}#${m[2]}`] : undefined;

  if (!issue) die(1, "gh: Not Found (HTTP 404)");

  return { key: `${m![1]}#${m![2]}`, issue, repo: m![1]! };
};

if (rest.length === 1 && rest[0] === "user") out({ login: state.login });

if (rest.length === 1 && /^repos\/[^/]+\/[^/]+$/.test(rest[0]!)) {
  const visibility = state.visibility?.[rest[0]!.slice(6)];

  if (!visibility) die(1, "gh: Not Found (HTTP 404)");

  out({ full_name: rest[0]!.slice(6), private: visibility !== "public", visibility });
}

if (rest.length === 1 && /^repos\/[^/]+\/[^/]+\/issues\/\d+$/.test(rest[0]!)) {
  const { issue, repo } = issueOf(rest[0]!);

  out({
    number: issue.number,
    title: issue.title,
    html_url: `https://${state.host}/${repo}/issues/${issue.number}`,
    state: issue.state,
    user: { login: issue.user },
    body: issue.body,
    labels: issue.labels.map((name) => ({ name })),
  });
}

if (
  rest.length === 3 &&
  rest[0] === "--paginate" &&
  rest[1] === "--slurp" &&
  /^repos\/[^/]+\/[^/]+\/issues\/\d+\/comments\?per_page=100$/.test(rest[2]!)
) {
  const { issue } = issueOf(rest[2]!);
  const pages = [];

  for (let i = 0; i < Math.max(1, issue.comments.length); i += 100) {
    pages.push(
      issue.comments.slice(i, i + 100).map((c) => ({ id: c.id, user: { login: c.user }, body: c.body, created_at: c.created_at })),
    );
  }

  out(pages);
}

if (
  rest.length === 3 &&
  rest[0] === "--paginate" &&
  rest[1] === "--slurp" &&
  /^repos\/[^/]+\/[^/]+\/issues\/\d+\/labels\?per_page=100$/.test(rest[2]!)
) {
  const { issue } = issueOf(rest[2]!);
  const pages = [];

  for (let i = 0; i < Math.max(1, issue.labels.length); i += 100) pages.push(issue.labels.slice(i, i + 100).map((name) => ({ name })));

  out(pages);
}

if (rest.length === 3 && rest[0] === "-X" && rest[1] === "DELETE" && /\/issues\/\d+\/labels\/[^/]+$/.test(rest[2]!)) {
  const { issue, key } = issueOf(rest[2]!);
  const name = decodeURIComponent(rest[2]!.split("/").at(-1)!);

  if (!issue.labels.includes(name)) die(1, "gh: Label does not exist (HTTP 404)");

  issue.labels = issue.labels.filter((l) => l !== name);
  state.issues[key] = issue;
  writeFileSync(file, JSON.stringify(state));
  out([]);
}

if (rest.length === 5 && rest[0] === "-X" && rest[1] === "POST" && /\/issues\/\d+\/labels$/.test(rest[2]!) && rest[3] === "--input") {
  const { issue, key } = issueOf(rest[2]!);
  const labels = (JSON.parse(readFileSync(0, "utf8")) as { labels: string[] }).labels;

  issue.labels = [...new Set([...issue.labels, ...labels])];
  state.issues[key] = issue;
  writeFileSync(file, JSON.stringify(state));
  out(issue.labels.map((name) => ({ name })));
}

if (
  rest.length === 5 &&
  rest[0] === "-X" &&
  rest[1] === "POST" &&
  /\/comments$/.test(rest[2]!) &&
  rest[3] === "--input" &&
  rest[4] === "-"
) {
  const { issue, repo, key } = issueOf(rest[2]!);
  const body = (JSON.parse(readFileSync(0, "utf8")) as { body?: unknown }).body;

  if (typeof body !== "string" || body === "") die(1, "gh: Validation Failed (HTTP 422)");

  const id = 9000 + issue.comments.length;

  issue.comments.push({ id, user: state.login, body, created_at: "2026-12-14T00:00:00Z" });
  state.issues[key] = issue;
  writeFileSync(file, JSON.stringify(state));
  out({ id, html_url: `https://${state.host}/${repo}/issues/${issue.number}#issuecomment-${id}`, body });
}

die(1, `unknown call ${JSON.stringify(argv)} for fake gh`);
