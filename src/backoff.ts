export interface BackoffOptions {
  baseMs: number;
  maxMs: number;
}

/**
 * Exponential delay with "full jitter": a random value between zero and the
 * limit. Without it, all messages that failed together would come back
 * together and hit the recovering server at the same moment.
 */
export function backoff(attempt: number, { baseMs, maxMs }: BackoffOptions, random = Math.random): number {
  const limit = Math.min(maxMs, baseMs * 2 ** (attempt - 1));
  return Math.round(random() * limit);
}

/** Reads a Retry-After header, given either in seconds or as a date. */
export function retryAfter(header: string | undefined, now: number): number {
  if (!header) return 0;
  const milliseconds = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now;
  return Number.isFinite(milliseconds) ? Math.max(0, milliseconds) : 0;
}
