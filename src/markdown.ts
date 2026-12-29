/** Markdown as a forge shows it: its HTML comments, its fenced code and its headings. */

/** The marks of the lists and quotes a line is in. */
const MARKS = String.raw`[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+|>[ \t]?)*[ \t]*`;

const TAGS =
  "address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|pre|script|search|section|style|summary|table|tbody|td|textarea|tfoot|th|thead|title|tr|track|ul";

/** A line that starts an HTML block, which runs to a blank line and takes no Markdown: a block's tag, or a tag alone. */
const HTML = new RegExp(String.raw`^${MARKS}(?:</?(?:${TAGS})(?=[\s/>]|$)|</?[a-z][^>]*>\s*$|<[?!][^-])`, "i");

/** A fence's marks. Backticks again on the same line make it a code span, which opens and closes no fence. */
const FENCE = new RegExp(String.raw`^${MARKS}(\`{3,}(?!.*\`)|~{3,})`);

interface Fence {
  mark: string;
  /** What its line has before it: the marks of the list or quote it is in, which it ends with. */
  before: string;
}

/** The fence open after `line`, given the one open before it, and whether the line belongs to a fenced block. */
function fenceAfter(open: Fence | undefined, line: string): { fence?: Fence; fenced: boolean } {
  const mark = FENCE.exec(line)?.[1];

  if (open && !leaves(open.before, line)) {
    const closes = mark !== undefined && mark.startsWith(open.mark) && line.trim().replace(/^>\s*/, "") === mark;

    return closes ? { fenced: true } : { fence: open, fenced: true };
  }

  return mark === undefined ? { fenced: false } : { fence: { mark, before: line.slice(0, line.indexOf(mark)) }, fenced: true };
}

/** Whether `line` is out of the list item or the quote that the marks `before` opened. */
function leaves(before: string, line: string): boolean {
  if (before.includes(">")) return !/^[ \t]*>/.test(line);

  return /\S/.test(before) && line.trim() !== "" && /^ */.exec(line)![0].length < before.length;
}

/** What ends a paragraph for a code span or a comment in it: a blank line, or a line that starts an HTML block. */
const PARAGRAPH_END = new RegExp(String.raw`\n(?:[ \t]*\r?\n|${MARKS}(?:<!--|</?(?:${TAGS})(?=[\s/>]|$)))`, "i");

const MARKS_ONLY = new RegExp(`^${MARKS}$`);

interface Comment {
  from: number;
  to: number;
  closed: boolean;
  /** Where the HTML block it is in starts, or the comment itself. */
  block: number;
}

/**
 * The HTML comments of a text, which a forge never shows. One opened in a code span or a fenced block, or escaped,
 * is text the reader sees, so it is none. One whose HTML block may end before its `-->` runs to the end, not `closed`:
 * a forge escapes that `-->`, as the text it then is, and the comment stays open (#248).
 */
function commentsIn(text: string): Comment[] {
  const out: Comment[] = [];
  let at = 0;
  let fence: Fence | undefined;
  /** Inside an HTML block, where backticks, backslashes and fences mean nothing. */
  let html = false;
  let htmlFrom = 0;
  /** After a comment that started this line, whose HTML block ends with the line. */
  let tail = false;

  const until = (end: RegExp) => {
    const found = text.slice(at).search(end);

    return found < 0 ? text.length : at + found;
  };

  /** Where the paragraph `at` is in ends, an HTML block included: no code span or comment inside a line goes past it. */
  const paragraphEnd = () => until(PARAGRAPH_END);

  /** Where the HTML block of the comment at `at` surely still goes on, given what its line has before it. */
  const blockEnd = (before: string): number => {
    if (tail) return until(/\n/);

    if (html) return Math.min(until(/\n[ \t]*\r?\n/), before.trim() === "" ? text.length : outdent(before));

    return before === "" ? text.length : outdent(before);
  };

  /** The first line less indented than the comment, which may end the list item it is in; any line ends a quote's. */
  const outdent = (before: string) => {
    const width = before.includes(">") ? Infinity : /^[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*/.exec(before)![0].length;
    let end = text.indexOf("\n", at);

    while (end >= 0) {
      const next = text.indexOf("\n", end + 1);
      const line = text.slice(end + 1, next < 0 ? text.length : next);

      if (line.trim() !== "" && /^ */.exec(line)![0].length < width) return end;

      end = next;
    }

    return text.length;
  };

  while (at < text.length) {
    if (at === 0 || text[at - 1] === "\n") {
      const next = text.indexOf("\n", at);
      const line = text.slice(at, next < 0 ? text.length : next + 1);
      const step = html && line.trim() !== "" ? { fenced: false } : fenceAfter(fence, line);

      tail = false;
      fence = step.fence;

      if (step.fenced) {
        html = false;
        at += line.length;
        continue;
      }

      const inHtml: boolean = line.trim() !== "" && (html || HTML.test(line));

      if (inHtml && !html) htmlFrom = at;

      html = inHtml;
    }

    const raw: boolean = html || tail;

    if (text[at] === "\\" && !raw) at = Math.min(at + 2, text.length);
    else if (text[at] === "`" && !raw) {
      const run = /^`+/.exec(text.slice(at))![0];
      const rest = text.slice(at + run.length, paragraphEnd());
      // As many backticks as opened it, no more on either side.
      const close = new RegExp(`(?<!\`)${run}(?!\`)`).exec(rest);

      at += run.length + (close ? close.index + run.length : 0);
    } else if (text.startsWith("<!--", at)) {
      const before = text.slice(at === 0 ? 0 : text.lastIndexOf("\n", at - 1) + 1, at);
      const starts: boolean = raw || MARKS_ONLY.test(before);
      // `<!-->` is a whole comment.
      const close = text.indexOf("-->", at + 2);
      const closed = close >= 0 && close < (starts ? blockEnd(before) : paragraphEnd());

      if (closed || starts) {
        const to = closed ? close + 3 : text.length;

        out.push({ from: at, to, closed, block: html ? htmlFrom : at });
        at = to;
        tail = starts;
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

/**
 * The first line from which nothing lathe adds would show as it should, as a comment or a fenced block there is never
 * closed; undefined when all is closed.
 */
export function hiddenFrom(text: string): number | undefined {
  const comments = commentsIn(text);
  const lines = visibleLines(text);
  const lineOf = (i: number) => text.slice(0, i).split("\n").length - 1;
  const open = comments.find((c) => !c.closed);
  let fence: Fence | undefined;
  let fenceLine: number | undefined;

  lines.forEach((line, i) => {
    const next = fenceAfter(fence, line).fence;

    if (next !== fence) fenceLine = next && i;

    fence = next;
  });

  const cuts = [...(open ? [lineOf(open.block)] : []), ...(fenceLine === undefined ? [] : [fenceLine])];

  if (cuts.length === 0) return undefined;

  let cut = Math.min(...cuts);

  // That line may start inside another comment, which ends there.
  for (const c of comments.toReversed()) if (lineOf(c.from) < cut && lineOf(c.to) >= cut) cut = lineOf(c.from);

  return cut;
}

/** Whether each line is outside any fenced code block, the fences themselves left out. */
export function outsideFences(lines: string[]): boolean[] {
  let fence: Fence | undefined;

  return lines.map((line) => {
    const step = fenceAfter(fence, line);

    fence = step.fence;

    return !step.fenced;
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

/** A line that starts a list item or a quote, whose text no underline makes a heading. */
const BLOCK = /^ {0,3}(?:(?:[-*+]|\d{1,9}[.)])(?:\s|$)|>)/;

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
    else if (BLOCK.test(line) || HTML.test(line)) paragraph = { start: i, text: [], plain: false };
    else if (paragraph) paragraph.text.push(line);
    // Indented as code, it starts no paragraph.
    else if (!/^(?: {4}| {0,3}\t)/.test(line)) paragraph = { start: i, text: [line], plain: true };
  });

  return out;
}
