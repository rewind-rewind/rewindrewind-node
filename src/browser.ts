/**
 * The browser install snippet, as a string this package can render.
 *
 * The hosted browser SDK installs in two parts: an ES5 pre-load stub, then
 * `RewindRewind.init(...)`. The stub is not scaffolding. `rewind.js` is fetched
 * `async`, so the stub owns the temporary `error`, `unhandledrejection` and
 * `window.onerror` hooks that cover the window between page parse and the
 * bundle landing — which is exactly where import-map failures, boot-time
 * syntax errors on older engines and framework boot errors happen.
 *
 * That snippet used to be copied into each app's layout by hand, which is how
 * an install falls behind without anyone noticing: an old stub keeps reporting
 * steady-state errors, so nothing looks broken, while every error thrown early
 * is dropped. Shipping it from the package makes the stub a versioned
 * dependency, so Dependabot carries future fixes into every app on its own.
 *
 * @example
 * ```tsx
 * import { browserSnippet } from "@rewindrewind/node";
 *
 * <script dangerouslySetInnerHTML={{
 *   __html: browserSnippet({ key: env.REWINDREWIND_PROJECT_KEY, environment: "production" }),
 * }} />
 * ```
 */

/** Default origin serving both the bundle and the ingestion API. */
const DEFAULT_ORIGIN = "https://rewindrewind.com";

/** Every public method of the bundle, shimmed so early calls queue. */
const QUEUED_METHODS = [
  "init",
  "captureException",
  "captureEvent",
  "captureMessage",
  "addBreadcrumb",
  "identify",
  "setIdentity",
  "setTags",
  "setContext",
  "flush",
] as const;

export interface BrowserSnippetOptions {
  /** The project's public ingestion key (`rrpub_…`). */
  key: string;
  /** Deploy environment, e.g. "production". */
  environment?: string;
  /** Release identifier, e.g. a git SHA. */
  release?: string;
  /** Scheme and host serving the bundle. Defaults to rewindrewind.com. */
  origin?: string;
  /**
   * Anything else the browser SDK's `init()` accepts — `sampleRate`,
   * `trackVisits`, `ignoreErrors`, `denyUrls`. Values are JSON-serialized, so
   * pass regular-expression filters as strings, which the SDK matches as
   * case-insensitive substrings.
   */
  init?: Record<string, unknown>;
}

/**
 * The pre-load stub on its own. Order-independent and safe to re-execute:
 * inline `<script>` tags re-run on SPA / Hotwire-Turbo body swaps, so every
 * assignment is guarded and the temporary hooks are installed exactly once.
 *
 * @param origin scheme and host serving `/sdk/v1/rewind.js`.
 */
export function browserPreloadStub(origin: string = DEFAULT_ORIGIN): string {
  const src = `${origin.replace(/\/+$/, "")}/sdk/v1/rewind.js`;
  return `(function (w, d) {
  var r = (w.RewindRewind = w.RewindRewind || { _q: [] });
  ${JSON.stringify(QUEUED_METHODS)}
    .forEach(function (m) { r[m] = r[m] || function () { (r._q = r._q || []).push([m, arguments]); }; });
  r._earlyErrorHandler = r._earlyErrorHandler || function (e) {
    r.captureException(e.error || e.message, { filename: e.filename, line: e.lineno, column: e.colno });
  };
  r._earlyRejectionHandler = r._earlyRejectionHandler || function (e) {
    if (e.reason instanceof Error || (typeof e.reason === "string" && e.reason.length))
      r.captureException(e.reason, { source: "unhandledrejection" });
  };
  r._earlyOnError = r._earlyOnError || function (msg, src, ln, col, err) {
    r.captureException(err || msg, { filename: src, line: ln, column: col });
    return r._priorOnError ? r._priorOnError.apply(this, arguments) : undefined;
  };
  if (!r._loading) {
    r._loading = 1;
    w.addEventListener("error", r._earlyErrorHandler);
    w.addEventListener("unhandledrejection", r._earlyRejectionHandler);
    r._priorOnError = w.onerror;
    w.onerror = r._earlyOnError;
    var s = d.createElement("script"); s.async = 1; s.crossOrigin = "anonymous"; s.src = ${JSON.stringify(src)}; d.head.appendChild(s);
  }
})(window, document);`;
}

/**
 * The complete snippet: stub, then `init()`. Drop the return value straight
 * into an inline `<script>` — it is already escaped for that context.
 */
export function browserSnippet(options: BrowserSnippetOptions): string {
  const { key, environment, release, origin, init } = options;
  const config: Record<string, unknown> = { key, ...init };
  if (environment !== undefined) config.environment = environment;
  if (release !== undefined) config.release = release;

  return `${browserPreloadStub(origin)}\nRewindRewind.init(${jsonForScript(config)});`;
}

/**
 * JSON safe to embed in an inline `<script>`.
 *
 * An HTML parser ends the script at the first `</script`, wherever it appears
 * — inside a string literal included — so a project key or release string
 * containing one would otherwise break out of the element. `<!--` opens a
 * comment in the same way. U+2028 and U+2029 are valid in JSON but are line
 * terminators in JavaScript, which makes them a syntax error inside a string.
 */
function jsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}
