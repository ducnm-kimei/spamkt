// Facts of a driver/ORM error chain, shared by every module that maps database refusals to HTTP or
// domain errors (S1-16p). Messages and SQLSTATEs only: never parameters or SQL.
const STATE_RE = /^(?=.*\d)[0-9A-Z]{5}$/;

/** Walks the error and its causes (at most 5 levels): message text and SQLSTATE of each level. */
export function chainFacts(error: unknown): { messages: string[]; states: string[] } {
  const messages: string[] = [];
  const states: string[] = [];
  let e: unknown = error;
  for (let depth = 0; depth < 5 && typeof e === 'object' && e !== null; depth += 1) {
    const x = e as { message?: unknown; code?: unknown; cause?: unknown };
    if (typeof x.message === 'string') messages.push(x.message);
    if (typeof x.code === 'string' && STATE_RE.test(x.code)) states.push(x.code);
    e = x.cause;
  }
  return { messages, states };
}
