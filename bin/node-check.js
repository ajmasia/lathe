// Plain JavaScript on purpose: it has to run on a Node too old to load lathe's TypeScript.

/**
 * The JSON answer for a Node too old to run lathe, or undefined when it can.
 * @param {string} version
 * @returns {{ ok: false, code: 1, error: string, hint: string } | undefined}
 */
export function nodeTooOld(version) {
  const major = Number(version.split(".")[0]);

  if (major >= 24) return undefined;

  return { ok: false, code: 1, error: `Node ${version} cannot run lth`, hint: "install Node 24 or later, then run lth again" };
}
