import { headingsIn, outsideFences, visibleLines } from "../src/markdown.ts";

const escaped = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** A stand-in for a forge's renderer that agrees with lathe's own reading: its headings, and the other lines a reader sees. */
export function renderAsRead(text: string): string {
  const lines = visibleLines(text).map((l) => l.replaceAll("\0", ""));
  const outside = outsideFences(visibleLines(text));
  const headings = headingsIn(text);

  return lines
    .flatMap((line, i) => {
      const heading = headings.find((h) => i >= h.start && i < h.end);

      if (heading) return i === heading.start ? [`<h${heading.level} dir="auto">${escaped(heading.words)}</h${heading.level}>`] : [];

      if (line.trim() === "") return [];

      return outside[i] ? [`<p dir="auto">${escaped(line.replaceAll("**", ""))}</p>`] : [`<pre><code>${escaped(line)}</code></pre>`];
    })
    .join("\n");
}
