/**
 * Routing plain requests to lathe's skills (ADR 0041): a session in a repo set up for lathe is told which skill each
 * kind of work goes through, and a message that asks for work on an issue by its number, in English or Spanish, gets a
 * reminder of its skill. Hints only: they start nothing and stop nothing, and a task's own session gets neither.
 */
import { existsSync } from "node:fs";
import { repoIdentity } from "./identity.ts";
import { repoConfigFile } from "./paths.ts";
import { taskSessionOf } from "./sessions.ts";

type Skill = "lth-grill" | "lth-build" | "lth-split" | "lth-orchestrate" | "lth-deliver" | "lth-setup" | "lth-lint";

/** The work each skill takes, as the session is told it. */
const WORK: Record<Skill, string> = {
  "lth-grill": "starting an issue, or aligning, refining or clarifying one, before any code",
  "lth-build": "building an issue already aligned",
  "lth-split": "splitting a feature too large for one pull request",
  "lth-orchestrate": "several issues at once, or work in parallel",
  "lth-deliver": "delivering a built task: its push, pull request and CI, and closing it once the user merged",
  "lth-setup": "setting the repo up for lathe",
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
].join("|");
const START = `(?:^|[.,;:!?¿¡(]\\s*|\\s(?:and|then|y|luego|despues)\\s+)(?:(?:${LEAD})[\\s,]+)*`;

const THE = "(?:the |la |el |las |los )?";
const NOUN = "(?:issues?|tasks?|tickets?|tareas?|incidencias?)";
/** An id a tracker gives that no plain number is: a custom one (`PD-81175`) or ClickUp's own (`86c1ab2cd`). */
const ID = "(?:[a-z]{2,}[a-z0-9]*-\\d{2,}|86[a-z0-9]{7})";
const REF = `${THE}(?:${NOUN} )?(?:#?\\d+|${ID})`;
/** A reference that can only be an issue: "fix 2" answers a list, "fix #2" does not. */
const MARKED = `${THE}(?:(?:${NOUN} #?|#)\\d+|(?:${NOUN} )?${ID})`;
const AND = "(?:\\s*,\\s*(?:and |y )?|\\s+(?:and|y|e|&)\\s+)";
const REFS = `${REF}(?:${AND}${REF})+`;
const PULL = "(?:pr|pull request|mr|merge request)";

/** What may follow the number: "start 42 workers" and "build #42 failed" are about something else. */
const END = `(?=\\s*(?:$|[;!?)]|[.,:](?:\\s|$))|\\s+(?:${[
  "and|then|now|please|first|next|today|again|but|with|without|in|into|on|for|from|using|before|after|when|if|so|because",
  "y|e|luego|despues|ahora|primero|hoy|ya|pero|con|sin|en|para|por|sobre|encima|antes|cuando|si|porque",
].join("|")})\\b)`;

const BEGIN =
  "(?:start|begin)(?: (?:work|working))?(?: (?:on|with))?|work on|pick up|tackle|empieza|empezar|empieces|empecemos|comienza|comenzar|comiences|comencemos|arranca|arrancar|arranques|arranquemos|inicia|iniciar|trabaja en|trabajar en|ponte con";
const ALIGN =
  "grill|align|refine|clarify|alinea|alinear|alinees|refina|refinar|refines|aclara|aclarar|(?:haz|hagamos|hacer|do) (?:the |el |un |a )?grill (?:de|of|on|a)";
const BUILD =
  "build|implement|develop|construye|construir|construyas|construyamos|implementa|implementar|implementes|desarrolla|desarrollar|desarrolles";
const SPLIT = "split|slice|divide|dividir|dividas|dividamos|trocea|trocear";
/** These start several issues by themselves; "do 1 and 2" answers a list unless it says in parallel. */
const LAUNCH = `${BEGIN}|${ALIGN}|${BUILD}|launch|lanza|lanzar|lances|lancemos`;
const RUN = `${LAUNCH}|run|do|haz|hacer|ejecuta|ejecutar`;
const DELIVER = `deliver|ship|push|close|entrega|entregar|entregues|entreguemos|sube|subir|cierra|cerrar|cierres|(?:open|create|abre|abrir|abras|crea|crear) (?:the |a |la |el |una |un )?${PULL} (?:of|for|de|para)`;

const PARALLEL = "(?:in parallel|at once|at the same time|en paralelo|a la vez|al mismo tiempo)";
const MERGED = "(?:merged|mergead[ao]s?|fusionad[ao]s?)";
const IS = "(?:is|are|has been|have been|esta|estan|ha sido)";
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
      `(?:(?:${RUN}) )?${REFS} ${PARALLEL}\\b${TOLD}`,
      `(?:${RUN}) ${REF} ${PARALLEL}\\b`,
      `${PARALLEL},? (?:(?:${RUN}) )?${REFS}${END}`,
    ),
  ],
  ["lth-grill", asks(`(?:${BEGIN}|${ALIGN}) ${REF}${END}`, `(?:fix|do|arregla|arreglar|haz|vamos con) ${MARKED}${END}`)],
  ["lth-build", asks(`(?:${BUILD}) ${REF}${END}`)],
  ["lth-split", asks(`(?:${SPLIT}) ${REF}${END}`)],
  [
    "lth-deliver",
    asks(
      `(?:${DELIVER}) ${REF}${END}`,
      `(?:(?:i|we|i've|we've|i have|we have|he|hemos|ya|ya he|${IS}|ya ${IS}) )?${MERGED} ${MERGE_REF}${END}${TOLD}`,
      `${MERGE_REF} (?:(?:ya |already |now )?(?:${IS} )?(?:ya |already |now )?)${MERGED}${END}${TOLD}`,
    ),
  ],
];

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

/** The skills `message` asks for work through, in the order it asks; none for a skill typed by its name. */
export function skillsFor(message: string): Skill[] {
  if (message.trimStart().startsWith("/")) return [];

  const text = plain(message);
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
    return existsSync(repoConfigFile(repoIdentity(cwd).id)) && taskSessionOf(cwd) === undefined;
  } catch {
    return false;
  }
}

/** What a session starting in `cwd` is told of the skills, or undefined where it is not routed. */
export const routingFor = (cwd: string): string | undefined => (routed(cwd) ? routing() : undefined);

/** The reminder a turn starting in `cwd` with `message` gets, or undefined. */
export function routeNote(cwd: string, message: string): string | undefined {
  const skills = skillsFor(message);

  if (skills.length === 0 || !routed(cwd)) return undefined;

  return [
    "lathe: this message reads like a request for work that goes through a skill:",
    ...skills.map((skill) => `- ${skill}: ${WORK[skill]}`),
    "Load it and name it in one line before you start. It is a hint: if the message asks for something else, or a skill is already at work, go on with that.",
  ].join("\n");
}
