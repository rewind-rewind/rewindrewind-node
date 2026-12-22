/**
 * HTTP transport for the RewindRewind server SDK.
 *
 * Built on the global `fetch` (Node 18+, Bun) so the package carries zero
 * runtime dependencies. The single guarantee callers rely on: capture must
 * never throw into application code, so every failure mode here resolves to a
 * structured {@link TransportResult} instead of rejecting.
 */

export interface TransportResult {
  ok: boolean;
  status: number;
  /** Parsed JSON body when the response was JSON, otherwise undefined. */
  body?: unknown;
  /** Populated when the request failed before/without an HTTP response. */
  error?: string;
}

export interface TransportOptions {
  endpoint: string;
  apiKey: string;
  /** Per-request timeout in ms, enforced via AbortController. */
  timeoutMs: number;
  /** Extra attempts after a timeout, network error, 429 or 5xx. Default 0. */
  maxRetries?: number;
  /** First backoff in ms; doubles per attempt with jitter, capped at 2000. Default 250. */
  retryBaseMs?: number;
  debug?: boolean;
}

const MAX_BACKOFF_MS = 2000;

/**
 * POST a JSON body to `path`, returning a {@link TransportResult}. Resolves for
 * every outcome — HTTP errors, network failures, and timeouts alike — and never
 * rejects. Transient failures are retried with the same body, so a payload that
 * carries an `event_id` is stored once however many attempts reach the server.
 */
export async function post(
  path: string,
  body: unknown,
  options: TransportOptions,
): Promise<TransportResult> {
  const attempts = Math.max(0, Math.floor(options.maxRetries ?? 0)) + 1;
  let result: TransportResult = { ok: false, status: 0 };
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const outcome = await postOnce(path, body, options);
    result = outcome.result;
    if (result.ok || !retryable(result.status) || attempt === attempts) break;
    const delay = backoffMs(attempt, outcome.retryAfterMs, options.retryBaseMs ?? 250);
    if (options.debug) log("retrying", path, `attempt ${attempt} of ${attempts}`, `in ${delay}ms`);
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
  return result;
}

function retryable(status: number): boolean {
  return status === 0 || status === 429 || status >= 500;
}

function backoffMs(attempt: number, retryAfterMs: number | undefined, baseMs: number): number {
  if (retryAfterMs !== undefined) return Math.min(retryAfterMs, MAX_BACKOFF_MS);
  return Math.min(baseMs * 2 ** (attempt - 1) + Math.random() * baseMs, MAX_BACKOFF_MS);
}

function retryAfterMs(res: Response): number | undefined {
  const seconds = Number(res.headers.get("retry-after"));
  return res.headers.has("retry-after") && Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
}

async function postOnce(
  path: string,
  body: unknown,
  options: TransportOptions,
): Promise<{ result: TransportResult; retryAfterMs?: number }> {
  const url = `${options.endpoint}${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${options.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const parsed = await safeParseJson(res);
    const result: TransportResult = { ok: res.ok, status: res.status, body: parsed };
    if (options.debug) {
      // SECURITY: never log `options.apiKey`, the `Authorization` header, or the
      // request body — debug output must be safe to paste into a bug report. We
      // log only the path, status, and the server's response body.
      log(res.ok ? "sent" : "request failed", path, res.status, parsed);
    }
    return { result, retryAfterMs: retryAfterMs(res) };
  } catch (err) {
    const aborted = (err as { name?: string })?.name === "AbortError";
    const message = aborted
      ? `request timed out after ${options.timeoutMs}ms`
      : errorMessage(err);
    if (options.debug) log("transport error", path, message);
    return { result: { ok: false, status: 0, error: message } };
  } finally {
    clearTimeout(timer);
  }
}

async function safeParseJson(res: Response): Promise<unknown> {
  try {
    const text = await res.text();
    if (!text) return undefined;
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function log(...args: unknown[]): void {
  if (typeof console !== "undefined") console.debug("[rewindrewind]", ...args);
}
