/** Markdown as a forge shows it: its HTML comments, its fenced code and its headings. */

/** What may come before a comment that starts a line: a list item's or a quote's mark, or an HTML tag. */
const STARTS_LINE = /^(?: {0,3}|[ \t]*(?:(?:[-*+]|\d{1,9}[.)]|>)[ \t]*)+)(?:<[A-Za-z/].*)?$/;

/**
 * The HTML comments of a text, which a forge never shows. One opened in a code span or a fenced block, or escaped,
 * is text the reader sees, so it is none. An unclosed one that starts a line runs to the end, as a forge reads it.
 */
function commentsIn(text: string): { from: number; to: number; closed: boolean }[] {
  const out: { from: number; to: number; closed: boolean }[] = [];
  let at = 0;
  let fence: string | undefined;
  // The line goes on after a comment that started it: a forge passes the rest through as HTML.
  let html = false;

  /** Where the paragraph `at` is in ends, a line a comment starts included: no code span or comment inside a line goes past it. */
  const paragraphEnd = () => {
    const end = text.slice(at).search(/\n(?:[ \t]*\r?\n| {0,3}<!--|[ \t]*(?:(?:[-*+]|\d{1,9}[.)]|>)[ \t]*)+<!--)/);

    return end < 0 ? text.length : at + end;
  };

  while (at < text.length) {
    if (at === 0 || text[at - 1] === "\n") {
      html = false;

      const next = text.indexOf("\n", at);
      const line = text.slice(at, next < 0 ? text.length : next + 1);
      const mark = /^\s*(`{3,}(?!.*`)|~{3,})/.exec(line)?.[1];

      if (fence !== undefined || mark !== undefined) {
        if (fence === undefined) fence = mark;
        else if (mark?.startsWith(fence)) fence = undefined;

        at += line.length;
        continue;
      }
    }

    if (text[at] === "\\") at = Math.min(at + 2, text.length);
    else if (text[at] === "`") {
      const run = /^`+/.exec(text.slice(at))![0];
      const rest = text.slice(at + run.length, paragraphEnd());
      const close = [...rest.matchAll(/`+/g)].find((m) => m[0].length === run.length);

      at += run.length + (close ? close.index + run.length : 0);
    } else if (text.startsWith("<!--", at)) {
      const line = text.slice(text.lastIndexOf("\n", at - 1) + 1, at);
      const startsLine: boolean = html || STARTS_LINE.test(line);
      // `<!-->` is a whole comment.
      const close = text.indexOf("-->", at + 2);
      const closed = close >= 0 && (startsLine || close < paragraphEnd());

      if (closed || (close < 0 && startsLine)) {
        const to = closed ? close + 3 : text.length;

        out.push({ from: at, to, closed });
        at = to;
        html = startsLine;
      } else at += 4;
    } else at++;
  }

  return out;
}

/** Text without its HTML comments. */
export function withoutComments(text: string): string {
  let out = "";
  let at = 0;

  for (const { from, to } of commentsIn(text)) {
    out += text.slice(at, from);
    at = to;
  }

  return out + text.slice(at);
}

/** What stands for a comment's character in a line: nothing in Markdown starts with it. */
const HIDDEN = "\0";

/** The text's lines, each comment's characters replaced, so none of them reads as Markdown and no line moves. */
export function visibleLines(text: string): string[] {
  let out = "";
  let at = 0;

  for (const { from, to } of commentsIn(text)) {
    out += text.slice(at, from) + text.slice(from, to).replace(/[^\r\n]/g, HIDDEN);
    at = to;
  }

  return (out + text.slice(at)).split(/\r?\n/);
}

/** The first line from which nothing more shows, as a comment there is never closed; undefined when all is closed. */
export function hiddenFrom(text: string): number | undefined {
  const comments = commentsIn(text);
  let from = comments.find((c) => !c.closed)?.from;

  if (from === undefined) return undefined;

  const lineOf = (i: number) => text.lastIndexOf("\n", i - 1) + 1;

  // Its line may start inside another comment, which ends there.
  for (const c of comments.toReversed()) if (c.from < lineOf(from) && c.to > lineOf(from)) from = c.from;

  return text.slice(0, lineOf(from)).split("\n").length - 1;
}

/** Whether each line is outside any fenced code block, the fences themselves left out. */
export function outsideFences(lines: string[]): boolean[] {
  let fence: string | undefined;

  return lines.map((l) => {
    // Backticks again on the same line make it a code span, which opens and closes no fence.
    const open = /^\s*(`{3,}(?!.*`)|~{3,})/.exec(l);

    if (fence) {
      if (open && open[1]!.startsWith(fence[0]!) && open[1]!.length >= fence.length) fence = undefined;

      return false;
    }

    if (open) {
      fence = open[1];

      return false;
    }

    return true;
  });
}

export interface Heading {
  level: number;
  /** Its words, spaced once. */
  words: string;
  /** Its first line, and the line after its last. */
  start: number;
  end: number;
}

const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;

/** A line that starts a list item, a quote or an HTML block, whose text no underline makes a heading. */
const BLOCK =
  /^ {0,3}(?:(?:[-*+]|\d{1,9}[.)])(?:\s|$)|>|<[!?]|<\/?[a-z][^>]*>\s*$|<\/?(?:details|summary|div|p|table|tr|td|th|ul|ol|li|h[1-6]|center)\b)/i;

/** The headings a reader sees, in both forms: `#` ones, and a paragraph underlined with `=` (level 1) or `-` (level 2). */
export function headingsIn(text: string): Heading[] {
  const lines = visibleLines(text);
  const outside = outsideFences(lines);
  const out: Heading[] = [];
  /** The paragraph so far; `plain` is false for one in a list, a quote or HTML, which an underline does not reach. */
  let paragraph: { start: number; text: string[]; plain: boolean } | undefined;

  const wordsOf = (t: string) => t.replaceAll(HIDDEN, "").trim().split(/\s+/).join(" ");

  lines.forEach((line, i) => {
    const hash = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/.exec(line);
    const under = /^ {0,3}(=+|-+)[ \t]*$/.exec(line);

    if (!outside[i] || line.trim() === "" || line.trimStart().startsWith(HIDDEN)) paragraph = undefined;
    else if (hash) {
      // A closing run of # is no part of the heading.
      const words = wordsOf(hash[2] ?? "").replace(/ #+$/, "");

      out.push({ level: hash[1]!.length, words, start: i, end: i + 1 });
      paragraph = undefined;
    } else if (under && paragraph?.plain) {
      out.push({ level: under[1]!.startsWith("=") ? 1 : 2, words: wordsOf(paragraph.text.join(" ")), start: paragraph.start, end: i + 1 });
      paragraph = undefined;
    } else if (RULE.test(line)) paragraph = undefined;
    else if (BLOCK.test(line)) paragraph = { start: i, text: [], plain: false };
    else if (paragraph) paragraph.text.push(line);
    // Indented as code, it starts no paragraph.
    else if (!/^(?: {4}| {0,3}\t)/.test(line)) paragraph = { start: i, text: [line], plain: true };
  });

  return out;
}
