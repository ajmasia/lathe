/** Markdown as a forge shows it: its HTML comments, its fenced code and its headings. */

/** The marks of the lists and quotes a line is in. */
const MARKS = String.raw`[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+|>[ \t]?)*[ \t]*`;

const TAGS =
  "address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul";

/** A line that starts an HTML block whatever the line before it: a block's tag, or one that goes on past blank lines. */
const HTML_BLOCK = new RegExp(
  String.raw`^${MARKS}(?:</?(?:${TAGS})(?=[\s/>]|$)|<(?:pre|script|style|textarea)(?=[\s>]|$)|<\?|<![a-z]|<!\[CDATA\[)`,
  "i",
);

/** A tag alone on its line, never a link in angle brackets: an HTML block too, but not in a paragraph. */
const TAG_ALONE = new RegExp(String.raw`^${MARKS}</?[a-z][a-z0-9-]*(?=[\s/>])[^>]*>\s*$`, "i");

const startsHtml = (line: string) => HTML_BLOCK.test(line) || TAG_ALONE.test(line);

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
    // Indented as code, inside its list item, it closes nothing.
    const code = !open.before.includes(">") && /^[ \t]*/.exec(line)![0].replaceAll("\t", "    ").length >= open.before.length + 4;
    const closes =
      mark !== undefined &&
      mark.startsWith(open.mark) &&
      (open.before.includes(">") ? line.trim().replace(/^>\s*/, "") : line.trim()) === mark &&
      !code;

    return closes ? { fenced: true } : { fence: open, fenced: true };
  }

  return mark === undefined ? { fenced: false } : { fence: { mark, before: line.slice(0, line.indexOf(mark)) }, fenced: true };
}

/** Whether `line` is out of the list item or the quote that the marks `before` opened. */
function leaves(before: string, line: string): boolean {
  if (before.includes(">")) return !/^[ \t]*>/.test(line);

  return /\S/.test(before) && line.trim() !== "" && /^ */.exec(line)![0].length < before.length;
}

/** What ends a paragraph for a code span or a comment in it: a blank line, or one that starts any other block. */
const PARAGRAPH_END = new RegExp(
  String.raw`\n(?:[ \t]*\r?\n|[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])\s|#{1,6}\s|[-=*_]+[ \t]*(?:\r?\n|$)|\`{3}|~{3}|<[!?]|</?(?:${TAGS}|pre|script|style|textarea)(?=[\s/>]|$)|</?[a-z][a-z0-9-]*(?=[\s/>])[^>\n]*>[ \t]*(?:\r?\n|$)))`,
  "i",
);

/** An HTML block that goes on past blank lines, and what ends each. */
const LONG_HTML = new RegExp(String.raw`^${MARKS}<(?:(pre|script|style|textarea)(?=[\s>]|$)|(\?)|(![a-z])|(!\[CDATA\[))`, "i");

const LONG_ENDS = [/<\/(?:pre|script|style|textarea)>/i, /\?>/, />/, /\]\]>/];

/** The end of the HTML block a line starts and leaves open past blank lines, if it does. */
function longHtml(line: string): RegExp | undefined {
  const start = LONG_HTML.exec(line);
  const end = start && LONG_ENDS[start.slice(1).findIndex((g) => g !== undefined)];

  return end && !end.test(line.slice(start[0].length)) ? end : undefined;
}

const LIST_OR_QUOTE = /^[ \t]*(?:[-*+]|\d{1,9}[.)]|>)/;

/** How far a line must be indented to be, for sure, in the list item whose marks are `before`; no indent is, in a quote. */
const width = (before: string) => (/[>\t]/.test(before) ? Infinity : /^[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*/.exec(before)![0].length);

const HEADING = new RegExp(String.raw`^${MARKS}#{1,6}\s`);

/** Where the paragraph `at` is in ends: neither a code span nor a comment inside a line goes past it. */
function paragraphEnd(text: string, at: number): number {
  const heading = HEADING.test(text.slice(text.lastIndexOf("\n", at - 1) + 1, at));
  const end = text.slice(at).search(heading ? /\n/ : PARAGRAPH_END);

  return end < 0 ? text.length : at + end;
}

const indent = (line: string) => /^ */.exec(line)![0].length;

const LEADING_MARKS = new RegExp(`^${MARKS}`);

const MARKS_ONLY = new RegExp(`^${MARKS}$`);

interface Comment {
  from: number;
  to: number;
  closed: boolean;
  /** Where the block it is in starts, or the comment itself. */
  block: number;
}

/**
 * The HTML comments of a text, which a forge never shows. One opened in a code span or a fenced block, or escaped,
 * is text the reader sees, so it is none. An unclosed one that starts a line runs to the end, as a forge reads it.
 *
 * A forge ends an HTML block by rules of its own (at a blank line, with its list item...) and escapes a `-->` after
 * that, so the comment stays open and hides all that follows (#248). With `strict`, a comment that may be so is not
 * `closed`: to place a text that must show, where a doubt costs nothing. Without it, any `-->` closes one: to read what
 * a description says, where a doubt must not refuse it.
 */
function commentsIn(text: string, strict = false): Comment[] {
  const out: Comment[] = [];
  let at = 0;
  let fence: Fence | undefined;
  /** The HTML block `at` is in, where backticks, backslashes and fences mean nothing. */
  let html: { from: number; before: string; sure: boolean } | undefined;
  /** What ends that block, when it goes on past blank lines. */
  let long: RegExp | undefined;
  /** After a comment that started this line, or the end of a long block: the HTML block ends with the line. */
  let tail = false;
  let longEnded = false;
  /** Strict only: another block may hold the long one's end, as the long one may be over or never have started. */
  let longUnsure = false;
  /** Strict only: the fence whose end depends on the list or quote it may be in. Any comment in or after it is in doubt. */
  let unsure: { from: number; before: string; more?: boolean } | undefined;
  let listed = false;
  /** Where the paragraph that the line before may be of starts, which a tag alone on its line does not end. */
  let paragraph: number | undefined;

  const until = (end: RegExp) => {
    const found = text.slice(at).search(end);

    return found < 0 ? text.length : at + found;
  };

  /** The first line after `at` less indented than `least`, which may end the list item `at` is in. */
  const outdent = (least: number) => {
    let end = text.indexOf("\n", at);

    while (end >= 0) {
      const next = text.indexOf("\n", end + 1);
      const line = text.slice(end + 1, next < 0 ? text.length : next);

      if (line.trim() !== "" && indent(line) < least) return end;

      end = next;
    }

    return text.length;
  };

  /** Where the HTML block of the comment at `at` surely still goes on, given what its line has before it. */
  const blockEnd = (before: string): number => {
    if (!strict) return text.length;

    if (tail || long || unsure) return until(/\n/);

    if (!html) return outdent(width(before));

    const blank = until(/\n[ \t]*\r?\n/);

    return html.sure && html.before === "" ? blank : Math.min(blank, outdent(Math.max(width(html.before), width(before))));
  };

  /** Whether the fence that `at` opens closes with no line out of the list item it may be in: read alike in or out of it. */
  const closesWithin = (opened: Fence): boolean => {
    if (opened.before === "") return true;

    if (!listed && /^ +$/.test(opened.before) && opened.before.length < 4) return true;

    const least = width(opened.before);
    const lines = text.slice(at).split("\n").slice(1);
    const end = lines.findIndex((l) => fenceAfter({ ...opened, before: "" }, l).fence === undefined);

    const quote = /^> ?$/.test(opened.before);

    return (
      end >= 0 &&
      lines.slice(0, end + 1).every((l) => (quote ? /^> ?(?! {0,3}(?:>|[-*+]|\d))/.test(l) : l.trim() === "" || indent(l) >= least))
    );
  };

  /** Reads what the line at `at` starts or ends; whether it is of a fenced block, passed over whole. */
  const startLine = (line: string): boolean => {
    const blank = line.trim() === "";

    if (longEnded || (blank && !long)) html = undefined;

    tail = false;
    longEnded = false;

    if (!strict && html && html.before !== "" && leaves(html.before, line)) {
      html = undefined;
      long = undefined;
    }

    const above = html || fence || unsure ? undefined : paragraph;
    const alone = above !== undefined && !HTML_BLOCK.test(line) && TAG_ALONE.test(line);

    paragraph = blank || html || HEADING.test(line) ? undefined : (paragraph ?? at);

    // In a paragraph it is text, and else a block that takes no fence: where that matters, all after it is in doubt.
    if (alone && strict && /`|~~~|<!--|\\/.test(text.slice(at, until(/\n[ \t]*\r?\n/)))) unsure = { from: above, before: "", more: true };

    // A line in no list or quote is out of the fence that was in one, unless another fence may have opened meanwhile.
    if (unsure && !unsure.more && LIST_OR_QUOTE.test(unsure.before) && /^[^\s>*+\d-]/.test(line)) {
      unsure = undefined;
      fence = undefined;
    }

    // The block may have ended with its list or quote, and this line be a fence.
    if (strict && html && !unsure && !(html.sure && html.before === "") && FENCE.test(line))
      unsure = { from: html.from, before: "", more: true };

    if (!html && !unsure) {
      const step = fenceAfter(fence, line);

      if (strict && !fence && step.fence && !closesWithin(step.fence)) unsure = { from: at, before: step.fence.before };
      else {
        fence = step.fence;

        if (step.fenced) {
          listed ||= fence !== undefined && LIST_OR_QUOTE.test(fence.before);
          paragraph = undefined;

          return true;
        }
      }
    }

    if (unsure && unsure.from !== at && FENCE.test(line)) unsure.more = true;

    listed ||= LIST_OR_QUOTE.test(line);

    if (long) {
      longUnsure ||= startsHtml(line);
      // A quote's mark is not the end of a `<!`.
      tail = long.test(line.replace(LEADING_MARKS, ""));

      // Strict, one whose end is in doubt goes on to the end of the text.
      if (tail && !(strict && longUnsure)) {
        long = undefined;
        longEnded = true;
      }
    } else {
      longUnsure = html !== undefined;

      if (!html && !alone && startsHtml(line)) html = { from: at, before: /^[^<]*/.exec(line)![0], sure: HTML_BLOCK.test(line) };

      long = longHtml(line);
    }

    return false;
  };

  while (at < text.length) {
    if (at === 0 || text[at - 1] === "\n") {
      const next = text.indexOf("\n", at);
      const line = text.slice(at, next < 0 ? text.length : next + 1);

      if (startLine(line)) {
        at += line.length;
        continue;
      }
    }

    const raw: boolean = tail || html !== undefined || unsure !== undefined;

    if (text[at] === "\\" && !raw) at = Math.min(at + 2, text.length);
    else if (text[at] === "`" && !raw) {
      const run = /^`+/.exec(text.slice(at))![0];
      const rest = text.slice(at + run.length, paragraphEnd(text, at));
      // As many backticks as opened it, no more on either side.
      const close = new RegExp(`(?<!\`)${run}(?!\`)`).exec(rest);

      at += run.length + (close ? close.index + run.length : 0);
    } else if (text.startsWith("<!--", at)) {
      const before = text.slice(at === 0 ? 0 : text.lastIndexOf("\n", at - 1) + 1, at);
      // Indented as code it is text, unless a list may hold it.
      const code: boolean = !raw && /^(?: {4}| {0,3}\t)\s*$/.test(before) && !(strict && listed);
      const starts: boolean = raw || (!code && MARKS_ONLY.test(before));
      // `<!-->` is a whole comment.
      const close = text.indexOf("-->", at + 2);
      const closed = close >= 0 && close < (starts ? blockEnd(before) : paragraphEnd(text, at));

      if (closed || starts) {
        const to = closed ? close + 3 : text.length;

        out.push({ from: at, to, closed, block: unsure?.from ?? html?.from ?? at });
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
  const comments = commentsIn(text, true);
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

/** Whether a text put before line `n` may be in a comment, however the rest is read: between a `<!--` and its `-->`. */
export function maybeInComment(lines: string[], n: number): boolean {
  const before = lines.slice(0, n).join("\n");
  const after = lines.slice(n).join("\n");
  const close = after.indexOf("-->");
  const open = after.indexOf("<!--");

  return before.lastIndexOf("<!--") > before.lastIndexOf("-->") && close >= 0 && (open < 0 || close < open);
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

/** The line under a table's first one, which makes it a table: no underline makes its rows a heading. */
const TABLE = /^ {0,3}(?=.*\|)\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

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
    else if (BLOCK.test(line) || startsHtml(line)) paragraph = { start: i, text: [], plain: false };
    else if (paragraph) {
      if (TABLE.test(line) && paragraph.text.at(-1)?.includes("|")) paragraph.plain = false;

      paragraph.text.push(line);
    }
    // Indented as code, it starts no paragraph.
    else if (!/^(?: {4}| {0,3}\t)/.test(line)) paragraph = { start: i, text: [line], plain: true };
  });

  return out;
}
