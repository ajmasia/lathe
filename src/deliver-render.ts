/** A pull request's description as the forge itself shows it: whether its Risk section and the template's headings do (#264). */
import type { Forge } from "./contract.ts";
import { headingProblems, shownHeading, templateProblems } from "./deliver-template.ts";
import { LthError } from "./output.ts";
import { scan } from "./publish.ts";
import type { Risk } from "./risk.ts";

/** Comments whole, tags with their quoted attributes, and the text between them; a `<` alone is text. */
const PIECES = /<!--[\s\S]*?(?:-->|$)|<(\/?)([a-z][a-z0-9-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>|[^<]+|</gi;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" };

const textOf = (html: string) => html.replace(/&(amp|lt|gt|quot|#39);/g, (_, name: string) => ENTITIES[name]!);

const spaced = (text: string) => text.trim().split(/\s+/).join(" ");

interface RenderedHeading {
  level: number;
  words: string;
  /** Inside a `<details>`, which starts collapsed. */
  folded: boolean;
  /** The text a reader sees under it, up to the next heading of its level or above: none that is code or collapsed. */
  under: string;
}

/** The headings of a rendered page, those in a code block left out. */
export function renderedHeadings(html: string): RenderedHeading[] {
  const out: RenderedHeading[] = [];
  let details = 0;
  let pre = 0;
  let heading: RenderedHeading | undefined;

  for (const [piece, slash, tag] of html.matchAll(PIECES)) {
    if (piece.startsWith("<!--")) continue;

    const name = tag?.toLowerCase();
    const step = slash ? -1 : 1;

    if (name === undefined) {
      if (heading) heading.words += piece;
      else if (details === 0 && pre === 0) {
        // Each heading this text is under: the last one, and those of a higher level before it.
        let level = 7;

        for (const h of out.toReversed()) {
          if (h.level >= level) continue;

          h.under += piece;
          level = h.level;
        }
      }
    } else if (name === "details") details = Math.max(0, details + step);
    else if (name === "pre") pre = Math.max(0, pre + step);
    else if (/^h[1-6]$/.test(name) && pre === 0) {
      if (slash) heading = undefined;
      else {
        heading = { level: Number(name[1]), words: "", folded: details > 0, under: "" };
        out.push(heading);
      }
    }
  }

  return out.map((h) => ({ ...h, words: spaced(textOf(h.words)), under: spaced(textOf(h.under)) }));
}

/** Whether a reader sees the Risk section: its heading, and what lathe wrote under it. */
const riskShown = (headings: RenderedHeading[], risk: Risk) =>
  headings.some(
    (h) =>
      h.level === 2 &&
      !h.folded &&
      h.words.toLowerCase() === "risk" &&
      // Up to the files: a path may hold what Markdown takes as marks.
      h.under.includes(`Tier ${risk.tier}: ${risk.why.split(":")[0]}`),
  );

export interface Rendering {
  /** What the page misses of the template's headings; undefined when the forge did not render it. */
  problems?: string[];
  /** Why there is no page, when there is none. */
  notRendered?: string;
  /** Said plainly in the preview: what the page hides, or that nothing but lathe's own reading was checked. */
  warning?: string;
}

/**
 * Why the scanner keeps a description and its template from the forge's renderer, if it does: it failed on either, or
 * found something in the template. A finding in the description stops the publication before.
 */
export function keptBack(scanWarning: string | undefined, template: string | undefined, cwd: string, home: string): string | undefined {
  if (scanWarning !== undefined) return "the scanner failed";

  if (template === undefined) return undefined;

  const { findings, warning } = scan(template, cwd, home, "the template");

  if (findings.length > 0) return `the scanner found ${findings.map((f) => `${f.kind} in ${f.where}`).join("; ")}`;

  return warning === undefined ? undefined : "the scanner failed";
}

/** Why the template's headings that lathe reads as missing were not settled by the forge, for the refusal to say. */
export const unsettled = (body: string, template: string | undefined, rendering: () => Rendering): string | undefined =>
  template !== undefined && templateProblems(body, template).length > 0 ? rendering().notRendered : undefined;

/**
 * How the forge shows `body`, asked once and only when needed; never when the scanner kept it back (`kept` says why).
 * The template is rendered too, so its headings are compared as they show, whatever marks they hold.
 */
export function renderingOf(
  forge: Pick<Forge, "name" | "renderMarkdown">,
  { body, risk, template, kept }: { body: string; risk: Risk; template?: string; kept?: string },
): () => Rendering {
  let rendering: Rendering | undefined;

  const notRendered = (why: string): Rendering => ({
    notRendered: why,
    warning: `WARNING: ${why}; that the Risk section${template === undefined ? "" : " and the template's headings"} will show is lathe's own reading of the Markdown.`,
  });

  const render = (): Rendering => {
    if (kept !== undefined) return notRendered(`the description was not rendered as ${forge.name} shows it (${kept})`);

    let page: string | undefined;
    let wantedPage: string | undefined;

    try {
      page = forge.renderMarkdown(body);
      wantedPage = page === undefined || template === undefined ? "" : forge.renderMarkdown(template);
    } catch (e) {
      if (!(e instanceof LthError)) throw e;

      return notRendered(`${forge.name} did not render the description (${e.message})`);
    }

    if (page === undefined || wantedPage === undefined) return notRendered(`${forge.name} has no API to render the description`);

    const headings = renderedHeadings(page);
    const wanted = renderedHeadings(wantedPage).filter((h) => h.words !== "");
    // A heading the template itself collapses shows as the template has it.
    const same = (a: RenderedHeading, b: RenderedHeading) => shownHeading(a).same === shownHeading(b).same;
    const have = headings.filter((h) => !h.folded || wanted.some((w) => w.folded && same(w, h)));
    const problems = headingProblems(wanted.map(shownHeading), have.map(shownHeading));
    const hidden = [...(riskShown(headings, risk) ? [] : ["the Risk section does not show"]), ...problems];

    if (hidden.length === 0) return { problems };

    return {
      problems,
      warning: `WARNING: as ${forge.name} renders this description, ${hidden.join("; ")}: look for a code block, a <details> or a comment that takes it in.`,
    };
  };

  return () => (rendering ??= render());
}
