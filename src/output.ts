/** Exit codes every command uses: 0 done, 3 act on this, 1 error (ADR 0006). */
export type Code = 0 | 1 | 3;

export interface Result {
  ok: boolean;
  code: Code;
  data?: unknown;
  error?: string;
  hint?: string;
  /** What the user should know beside the answer, said once. */
  notice?: string;
}

export const done = (data?: unknown): Result => ({ ok: true, code: 0, data });
export const act = (error: string, hint: string, data?: unknown): Result => ({ ok: false, code: 3, error, hint, data });
export const fail = (error: string, hint: string, data?: unknown): Result => ({ ok: false, code: 1, error, hint, data });

/** An error a command raises to stop with a hint. */
export class LthError extends Error {
  readonly hint: string;
  readonly code: Code;
  /** What the answer carries beside the error, such as what blocked it. */
  readonly data?: unknown;
  constructor(message: string, hint: string, code: Code = 1, data?: unknown) {
    super(message);
    this.hint = hint;
    this.code = code;
    this.data = data;
  }
}

/** An operation the adapter does not offer yet: a refusal, not a failure of the tracker. */
export class NotSupported extends LthError {
  constructor(tracker: string, what: string) {
    super(`${tracker} cannot ${what} yet`, `do it in ${tracker} itself for now`, 3);
  }
}

export function emit(result: Result): never {
  process.stdout.write(JSON.stringify(result) + "\n");
  process.exit(result.code);
}
