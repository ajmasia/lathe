/**
 * Routing plain requests to lathe's skills (ADR 0041): a session in a repo set up for lathe is told which skill each
 * kind of work goes through, and a message that asks for work on an issue by its number, in English or Spanish, gets a
 * reminder of its skill. Hints only: they start nothing and stop nothing, and a task's own session gets neither.
 */
import { existsSync } from "node:fs";
import { repoIdentity } from "./identity.ts";
import { repoConfigFile } from "./settings.ts";
import { taskSessionOf } from "./sessions.ts";
import { hasShared, setting } from "./shared.ts";

type Skill = "lth-grill" | "lth-build" | "lth-split" | "lth-orchestrate" | "lth-deliver" | "lth-setup" | "lth-lint";

/** The work each skill takes, as the session is told it. */
const WORK: Record<Skill, string> = {
  "lth-grill": "starting an issue, or aligning, refining or clarifying one, before any code",
  "lth-build": "building an issue already aligned",
  "lth-split": "splitting a feature too large for one pull request",
  "lth-orchestrate": "several issues at once, or work in parallel",
  "lth-deliver": "delivering a built task: its push, pull request and CI, and closing it once the user merged",
  "lth-setup": "setting the repo up for lathe, or bringing one set up earlier up to date",
  "lth-lint": "checking the project wiki",
};

/** What a session in a repo set up for lathe is told. */
export const routing = (): string =>
  [
    "lathe: this repo's work goes through lathe's skills. When the user asks for one of these, in any words or language, load its skill first:",
    ...Object.entries(WORK).map(([skill, work]) => `- ${skill}: ${work}`),
    'Name the skill in one line before you start its work, in the user\'s language (for instance "→ lth-grill: aligning #42 with you"), so a wrong pick shows at once. A skill the user names is the one to use, and one already at work keeps leading. Anything else needs no skill.',
  ].join("\n");

/** Only this much of a message is read: a request is short, and a pasted log must cost nothing. */
const READ = 4000;

// The patterns read a message in lower case without accents. Each asks for a verb where a clause starts, so that a
// question, a negation or a report ("did you start 42?", "don't start 42") matches nothing.

/** Words that may come before the verb. */
const LEAD = [
  "please|ok|okay|now|then|next|also|first|just|so|and|hey|hi|let'?s|we|go ahead and",
  "(?:can|could|would|will) you|(?:i want|i'd like|i need)(?: you)? to",
  "por favor|vale|venga|bien|ahora|luego|despues|tambien|primero|y|hola|vamos a|(?:me )?(?:puedes|podrias)|(?:quiero|necesito)(?: que)?",
  "(?:start|begin) to|(?:empieza|empezar|empieces|comienza|comenzar|comiences) a",
].join("|");
const START = `(?:^|[.,;:!?¿¡(]\\s*|\\s(?:and|then|y|luego|despues)\\s+)(?:(?:${LEAD})[\\s,]+)*`;

const THE = "(?:the |la |el |las |los )?";
const NOUN = "(?:issues?|tasks?|tickets?|tareas?|incidencias?)";
const REF = `${THE}(?:${NOUN} )?#?\\d+`;
/** A reference that can only be an issue: "fix 2" answers a list, "fix #2" does not. */
const MARKED = `${THE}(?:${NOUN} #?|#)\\d+`;
/** The same where only a small number is likely to answer a list or count something: "start with 2", "run 3 in parallel". */
const CLEAR = `(?:${MARKED}|${THE}\\d{2,})`;
const AND = "(?:\\s*,\\s*(?:and |y )?|\\s+(?:and|y|e|&)\\s+)";
const MORE = `(?:${AND}${REF})+`;
const REFS = `${REF}${MORE}`;
const PULL = "(?:pr|pull request|mr|merge request)";

const PARALLEL = "(?:in parallel|at once|at the same time|en paralelo|a la vez|al mismo tiempo)";

/** What may follow the number: "start 42 workers" and "build #42 failed" are about something else. */
const END = `(?!\\s+${PARALLEL})(?=\\s*(?:$|[;!?)]|[.,:](?:\\s|$))|\\s+(?:${[
  "and|then|now|please|first|next|today|again|but|with|without|in|into|on|for|from|using|before|after|when|once|until|while|unless|if|so|because",
  "y|e|luego|despues|ahora|primero|hoy|ya|pero|con|sin|en|para|por|sobre|encima|antes|cuando|mientras|hasta|si|porque",
].join("|")})\\b)`;

const BEGIN =
  "(?:start|begin)(?: (?:work|working))?(?: on)?|work on|pick up|tackle|empieza|empezar|empieces|empecemos|comienza|comenzar|comiences|comencemos|arranca|arrancar|arranques|arranquemos|inicia|iniciar|trabaja en|trabajar en|ponte con";
const ALIGN =
  "grill|align|alinea|alinear|alinees|(?:start|begin) (?:grilling|aligning)|(?:haz|hagamos|hacer|do) (?:the |el |un |a )?grill (?:de|of|on|a)";
/** These also answer a list, so they take a clear reference only. */
const PICK =
  "(?:start|begin)(?: work| working)? with|refine|clarify|refina|refinar|refines|aclara|aclarar|(?:empieza|empezar|empieces|empecemos|comienza|comenzar|comiences|comencemos|arranca|arrancar) (?:con|por)|vamos con";
const BUILD =
  "build|implement|develop|(?:start|begin) (?:building|implementing|developing)|construye|construir|construyas|construyamos|implementa|implementar|implementes|desarrolla|desarrollar|desarrolles";
const SPLIT = "split|slice|divide|dividir|dividas|dividamos|trocea|trocear";
/** These start several issues by themselves; "do 1 and 2" answers a list unless it says in parallel. */
const LAUNCH = `${BEGIN}|${ALIGN}|${BUILD}|launch|lanza|lanzar|lances|lancemos`;
const RUN = `${LAUNCH}|run|do|haz|hacer|ejecuta|ejecutar`;
const DELIVER = `deliver|ship|push|close|entrega|entregar|entregues|entreguemos|sube|subir|cierra|cerrar|cierres|(?:open|create|abre|abrir|abras|crea|crear) (?:the |a |la |el |una |un )?${PULL} (?:of|for|de|para)`;

const MERGED = "(?:merged|mergead[ao]s?|fusionad[ao]s?)";
const IS = "(?:is|are|was|were|got|has been|have been|esta|estan|ha sido)";
const JUST = "(?:just|already|now|finally|ya|por fin)";
const MERGE_REF = `${THE}(?:${PULL} (?:of |de )?)?${REF}(?:${AND}${REF})*`;
/** A merge told as done, not asked about. */
const TOLD = `(?=[^.,;!?]*(?:[.,;!]|$))`;

const asks = (...patterns: string[]) => new RegExp(`${START}(?:${patterns.join("|")})`);

/** The skill of each request; the first that matches in a place wins it. */
const ROUTES: [Skill, RegExp][] = [
  [
    "lth-orchestrate",
    asks(
      `(?:${LAUNCH}) ${REFS}${END}`,
      `(?:${PICK}) ${CLEAR}${MORE}${END}`,
      `(?:${RUN}|${PICK}) ${REFS} ${PARALLEL}\\b`,
      `${REFS} ${PARALLEL}\\b${TOLD}`,
      `(?:${RUN}) ${CLEAR} ${PARALLEL}\\b`,
      `${PARALLEL},? (?:(?:${RUN}) )?${REFS}${END}`,
    ),
  ],
  [
    "lth-grill",
    asks(`(?:${BEGIN}|${ALIGN}) ${REF}${END}`, `(?:${PICK}) ${CLEAR}${END}`, `(?:fix|do|arregla|arreglar|haz) ${MARKED}${END}`),
  ],
  ["lth-build", asks(`(?:${BUILD}) ${REF}${END}`)],
  ["lth-split", asks(`(?:${SPLIT}) ${REF}${END}`)],
  [
    "lth-deliver",
    asks(
      `(?:${DELIVER}) ${REF}${END}`,
      `(?:(?:i|we|i've|we've|i have|we have) )?(?:${JUST} )?(?:(?:he|hemos|${IS}) )?${MERGED} ${MERGE_REF}${END}${TOLD}`,
      `(?:acabo|acabamos) de (?:mergear|fusionar) ${MERGE_REF}${END}${TOLD}`,
      `${MERGE_REF} (?:${JUST} )?(?:${IS} )?(?:${JUST} )?${MERGED}${END}${TOLD}`,
    ),
  ],
];

/**
 * An id a tracker other than GitHub gives: a custom one (`PD-81175`) or ClickUp's own (`86c1ab2cd`); never the name of a
 * standard, which looks the same.
 */
const ID = /(?<![\w/.-])(?!(?:sha|md|aes|rsa|utf|iso|rfc|cve|ecma|http|node|base)-)(?:[a-z]{2,}[a-z0-9]*-\d{2,}|86[a-z0-9]{7})(?![\w-])/g;

/** The user's own words in `message`: no code, quoted lines nor tagged blocks, which are data; accents and case dropped. */
const plain = (message: string): string =>
  message
    .slice(0, READ)
    .replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g, " _ ")
    .replace(/<([a-z][\w-]*)[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, " _ ")
    .replace(/^\s*>.*$/gm, "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[‘’]/g, "'")
    .toLowerCase()
    .trim()
    .replace(/\s*\n\s*/g, " ; ")
    .replace(/\s+/g, " ");

/**
 * The skills `message` asks for work through, in the order it asks; none for a skill typed by its name.
 * With `ids`, the ids of a tracker other than GitHub count as issues too.
 */
export function skillsFor(message: string, ids = false): Skill[] {
  if (message.trimStart().startsWith("/")) return [];

  // Any such id reads as an issue's number: which one does not matter here.
  const text = ids ? plain(message).replace(ID, "#0") : plain(message);
  const found = ROUTES.map(([skill, pattern]) => ({ skill, at: text.search(pattern) })).filter(({ at }) => at >= 0);
  const several = found.some(({ skill }) => skill === "lth-orchestrate");

  return found
    .filter(({ skill }) => !several || (skill !== "lth-grill" && skill !== "lth-build"))
    .sort((a, b) => a.at - b.at)
    .map(({ skill }) => skill);
}

/** Whether a session in `cwd` is routed: in a repo set up for lathe, outside a task's own session. */
function routed(cwd: string): boolean {
  try {
    return (existsSync(repoConfigFile(repoIdentity(cwd).id)) || hasShared(cwd)) && taskSessionOf(cwd) === undefined;
  } catch {
    return false;
  }
}

/** What a session starting in `cwd` is told of the skills, or undefined where it is not routed. */
export const routingFor = (cwd: string): string | undefined => (routed(cwd) ? routing() : undefined);

/** Whether the repo of `cwd` has a tracker whose ids are not plain numbers. */
function otherIds(cwd: string): boolean {
  try {
    const tracker = setting(cwd, "tracker");

    return typeof tracker === "string" && tracker !== "" && tracker !== "github";
  } catch {
    // An external adapter its team shares, not accepted here yet: its ids may be of any shape.
    return true;
  }
}

/** The reminder a turn starting in `cwd` with `message` gets, or undefined. */
export function routeNote(cwd: string, message: string): string | undefined {
  // Read both ways before the repo is looked at: most messages match neither, and cost no git call.
  if (skillsFor(message, true).length === 0 && skillsFor(message).length === 0) return undefined;

  if (!routed(cwd)) return undefined;

  const skills = skillsFor(message, otherIds(cwd));

  if (skills.length === 0) return undefined;

  return [
    "lathe: this message reads like a request for work that goes through a skill:",
    ...skills.map((skill) => `- ${skill}: ${WORK[skill]}`),
    "Load it and name it in one line before you start. It is a hint: if the message asks for something else, or a skill is already at work, go on with that.",
  ].join("\n");
}
