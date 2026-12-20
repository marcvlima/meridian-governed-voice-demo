/**
 * withRetry — dependency-free retry with exponential backoff.
 * Re-throws the last error once attempts are exhausted.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  opts?: {
    attempts?: number;
    backoffMs?: number;
    shouldRetry?: (err: unknown) => boolean;
  },
): Promise<T> {
  const attempts = opts?.attempts ?? 3;
  const base = opts?.backoffMs ?? 250;
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (opts?.shouldRetry && !opts.shouldRetry(err)) break;
      if (i + 1 < attempts) {
        await new Promise((resolve) => setTimeout(resolve, base * 2 ** i));
      }
    }
  }
  throw lastErr;
}

/**
 * True for failures worth retrying: timeouts, network drops, HTTP 5xx and
 * 429. Permanent failures — 4xx, missing credentials, validation — return
 * false so the caller gives up immediately. [NFR2.5]
 */
export function isTransientHttpError(err: unknown): boolean {
  if (err instanceof Error && err.name === "AbortError") return true;
  const msg = err instanceof Error ? err.message : String(err);
  return (
    // Anchored to the status formats adapters emit ("http_503",
    // "failed: 503") — a path like "/metrics/500" can't false-positive.
    /(?:http_|failed: |status[ =])(5\d\d|429)\b/.test(msg) ||
    /fetch failed|networkerror|econnreset|etimedout|enotfound|eai_again|socket hang up/i.test(
      msg,
    )
  );
}
