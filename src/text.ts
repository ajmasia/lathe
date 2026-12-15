import { LthError } from "./output.ts";

/** A yes/no word as a boolean; `Boolean("false")` is true, so words are never cast. */
export function parseBool(word: string): boolean {
  const w = word.trim().toLowerCase();

  if (["true", "yes", "1"].includes(w)) return true;

  if (["false", "no", "0"].includes(w)) return false;

  throw new LthError(`not true or false: ${JSON.stringify(word)}`, "use true or false");
}

/** An issue reference (`4`, `#4`, `##4`) as its number. */
export function issueNumber(ref: string): number {
  const m = /^#*([1-9][0-9]*)$/.exec(ref.trim());

  if (!m) throw new LthError(`not an issue number: ${JSON.stringify(ref)}`, "give the issue number, such as 4 or #4");

  return Number(m[1]);
}

/** Replaces every `search` by `replacement` taken literally: `$&`, `$1` or `$'` mean nothing. */
export function literalReplace(text: string, search: string, replacement: string): string {
  return text.split(search).join(replacement);
}

/** NFC, the form names are compared in. */
export const nfc = (s: string): string => s.normalize("NFC");

/** Whether two names are the same once normalised (an NFD name on disk against an NFC one in text). */
export const sameName = (a: string, b: string): boolean => nfc(a) === nfc(b);

export interface OptionSpec {
  usage: string;
  /** Options that take a value: `--name <value>`. */
  values: string[];
  /** Options that take none: `--name`. */
  flags: string[];
  /** Options that take a value and may be given more than once: `--name <value>...`. */
  lists?: string[];
}

export interface Parsed {
  positional: string[];
  values: Record<string, string>;
  flags: Record<string, true>;
  /** Each list option's values, in the order given. */
  lists: Record<string, string[]>;
}

/**
 * Splits arguments by the command's own options. Unknown options, `--x=v` forms, a value option
 * without a value and a value given twice are refused; words after a bare `--` are positional.
 */
export function parseOptions(argv: string[], spec: OptionSpec): Parsed {
  const out: Parsed = { positional: [], values: Object.create(null), flags: Object.create(null), lists: Object.create(null) };
  const lists = spec.lists ?? [];
  const refuse = (msg: string) => new LthError(msg, spec.usage || "lth help");

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;

    if (arg === "--") {
      out.positional.push(...argv.slice(i + 1));
      break;
    }

    if (!arg.startsWith("-") || arg === "-") {
      out.positional.push(arg);
      continue;
    }

    const eq = /^--([^=]+)=/.exec(arg);

    if (eq && (spec.values.includes(eq[1]!) || lists.includes(eq[1]!)))
      throw refuse(`write --${eq[1]} <value> as two words: --${eq[1]} ${arg.slice(eq[0].length)}`);

    const name = arg.startsWith("--") ? arg.slice(2) : "";

    if (name && spec.flags.includes(name)) {
      out.flags[name] = true;
    } else if (name && lists.includes(name)) {
      const value = argv[i + 1];

      if (value === undefined || value === "" || value.startsWith("-")) throw refuse(`--${name} needs a value`);

      (out.lists[name] ??= []).push(value);
      i++;
    } else if (name && spec.values.includes(name)) {
      const value = argv[i + 1];

      if (value === undefined || value === "" || value.startsWith("-")) throw refuse(`--${name} needs a value`);

      if (Object.hasOwn(out.values, name)) throw refuse(`--${name} can be given once`);

      out.values[name] = value;
      i++;
    } else {
      throw refuse(`unknown option ${arg}`);
    }
  }

  return out;
}
