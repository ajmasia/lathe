/** The language of what a repo publishes (ADR 0033): pull request descriptions, issue bodies, comments and closing summaries. */
import { getValue, readRepoConfig } from "./config.ts";
import { repoIdentity } from "./identity.ts";
import { LthError } from "./output.ts";

/** A language code as BCP 47 writes it: `es`, `pt-BR`, `zh-Hans`. Never free text: the skills read it. */
const CODE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$/;

const problemOf = (value: unknown) =>
  typeof value === "string" && CODE.test(value) ? undefined : `language is a code such as es or pt-BR, not ${JSON.stringify(value)}`;

/** Why `lth config set` refuses a language setting, or undefined for one it takes and for any other key. */
export function languageSetProblem(user: boolean, key: string, value: string): string | undefined {
  if (key.startsWith("language.")) return `${key} would turn language into a map lathe cannot use: set language itself`;

  if (key !== "language") return undefined;

  if (user) return "language is a repo setting only: one on this machine would never be read";

  return problemOf(value);
}

/** The repo's `language` for the skills to publish in; nothing when unset (English); why, when it cannot be used. */
export function publishedLanguage(cwd: string): { language?: string; languageProblem?: string } {
  let value: unknown;

  try {
    value = getValue(readRepoConfig(repoIdentity(cwd).id), "language");
  } catch (e) {
    if (e instanceof LthError) return { languageProblem: e.message };

    throw e;
  }

  if (value === undefined || value === null || value === "") return {};

  const problem = problemOf(value);

  return problem ? { languageProblem: problem } : { language: value as string };
}
