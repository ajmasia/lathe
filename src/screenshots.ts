/**
 * A task's screenshots in its pull request (ADR 0034): kept in the task's folder by `lth capture`, named in the
 * description as images by their file name, and uploaded as the forge's own attachments, never into the repo.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Attachments, Forge } from "./contract.ts";
import { config } from "./inspect.ts";
import { headingsIn, hiddenFrom, maybeInComment, outsideFences, visibleLines } from "./markdown.ts";
import { act, LthError, type Result } from "./output.ts";
import { quoted } from "./publish.ts";
import { appendEvent, taskFiles } from "./task.ts";
import { uiFiles, uiPaths } from "./ui.ts";

/** What a screenshot shows, as its file's name. */
export const SHOT_NAME = /^[a-z0-9][a-z0-9-]{0,79}$/;

/** What a forge takes: GitHub's own limits, through `gh`. */
const MAX_BYTES = 10 * 1024 * 1024;
const MAX_SHOTS = 50;

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const isPng = (bytes: Buffer) => bytes.subarray(0, PNG.length).equals(PNG);

export const shotsFolder = (dir: string) => join(dir, "screenshots");

/** The width and colour scheme a page is taken at: 1280 px and light unless asked otherwise. */
export interface View {
  width: number;
  scheme: "light" | "dark";
}

export const DEFAULT_VIEW: View = { width: 1280, scheme: "light" };

const MIN_WIDTH = 320;
const MAX_WIDTH = 3840;

/** The view a width and a scheme ask for, as the user gave them, over the default; refused when one is not one lathe takes. */
export function viewOf(asked: { width?: unknown; scheme?: unknown }, over: View = DEFAULT_VIEW): View {
  const { width, scheme } = asked;
  const px = typeof width === "string" && /^\d{1,5}$/.test(width) ? Number(width) : typeof width === "number" ? width : NaN;

  if (width !== undefined && !(Number.isInteger(px) && px >= MIN_WIDTH && px <= MAX_WIDTH))
    throw new LthError(`the width is a number of pixels from ${MIN_WIDTH} to ${MAX_WIDTH}`, "such as --width 375", 1);

  if (scheme !== undefined && scheme !== "light" && scheme !== "dark")
    throw new LthError("the colour scheme is light or dark", "such as --scheme dark", 1);

  return { width: width === undefined ? over.width : px, scheme: (scheme as View["scheme"] | undefined) ?? over.scheme };
}

/** Where the view each screenshot was taken at is kept: a dot file, never taken for a screenshot. */
const viewsFile = (dir: string) => join(shotsFolder(dir), ".views.json");

/** The view of each screenshot, by name; one taken before lathe kept them was taken at the default. */
function viewsOf(dir: string): Record<string, View> {
  try {
    const read = JSON.parse(readFileSync(viewsFile(dir), "utf8")) as unknown;

    return read !== null && typeof read === "object" && !Array.isArray(read) ? (read as Record<string, View>) : {};
  } catch {
    return {};
  }
}

/** Keeps the view a screenshot was taken at, beside it. */
export function keepView(dir: string, name: string, view: View): void {
  writeFileSync(viewsFile(dir), JSON.stringify({ ...viewsOf(dir), [name]: view }), { mode: 0o600 });
}

const viewFor = (views: Record<string, View>, name: string): View => {
  const kept = views[name];

  try {
    return kept === undefined ? DEFAULT_VIEW : viewOf(kept);
  } catch {
    return DEFAULT_VIEW;
  }
};

export interface Shot {
  name: string;
  path: string;
  view: View;
  /** Read once: what the approved hash covers is what is uploaded. */
  bytes: Buffer;
  sha: string;
}

/** A screenshot as the description shows it: its image's text, and its address when the forge already has these bytes. */
export type PlacedShot = Shot & { shows: string; url?: string };

const fileOf = (shot: Pick<Shot, "name">) => `${shot.name}.png`;

/** The task's screenshots, by name; one that is not a picture `lth capture` could have saved stops it. */
export function screenshotsOf(dir: string): Shot[] {
  const folder = shotsFolder(dir);

  if (!existsSync(folder)) return [];

  // A dot starts one still being taken.
  const files = readdirSync(folder)
    .filter((f) => !f.startsWith("."))
    .sort();

  if (files.length > MAX_SHOTS)
    throw new LthError(
      `the task has ${files.length} screenshots, and at most ${MAX_SHOTS} go in a pull request`,
      `delete some of ${folder}`,
      3,
    );

  const views = viewsOf(dir);

  return files.map((f) => {
    const path = join(folder, f);
    const name = f.replace(/\.png$/, "");
    const stat = lstatSync(path);
    const bytes = f !== name && SHOT_NAME.test(name) && stat.isFile() && stat.size <= MAX_BYTES ? readFileSync(path) : undefined;

    if (!bytes || !isPng(bytes))
      throw new LthError(
        `${path} is not a screenshot that can be uploaded: a PNG of 10 MB at most, as lth capture saves it`,
        "take it again with lth capture, or delete it",
        3,
      );

    return { name, path, view: viewFor(views, name), bytes, sha: createHash("sha256").update(bytes).digest("hex") };
  });
}

/**
 * What stops the pull request of a change to the interface (ADR 0034), or nothing: no screenshots, said with how to
 * take them, or with the `env.*` settings the repo lacks to run its app.
 */
export function withoutScreenshots(cwd: string, issue: string, files: string[], shots: Shot[]): Result | undefined {
  const touched = uiFiles(files, uiPaths(cwd));

  if (touched.length === 0 || shots.length > 0) return undefined;

  const unset = ["env.url", "env.up"].filter((key) => !config(cwd, key));
  const id = quoted(issue);
  const take = `lth env up ${id}, then lth capture ${id} <path> --name <what-it-shows> for each view it changes, then lth env down ${id}`;

  return act(
    `the change touches the interface (ui.paths) and the task has no screenshots${unset.length > 0 ? `; the repo has no ${unset.join(" nor ")}, so its app cannot be captured yet` : ""}`,
    unset.length > 0
      ? `set them from the main checkout (${unset.map((key) => `lth config set ${key} '<value>'`).join(", ")}); then ${take}`
      : take,
    { files: touched, ...(unset.length > 0 ? { unset } : {}) },
  );
}

/** What stops screenshots a forge would have to upload and cannot, or nothing. */
export function notAttachable(forge: Forge, shots: PlacedShot[]): Result | undefined {
  const problem = shots.some((s) => s.url === undefined) ? forge.noAttachments() : undefined;

  return (
    problem && act(`${problem.problem}, so the task's screenshots cannot go in the pull request and nothing was published`, problem.hint)
  );
}

/** What the forge has of the task's screenshots, by name: the last upload of each. */
function uploadsOf(dir: string): Map<string, { sha: string; url: string }> {
  const file = taskFiles(dir).events;
  const out = new Map<string, { sha: string; url: string }>();

  if (!existsSync(file)) return out;

  for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean)) {
    const e = JSON.parse(line) as { event: string; files?: { name: string; sha: string; url: string }[] };

    if (e.event === "screenshots-uploaded") for (const { name, sha, url } of e.files ?? []) out.set(name, { sha, url });
  }

  return out;
}

/** Where a description names a screenshot's file, up to what follows the name. */
const REFERENCE = /\]\((?:\.\/)?([a-z0-9][a-z0-9-]*)\.png(?=[\s)])/g;

const IMAGE = /!\[((?:\\.|[^\]\\\n])*)\]\((?:\.\/)?([a-z0-9][a-z0-9-]*)\.png(?=[\s)])/g;

/** An image at a relative `.png` address, which no forge can show but for a screenshot uploaded in its place. */
const LOCAL_IMAGE = /!\[(?:\\.|[^\]\\\n])*\]\(<?(?![a-z][a-z0-9+.-]*:|\/\/)([^\s()<>]+\.png)(?=[\s)>])/gi;

/** The description as a reader sees it: without its comments and its code. */
function readable(body: string): string {
  const lines = visibleLines(body);
  const outside = outsideFences(lines);

  return lines
    .filter((_, i) => outside[i])
    .join("\n")
    .replace(/`+[^`\n]+`+/g, "");
}

/** The images of a description that name a screenshot, by its name, each with its text. */
function imagesIn(body: string): Map<string, string> {
  const out = new Map<string, string>();

  for (const [, text, name] of readable(body).matchAll(IMAGE)) if (!out.has(name!)) out.set(name!, text!.trim());

  return out;
}

/** The description with `block` in its Screenshots section, or in a new one, before Risk: never where a reader would not see it. */
function inSection(body: string, block: string): string {
  const all = body.split("\n");
  const cut = hiddenFrom(body) ?? all.length;
  const lines = all.slice(0, cut);
  const headings = headingsIn(lines.join("\n"));
  const named = (words: string) => headings.findIndex((h) => h.words.toLowerCase() === words);
  const at = named("screenshots");
  const own = headings[at];
  const end = own && (headings.slice(at + 1).find((h) => h.level <= own.level)?.start ?? lines.length);
  const inOwn = end !== undefined && !maybeInComment(lines, end);
  const risk = headings[named("risk")]?.start;
  const to = inOwn ? end : risk !== undefined && !maybeInComment(lines, risk) ? risk : lines.length;
  const before = all.slice(0, to).join("\n").trimEnd();
  const after = all.slice(to).join("\n").trim();

  return [before, ...(inOwn ? [] : ["## Screenshots"]), block, after].filter(Boolean).join("\n\n") + "\n";
}

/**
 * The description with every screenshot in it as an image: those it does not name go in its Screenshots section. One
 * the forge has already is named by its address there, and only new or changed ones by their file, to be uploaded.
 * A picture the task does not have stops it: it would show broken.
 */
export function placeScreenshots(dir: string, given: string, shots: Shot[]): { body: string; shots: PlacedShot[] } {
  const files = new Set(shots.map(fileOf));
  const unknown = [...readable(given).matchAll(LOCAL_IMAGE)].map((m) => m[1]!).filter((f) => !files.has(f.replace(/^\.\//, "")));

  if (unknown.length > 0)
    throw new LthError(
      `the description names pictures that are not among the task's screenshots: ${[...new Set(unknown)].join(", ")}`,
      `${shots.length > 0 ? `the task has ${[...files].join(", ")}` : "the task has none"}: correct the name, take the image out of the description, or take it with lth capture`,
      3,
    );

  if (shots.length === 0) return { body: given, shots: [] };

  const uploads = uploadsOf(dir);
  let body = given.replace(/\r\n/g, "\n");

  // A text read back from the forge has their addresses: a changed one is uploaded again in its place.
  for (const s of shots) {
    const old = uploads.get(s.name);

    if (old) body = body.replaceAll(`](${old.url}`, `](${fileOf(s)}`);
  }

  const named = imagesIn(body);
  const missing = shots.filter((s) => !named.has(s.name));
  const words = (s: Shot) => s.name.replaceAll("-", " ");

  if (missing.length > 0) body = inSection(body, missing.map((s) => `![${words(s)}](${fileOf(s)})`).join("\n\n"));

  const placed = shots.map((s) => {
    const upload = uploads.get(s.name);

    return { ...s, shows: named.get(s.name) || words(s), ...(upload?.sha === s.sha ? { url: upload.url } : {}) };
  });
  const urls = new Map(placed.flatMap((s) => (s.url === undefined ? [] : [[s.name, s.url] as const])));

  body = body.replace(REFERENCE, (all, name: string) => (urls.has(name) ? `](${urls.get(name)}` : all));

  return { body, shots: placed };
}

/** What a preview says of each: where it is, to look at, what it shows, and whether it would be uploaded. */
export const shownShots = (shots: PlacedShot[]) =>
  shots.length === 0
    ? {}
    : {
        screenshots: shots.map(({ name, path, shows, view, url }) => ({
          name,
          path,
          shows,
          width: view.width,
          scheme: view.scheme,
          ...(url ? { url } : { upload: true }),
        })),
      };

export const SHOTS_ASK =
  "; and every screenshot (screenshots): open each path so they see the picture itself, with what it shows and its width and colour scheme, as nothing else checks an image";

/** The images' part of what an approval covers: a changed one needs a new preview. */
export const shotsHash = (shots: PlacedShot[]) => shots.map((s) => `${s.name}:${s.sha}`).join(",");

/** Runs `publish` with the screenshots the forge lacks in a folder of their own, written from the bytes that were approved. */
export function withAttachments<R>(shots: PlacedShot[], publish: (attachments?: Attachments) => R): R {
  const left = shots.filter((s) => s.url === undefined);

  if (left.length === 0) return publish();

  const dir = mkdtempSync(join(tmpdir(), "lth-screenshots-"));

  try {
    for (const s of left) writeFileSync(join(dir, fileOf(s)), s.bytes, { mode: 0o600 });

    return publish({ dir, files: left.map(fileOf) });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The addresses the forge put in place of the files `sent` names; none when the text it has is not that one. */
function addressesIn(sent: string, now: string): Map<string, string> {
  const text = now.replace(/\r\n/g, "\n").trimEnd();
  const out = new Map<string, string>();
  let from = 0;
  let at = 0;

  for (const m of sent.trimEnd().matchAll(REFERENCE)) {
    const before = `${sent.slice(from, m.index)}](`;

    if (!text.startsWith(before, at)) return new Map();

    at += before.length;

    const address = /^[^()\s]+/.exec(text.slice(at, at + 2048))?.[0] ?? "";

    at += address.length;
    from = m.index + m[0].length;

    if (address.startsWith("https://") && !out.has(m[1]!)) out.set(m[1]!, address);
  }

  return out;
}

/**
 * After a pull request took its screenshots: keeps the address the forge gave each, so an edit uploads none twice,
 * and says which it does not have.
 */
export function recordUploads(
  forge: Forge,
  dir: string,
  branch: string,
  sent: string,
  shots: PlacedShot[],
  problem?: string,
): string | undefined {
  const left = shots.filter((s) => s.url === undefined);

  if (left.length === 0) return undefined;

  let now: string | undefined;

  try {
    now = forge.pullRequestText(branch)?.body;
  } catch (e) {
    if (!(e instanceof LthError)) throw e;
  }

  const urls = now === undefined ? new Map<string, string>() : addressesIn(sent, now);
  const files = left.flatMap(({ name, sha }) => (urls.has(name) ? [{ name, sha, url: urls.get(name)! }] : []));
  const missing = left.filter((s) => !urls.has(s.name)).map((s) => s.name);

  if (files.length > 0) appendEvent(dir, { event: "screenshots-uploaded", files });

  if (missing.length === 0 && problem === undefined) return undefined;

  return `${missing.length > 0 ? `these screenshots were not seen in the pull request: ${missing.join(", ")}` : "the forge reported a problem with the screenshots"}${problem ? ` (${problem})` : ""}; look at it, and lth pr edit with the same description uploads what it lacks`;
}
