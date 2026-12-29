/** The stand-in `gh`'s `pr create` and `pr edit` with files attached: the description's references to them get their addresses. */
import { readFileSync, writeFileSync, writeSync } from "node:fs";
import { parseArgs } from "node:util";
import type { State } from "./fake-gh.ts";

export function prAttach(state: State, [action, ...args]: string[], file: string, die: (code: number, message: string) => never): never {
  const edit = action === "edit";
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      repo: { type: "string", short: "R" },
      title: { type: "string" },
      head: { type: "string" },
      base: { type: "string" },
      draft: { type: "boolean" },
      "body-file": { type: "string" },
      attach: { type: "string", multiple: true },
    },
  });
  const [host, ...name] = (values.repo ?? "").split("/");
  const list = ((state.pulls ??= {})[name.join("/")] ??= []);
  const pr = edit ? list.find((p) => p.number === Number(positionals[0])) : undefined;
  let body = readFileSync(values["body-file"] === "-" ? 0 : values["body-file"]!, "utf8");
  let failed = "";
  let uploaded = 0;

  if (host !== state.host || (edit && !pr) || (!edit && (!values.head || !values.base || !values.title))) die(1, "gh: not found");

  // As gh does: in order, stopping at the first that fails.
  for (const path of values.attach ?? []) {
    if (path === state.failUpload) {
      failed = `failed to upload ${path}`;
      break;
    }

    (state.uploaded ??= []).push(readFileSync(path, "utf8"));
    uploaded++;
    body = body.replaceAll(`](${path.slice(2)})`, `](https://${host}/user-attachments/assets/${state.uploaded.length})`);
  }

  if (failed && uploaded === 0 && !edit) die(1, `${failed}\nno pull request was created`);

  const number = pr?.number ?? 100 + list.length;

  if (pr) Object.assign(pr, { title: values.title ?? pr.title }, failed && uploaded === 0 ? {} : { body });
  else {
    const { title, head, base, draft = false } = values;
    const opened = { sha: "f".repeat(40), state: "open", merged: false, assignees: [] };

    list.push({ number, title: title!, body, head: head!, base: base!, draft, ...opened });
  }

  writeFileSync(file, JSON.stringify(state));
  writeSync(1, `https://${host}/${name.join("/")}/pull/${number}\n`);

  if (failed) die(1, failed);

  process.exit(0);
}
