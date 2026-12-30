/**
 * A flow (ADR 0038): what a user does in the app, as data. A name and a list of steps, each one of six; anything else
 * is refused whole, before a browser starts. It never holds code, and nothing of it is run as any.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { parseDocument } from "yaml";
import { pageUrl } from "./capture.ts";
import { urlProblem } from "./env-local.ts";
import { LthError } from "./output.ts";
import { SHOT_NAME } from "./screenshots.ts";
import { isScheme, type View, widthOf } from "./view.ts";

export type Step =
  | { kind: "goto"; path: string }
  | { kind: "click"; selector: string }
  | { kind: "fill"; selector: string; text: string }
  | { kind: "expect"; text: string }
  | { kind: "screenshot"; name: string }
  | ({ kind: "view" } & Partial<View>);

export interface Flow {
  name: string;
  steps: Step[];
}

const MAX_BYTES = 64 * 1024;
const MAX_STEPS = 50;

const SHAPE =
  "a flow is YAML with a name and its steps, from: goto: <path>, click: <selector>, fill: { selector: <selector>, text: <text> }, expect: <text>, screenshot: <name>, view: { width: <320 to 3840>, scheme: light|dark }";

const refuse = (problem: string) => new LthError(`the flow was not run: ${problem}`, SHAPE);

const isMap = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

const hasOnly = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).length === keys.length && keys.every((k) => Object.hasOwn(value, k));

const isWords = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/** Each step's argument read into the step, or undefined when it is not one the step takes. */
const STEPS: Record<Step["kind"], (value: unknown) => Step | undefined> = {
  goto: (path) => (isWords(path) ? { kind: "goto", path } : undefined),
  click: (selector) => (isWords(selector) ? { kind: "click", selector } : undefined),
  // An empty text clears the field.
  fill: (value) =>
    isMap(value) && hasOnly(value, ["selector", "text"]) && isWords(value.selector) && typeof value.text === "string"
      ? { kind: "fill", selector: value.selector, text: value.text }
      : undefined,
  expect: (text) => (isWords(text) ? { kind: "expect", text } : undefined),
  screenshot: (name) => (typeof name === "string" && SHOT_NAME.test(name) ? { kind: "screenshot", name } : undefined),
  // From this step on, the page's width, its colour scheme, or both.
  view: (value) => {
    if (!isMap(value) || Object.keys(value).length === 0 || !Object.keys(value).every((k) => k === "width" || k === "scheme"))
      return undefined;

    const { width, scheme } = value;
    const px = widthOf(width);

    if ((width !== undefined && px === undefined) || (scheme !== undefined && !isScheme(scheme))) return undefined;

    return { kind: "view", ...(px === undefined ? {} : { width: px }), ...(scheme === undefined ? {} : { scheme }) };
  },
};

const isKind = (key: string): key is Step["kind"] => Object.hasOwn(STEPS, key);

function stepOf(value: unknown, n: number): Step {
  const keys = isMap(value) ? Object.keys(value) : [];
  const [key] = keys;

  if (!isMap(value) || key === undefined || keys.length > 1) throw refuse(`step ${n} is not one step with its argument`);

  if (!isKind(key)) throw refuse(`step ${n} is ${JSON.stringify(key)}, which is not a step`);

  const step = STEPS[key](value[key]);

  if (!step) throw refuse(`step ${n}, ${key}, has an argument it does not take`);

  return step;
}

/** The flow a text describes, every step of it checked. */
export function parseFlow(text: string): Flow {
  // Every scalar is text, as in lathe's config: `expect: 1.10` looks for 1.10.
  const doc = parseDocument(text, { schema: "failsafe" });

  if (doc.errors.length > 0) throw refuse(`it is not valid YAML: ${doc.errors[0]!.message.split("\n")[0]}`);

  let value: unknown;

  try {
    value = doc.toJS({ maxAliasCount: 0 });
  } catch {
    throw refuse("it has a YAML alias");
  }

  if (!isMap(value) || !hasOnly(value, ["name", "steps"])) throw refuse("it does not hold a name and steps, and nothing else");

  const { name, steps } = value;

  if (typeof name !== "string" || !SHOT_NAME.test(name)) throw refuse("its name is not lowercase letters, digits and dashes");

  if (!Array.isArray(steps) || steps.length === 0 || steps.length > MAX_STEPS) throw refuse(`it has no steps, or more than ${MAX_STEPS}`);

  const read = steps.map((s, i) => stepOf(s, i + 1));
  const shots = read.flatMap((s) => (s.kind === "screenshot" ? [s.name] : []));

  if (read[0]!.kind !== "goto") throw refuse("its first step is not a goto");

  if (new Set(shots).size < shots.length) throw refuse("two of its screenshots have the same name");

  for (const s of read) if (s.kind === "goto") refuseElsewhere(s.path);

  return { name, steps: read };
}

/** Refuses a page on another host even where there is no `env.url` to read it under. */
function refuseElsewhere(path: string): void {
  const here = "http://localhost/";

  if (!URL.canParse(path, here) || urlProblem(new URL(path, here).href))
    throw refuse(`${JSON.stringify(path)} is not a page on this machine`);
}

export function readFlow(file: string, cwd: string): Flow {
  const path = resolve(cwd, file);

  if (!existsSync(path) || !statSync(path).isFile() || statSync(path).size > MAX_BYTES)
    throw new LthError(`${file} is not a flow's file, of ${MAX_BYTES / 1024} KB at most`, SHAPE);

  return parseFlow(readFileSync(path, "utf8"));
}

/** The steps with each goto's whole URL, refused when it is not a page of the app at `envUrl`. */
export const underUrl = (steps: Step[], envUrl: string): Step[] =>
  steps.map((s) => (s.kind === "goto" ? { ...s, path: pageUrl(envUrl, s.path) } : s));

/** A step as the record says it; what a fill types is left out. */
export function inWords(step: Step): string {
  switch (step.kind) {
    case "goto":
      return `goto ${step.path}`;
    case "click":
    case "fill":
      return `${step.kind} ${step.selector}`;
    case "expect":
      return `expect ${JSON.stringify(step.text)}`;
    case "screenshot":
      return `screenshot ${step.name}`;
    case "view":
      return ["view", step.width === undefined ? "" : `${step.width} px`, step.scheme ?? ""].filter(Boolean).join(" ");
  }
}
