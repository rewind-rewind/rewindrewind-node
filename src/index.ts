/**
 * @rewindrewind/node — server-side SDK for Node and Bun.
 *
 * Zero runtime dependencies: built entirely on the global `fetch` and standard
 * `process` hooks. Capture calls never throw into your application code.
 *
 * @example
 * ```ts
 * import { init, captureException } from "@rewindrewind/node";
 *
 * init({ projectKey: process.env.REWINDREWIND_PROJECT_KEY!, environment: "production" });
 *
 * try {
 *   risky();
 * } catch (err) {
 *   await captureException(err);
 * }
 * ```
 */

import { parseStackTrace, type StackFrame } from "./stacktrace.js";
import { post, type TransportResult } from "./transport.js";

export { browserPreloadStub, browserSnippet } from "./browser.js";
export type { BrowserSnippetOptions } from "./browser.js";
export { parseStackTrace, isInApp } from "./stacktrace.js";
export type { StackFrame } from "./stacktrace.js";
export type { TransportResult } from "./transport.js";

const DEFAULT_ENDPOINT = "https://rewindrewind.com";
const DEFAULT_TIMEOUT_MS = 2000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_MS = 250;
const MAX_ENVIRONMENT_LENGTH = 64;

/**
 * Default denylist of object keys whose values are redacted before leaving the
 * process. Case-insensitive; matched against each key as a substring. Override
 * with {@link RewindConfig.sensitiveKeys}.
 */
const DEFAULT_SENSITIVE_KEYS =
  /password|passwd|secret|token|authorization|auth|api[-_]?key|access[-_]?key|client[-_]?secret|cookie|session|credential|card|cvv|ssn|private[-_]?key/i;

/** Replacement value substituted for any redacted field. */
const FILTERED = "[FILTERED]";

/**
 * Keys dropped wholesale while scrubbing — defense-in-depth so a malicious
 * `__proto__` / `constructor` / `prototype` key can't ride a captured payload
 * into the collector and pollute a prototype on the receiving end.
 */
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Cap on recursion depth so a self-referential structure can't blow the stack. */
const MAX_SCRUB_DEPTH = 12;

export type Platform = "node" | "bun" | "cloudflare" | "deno";

export interface RewindIdentity {
  id?: string;
  email?: string;
  [key: string]: unknown;
}

export interface RewindRequest {
  method?: string;
  url?: string;
  headers?: Record<string, string>;
  query_string?: string;
  data?: unknown;
  [key: string]: unknown;
}

export interface RewindConfig {
  /** Public project ingestion key (`rrpub_…`). Required. */
  projectKey: string;
  /** Deployment environment, e.g. "production". Required, non-empty, ≤64 chars. */
  environment: string;
  /** API origin. Defaults to `REWINDREWIND_ENDPOINT` env or https://rewindrewind.com. */
  endpoint?: string;
  /** Release identifier (version / git sha). */
  release?: string;
  agentId?: string;
  agentRunId?: string;
  /** Per-request timeout in ms, enforced via AbortController. Default 2000. */
  timeoutMs?: number;
  /**
   * Extra attempts after a timeout, network error, 429 or 5xx. Default 2. Each
   * capture carries an `event_id`, so a retry is never stored twice.
   */
  maxRetries?: number;
  /** First retry backoff in ms; doubles per attempt with jitter, capped at 2000. Default 250. */
  retryBaseMs?: number;
  /** Default identity attached to every exception. */
  identity?: RewindIdentity;
  /** Default tags merged into every exception. */
  tags?: Record<string, unknown>;
  /** Default extra context merged into every exception. */
  extra?: Record<string, unknown>;
  /** Log transport activity to console. Default false. */
  debug?: boolean;
  /**
   * Case-insensitive pattern matched against object keys in `tags`, `extra`,
   * `identity`, and event `properties`; matching values are redacted to
   * `"[FILTERED]"` before the payload leaves the process. Note: `identity.id` and
   * `identity.email` are never scrubbed. Defaults to a built-in denylist covering
   * passwords, tokens, secrets, cookies, credentials, card/SSN data, etc.
   */
  sensitiveKeys?: RegExp;
  /**
   * Behavior of the {@link RewindClient.install} `uncaughtException` handler.
   * When `true` (the default) the process crashes after the exception is
   * captured and flushed — preserving Node's default fail-fast semantics so a
   * corrupted process never silently lingers. Set `false` to capture and keep
   * running (use with care). Unaffects `unhandledRejection`, which is always
   * captured non-fatally.
   */
  exitOnUncaught?: boolean;
}

export interface CaptureExceptionOptions {
  /** Override the derived message. */
  message?: string;
  /** Stable grouping key; overrides the server's culprit-based grouping. */
  fingerprint?: string | string[];
  /** Severity. Defaults to "error". */
  level?: string;
  identity?: RewindIdentity;
  request?: RewindRequest;
  tags?: Record<string, unknown>;
  extra?: Record<string, unknown>;
}

/** Resolve the runtime platform once, at module load. */
export function detectPlatform(): Platform {
  const g = globalThis as {
    Bun?: unknown;
    Deno?: unknown;
    navigator?: { userAgent?: string };
    WebSocketPair?: unknown;
  };
  // Bun exposes a global `Bun` object and `process.versions.bun`.
  if (typeof g.Bun !== "undefined") return "bun";
  const versions = (globalThis as { process?: { versions?: Record<string, string> } })
    .process?.versions;
  if (versions && typeof versions.bun === "string") return "bun";
  // Cloudflare Workers (workerd) report a fixed navigator UA and expose the
  // Workers-only `WebSocketPair` global — checked before `node` because
  // `nodejs_compat` polyfills a partial `process`.
  if (g.navigator?.userAgent === "Cloudflare-Workers" || typeof g.WebSocketPair !== "undefined") {
    return "cloudflare";
  }
  // Deno exposes a global `Deno` namespace.
  if (typeof g.Deno !== "undefined") return "deno";
  return "node";
}

const PLATFORM: Platform = detectPlatform();

interface NormalizedError {
  type: string;
  value: string;
  message: string;
  stacktrace: StackFrame[];
}

/**
 * A configured RewindRewind client. Construct one per project key, or use the
 * module-level {@link init} / {@link captureException} convenience API.
 */
export class RewindClient {
  private readonly projectKey: string;
  private readonly endpoint: string;
  private readonly environment: string;
  private readonly release?: string;
  private readonly agentId?: string;
  private readonly agentRunId?: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseMs: number;
  private readonly defaultIdentity?: RewindIdentity;
  private readonly defaultTags?: Record<string, unknown>;
  private readonly defaultExtra?: Record<string, unknown>;
  private readonly debug: boolean;
  private readonly sensitiveKeys: RegExp;
  private readonly exitOnUncaught: boolean;
  /** When true (missing/invalid config) every capture is a safe no-op and the
   *  SDK never throws into the host. */
  private readonly disabled: boolean;

  /** In-flight requests, awaited by {@link flush}. */
  private pending = new Set<Promise<unknown>>();
  private uninstall?: () => void;

  constructor(config: RewindConfig) {
    // Never throw into the host application's startup. Missing or invalid config
    // (e.g. an unset env var in a preview build) DISABLES the SDK — every capture
    // becomes a safe no-op — instead of crashing the app. Matches the
    // Ruby/Python/Go SDKs, which no-op when unconfigured.
    const reasons: string[] = [];
    const projectKey = (config.projectKey ?? "").trim();
    if (!projectKey) reasons.push("`projectKey` is required");
    let environment = (config.environment ?? "").trim();
    if (!environment) reasons.push("`environment` is required and must be non-empty");
    if (environment.length > MAX_ENVIRONMENT_LENGTH) {
      environment = environment.slice(0, MAX_ENVIRONMENT_LENGTH);
    }

    this.projectKey = projectKey;
    const endpoint = (
      config.endpoint ??
      readEnv("REWINDREWIND_ENDPOINT") ??
      DEFAULT_ENDPOINT
    ).replace(/\/+$/, "");
    let validatedEndpoint = DEFAULT_ENDPOINT;
    try {
      validatedEndpoint = validateEndpoint(endpoint);
    } catch (err) {
      // A bad endpoint disables the SDK rather than crashing the host — and we
      // never fall back to sending the key somewhere unvalidated.
      reasons.push(errorMessage(err));
    }
    this.endpoint = validatedEndpoint;
    this.environment = environment;
    this.disabled = reasons.length > 0;
    if (this.disabled && typeof console !== "undefined") {
      console.warn(`[rewindrewind] disabled (captures are no-ops): ${reasons.join("; ")}`);
    }
    this.release = config.release ?? readEnv("REWINDREWIND_RELEASE");
    this.agentId = (config.agentId ?? readEnv("REWINDREWIND_AGENT_ID"))?.trim() || undefined;
    this.agentRunId = this.agentId
      ? (config.agentRunId ?? readEnv("REWINDREWIND_AGENT_RUN_ID"))?.trim() || undefined
      : undefined;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.retryBaseMs = config.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
    this.defaultIdentity = config.identity;
    this.defaultTags = config.tags;
    this.defaultExtra = config.extra;
    this.debug = config.debug ?? false;
    this.sensitiveKeys = config.sensitiveKeys ?? DEFAULT_SENSITIVE_KEYS;
    this.exitOnUncaught = config.exitOnUncaught ?? true;
  }

  /** The runtime platform reported in exception payloads ("node" | "bun"). */
  get platform(): Platform {
    return PLATFORM;
  }

  /**
   * Report an exception. Resolves with the transport result; never throws —
   * transport and serialization errors are caught and (when `debug`) logged.
   */
  captureException(
    error: unknown,
    options: CaptureExceptionOptions = {},
  ): Promise<TransportResult> {
    if (this.disabled) return Promise.resolve({ ok: false, status: 0, error: "disabled" });
    try {
      const normalized = normalizeError(error);
      const payload: Record<string, unknown> = {
        event_id: newEventId(),
        timestamp: Date.now(),
        environment: this.environment,
        release: this.release,
        agent_id: this.agentId,
        agent_run_id: this.agentRunId,
        platform: PLATFORM,
        level: options.level ?? "error",
        message: options.message ?? normalized.message,
        exception: {
          type: normalized.type,
          value: normalized.value,
          stacktrace: normalized.stacktrace,
        },
        fingerprint: normalizeFingerprint(options.fingerprint),
        request: options.request,
        identity: this.scrubIdentity(mergeIdentity(this.defaultIdentity, options.identity)),
        tags: this.scrub(mergeRecords(this.defaultTags, options.tags)) as
          | Record<string, unknown>
          | undefined,
        extra: this.scrub(mergeRecords(this.defaultExtra, options.extra)) as
          | Record<string, unknown>
          | undefined,
      };
      return this.send("/v1/exceptions", prune(payload));
    } catch (err) {
      return this.swallow(err);
    }
  }

  /**
   * Report a product/analytics event. `type` is required.
   */
  /** Link an existing CRM lead. Pass identityId on later per-request captures. */
  identify(input: { email: string; identityId: string; orgId?: string }): Promise<TransportResult> {
    if (this.disabled) return Promise.resolve({ ok: false, status: 0, error: "disabled" });
    return this.send("/v1/identify", input);
  }

  captureEvent(
    type: string,
    properties: Record<string, unknown> = {},
    options: {
      identityId?: string;
      anonymousId?: string;
      source?: string;
    } = {},
  ): Promise<TransportResult> {
    if (this.disabled) return Promise.resolve({ ok: false, status: 0, error: "disabled" });
    try {
      const payload: Record<string, unknown> = {
        event_id: newEventId(),
        type,
        environment: this.environment,
        release: this.release,
        agent_id: this.agentId,
        agent_run_id: this.agentRunId,
        identity_id: options.identityId ?? this.defaultIdentity?.id,
        anonymous_id: options.anonymousId,
        source: options.source ?? PLATFORM,
        properties: this.scrub(properties) as Record<string, unknown>,
      };
      return this.send("/v1/events", prune(payload));
    } catch (err) {
      return this.swallow(err);
    }
  }

  /**
   * Install global handlers for `uncaughtException` and `unhandledRejection`.
   *
   * `unhandledRejection` is captured non-fatally — the process continues.
   *
   * `uncaughtException` is captured and then, by default, the process is
   * **crashed** (flush → `process.exit(1)`): an uncaught exception leaves the
   * process in an undefined state, and silently swallowing it keeps a corrupted
   * process alive. To opt into capture-and-continue, construct the client with
   * `{ exitOnUncaught: false }` (use with care).
   *
   * Returns this client for chaining. Idempotent: a second call is a no-op
   * until {@link close}.
   */
  install(): this {
    if (this.uninstall) return this;
    const proc = (globalThis as { process?: NodeProcess }).process;
    if (!proc || typeof proc.on !== "function") {
      this.log("install: no `process` available; skipping global handlers");
      return this;
    }

    const onUncaught = (err: unknown): void => {
      const captured = this.captureException(err, {
        extra: { handler: "uncaughtException" },
      });
      if (!this.exitOnUncaught) {
        void captured;
        return;
      }
      // Preserve Node's default fail-fast behavior: flush the report, then
      // exit non-zero so a corrupted process never silently lingers.
      void captured
        .then(() => this.flush())
        .catch(() => {})
        .finally(() => {
          proc.exit?.(1);
        });
    };
    const onRejection = (reason: unknown): void => {
      void this.captureException(reason, { extra: { handler: "unhandledRejection" } });
    };

    proc.on("uncaughtException", onUncaught);
    proc.on("unhandledRejection", onRejection);

    this.uninstall = () => {
      proc.off?.("uncaughtException", onUncaught);
      proc.off?.("unhandledRejection", onRejection);
    };
    return this;
  }

  /** Remove any global handlers registered by {@link install}. */
  close(): void {
    this.uninstall?.();
    this.uninstall = undefined;
  }

  /** Await all in-flight captures. Resolves once the queue drains. */
  async flush(): Promise<void> {
    await Promise.allSettled([...this.pending]);
  }

  /**
   * Recursively redact sensitive values from an arbitrary structure before it
   * goes into a payload. Any object key matching {@link sensitiveKeys} has its
   * value replaced with `"[FILTERED]"`; nested objects and arrays are walked.
   * Prototype-pollution vectors (`__proto__`/`constructor`/`prototype`) are
   * dropped entirely. Returns `undefined` unchanged.
   */
  private scrub(value: unknown, depth = 0): unknown {
    if (value === null || typeof value !== "object") return value;
    if (depth >= MAX_SCRUB_DEPTH) return value;

    if (Array.isArray(value)) {
      return value.map((item) => this.scrub(item, depth + 1));
    }

    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      if (this.sensitiveKeys.test(key)) {
        out[key] = FILTERED;
      } else {
        out[key] = this.scrub(val, depth + 1);
      }
    }
    return out;
  }

  /**
   * Scrub an identity object like {@link scrub}, but always preserve `id` and
   * `email` — these are the identity fields the dashboard needs and are never
   * treated as secrets.
   */
  private scrubIdentity(identity: RewindIdentity | undefined): RewindIdentity | undefined {
    if (!identity) return undefined;
    const scrubbed = this.scrub(identity) as Record<string, unknown>;
    if (identity.id !== undefined) scrubbed.id = identity.id;
    if (identity.email !== undefined) scrubbed.email = identity.email;
    return scrubbed as RewindIdentity;
  }

  private send(path: string, body: unknown): Promise<TransportResult> {
    const promise = post(path, body, {
      endpoint: this.endpoint,
      apiKey: this.projectKey,
      timeoutMs: this.timeoutMs,
      maxRetries: this.maxRetries,
      retryBaseMs: this.retryBaseMs,
      debug: this.debug,
    });
    this.pending.add(promise);
    void promise.finally(() => this.pending.delete(promise));
    return promise;
  }

  private swallow(err: unknown): Promise<TransportResult> {
    this.log("capture failed before send", err);
    return Promise.resolve({ ok: false, status: 0, error: errorMessage(err) });
  }

  private log(...args: unknown[]): void {
    if (this.debug && typeof console !== "undefined") {
      console.debug("[rewindrewind]", ...args);
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Module-level convenience API                                               */
/* -------------------------------------------------------------------------- */

let defaultClient: RewindClient | undefined;

/**
 * Initialize the default client used by the module-level
 * {@link captureException} / {@link captureEvent} / {@link flush} helpers.
 */
export function init(config: RewindConfig): RewindClient {
  defaultClient = new RewindClient(config);
  return defaultClient;
}

/** The default client created by {@link init}, if any. */
export function getClient(): RewindClient | undefined {
  return defaultClient;
}

const NOT_INITIALIZED: TransportResult = { ok: false, status: 0, error: "not_initialized" };

/** Warn once (not throw) when the module API is used before init(); a missing
 *  init must never crash the host — it just means nothing is captured. */
function warnNotInitialized(method: string): void {
  if (typeof console !== "undefined") {
    console.warn(`[rewindrewind] ${method}() called before init(); ignored`);
  }
}

export function captureException(
  error: unknown,
  options?: CaptureExceptionOptions,
): Promise<TransportResult> {
  if (!defaultClient) {
    warnNotInitialized("captureException");
    return Promise.resolve(NOT_INITIALIZED);
  }
  return defaultClient.captureException(error, options);
}

export function identify(input: { email: string; identityId: string; orgId?: string }): Promise<TransportResult> {
  if (!defaultClient) return Promise.resolve(NOT_INITIALIZED);
  return defaultClient.identify(input);
}

export function captureEvent(
  type: string,
  properties?: Record<string, unknown>,
  options?: { identityId?: string; anonymousId?: string; source?: string },
): Promise<TransportResult> {
  if (!defaultClient) {
    warnNotInitialized("captureEvent");
    return Promise.resolve(NOT_INITIALIZED);
  }
  return defaultClient.captureEvent(type, properties, options);
}

export function flush(): Promise<void> {
  if (!defaultClient) {
    warnNotInitialized("flush");
    return Promise.resolve();
  }
  return defaultClient.flush();
}

/* -------------------------------------------------------------------------- */
/* Internals                                                                  */
/* -------------------------------------------------------------------------- */

interface NodeProcess {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  exit?(code?: number): never;
}

/**
 * Validate the configured ingest endpoint. Requires a well-formed absolute URL
 * over `https:`; plain `http:` is permitted only for loopback hosts
 * (localhost / 127.0.0.1 / ::1) so the Bearer project key is never transmitted
 * in cleartext to an arbitrary host. Throws in the constructor otherwise.
 */
function validateEndpoint(endpoint: string): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error(
      `RewindRewind: \`endpoint\` must be an absolute URL (got ${JSON.stringify(endpoint)})`,
    );
  }

  if (url.protocol === "https:") return endpoint;

  if (url.protocol === "http:") {
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (host === "localhost" || host === "127.0.0.1" || host === "::1") {
      return endpoint;
    }
    throw new Error(
      "RewindRewind: `endpoint` must use https: — http: is allowed only for " +
        "localhost/127.0.0.1/::1 (refusing to send the project key in cleartext)",
    );
  }

  throw new Error(
    `RewindRewind: \`endpoint\` must use the https: scheme (got ${JSON.stringify(url.protocol)})`,
  );
}

/** Convert any thrown value into structured exception fields. */
function normalizeError(error: unknown): NormalizedError {
  if (error instanceof Error) {
    return {
      type: error.name || "Error",
      value: error.message,
      message: error.message || error.name || "Error",
      stacktrace: parseStackTrace(error.stack),
    };
  }

  if (error && typeof error === "object") {
    const obj = error as Record<string, unknown>;
    const value =
      typeof obj.message === "string" ? obj.message : safeStringify(error);
    const type = typeof obj.name === "string" ? obj.name : "Error";
    const stack = typeof obj.stack === "string" ? obj.stack : undefined;
    return { type, value, message: value, stacktrace: parseStackTrace(stack) };
  }

  const value = String(error);
  return { type: "Error", value, message: value, stacktrace: [] };
}

function normalizeFingerprint(
  fingerprint: string | string[] | undefined,
): string | undefined {
  if (fingerprint === undefined) return undefined;
  return Array.isArray(fingerprint) ? fingerprint.join(":") : fingerprint;
}

function mergeIdentity(
  base: RewindIdentity | undefined,
  override: RewindIdentity | undefined,
): RewindIdentity | undefined {
  if (!base && !override) return undefined;
  return { ...base, ...override };
}

function mergeRecords(
  base: Record<string, unknown> | undefined,
  override: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!base && !override) return undefined;
  return { ...base, ...override };
}

/** Drop `undefined` top-level fields so we send a clean payload. */
function prune(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function readEnv(name: string): string | undefined {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } })
    .process?.env;
  const value = env?.[name];
  return value && value.length > 0 ? value : undefined;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Node 18 exposes Web Crypto as a global only behind a flag. */
function newEventId(): string {
  const webCrypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof webCrypto?.randomUUID === "function") return webCrypto.randomUUID();
  const nibbles = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16));
  nibbles[12] = 4;
  nibbles[16] = ((nibbles[16] ?? 0) & 3) | 8;
  const hex = nibbles.map((nibble) => nibble.toString(16)).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
export * from "./feedback.js";
