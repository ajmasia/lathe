/** Exit codes every command uses: 0 done, 3 act on this, 1 error (ADR 0006). */
export type Code = 0 | 1 | 3;

export interface Result {
  ok: boolean;
  code: Code;
  data?: unknown;
  error?: string;
  hint?: string;
}

export const done = (data?: unknown): Result => ({ ok: true, code: 0, data });
export const act = (error: string, hint: string, data?: unknown): Result => ({ ok: false, code: 3, error, hint, data });
export const fail = (error: string, hint: string, data?: unknown): Result => ({ ok: false, code: 1, error, hint, data });

/** An error a command raises to stop with a hint. */
export class LthError extends Error {
  readonly hint: string;
  readonly code: Code;
  constructor(message: string, hint: string, code: Code = 1) {
    super(message);
    this.hint = hint;
    this.code = code;
  }
}

export function emit(result: Result): never {
  process.stdout.write(JSON.stringify(result) + "\n");
  process.exit(result.code);
}
