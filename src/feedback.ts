export interface FeedbackOptions {
  adminKey: string;
  projectId: string;
  endpoint?: string;
  environment?: string;
  release?: string;
  timeoutMs?: number;
}

export interface FeedbackIdentity {
  output_kind: string;
  output_id: string;
  identity_id: string;
  target_key?: string;
}

export interface FeedbackAnswer extends FeedbackIdentity {
  rating: "positive" | "negative";
  provenance: {
    output_produced_at: string | number;
    environment?: string;
    release?: string;
    pipeline_key?: string;
    pipeline_version?: string;
    source_commit?: string;
    versions?: Record<string, string>;
  };
  explanation?: string;
  explanation_required?: boolean;
  tags?: string[];
  correction?: Record<string, unknown>;
  context?: Record<string, unknown>;
  links?: Array<{label: string; url: string}>;
  idempotency_key?: string;
  expected_revision?: number;
  submitted_at?: string | number;
}

export interface RespondentFeedback extends Omit<FeedbackIdentity, "target_key"> {
  id: string;
  target_key: string | null;
  rating: "positive" | "negative";
  revision: number;
  explanation: string | null;
  tags: string[];
  correction: Record<string, unknown> | null;
  submitted_at: string;
  updated_at: string;
  review: { state: "received" | "acknowledged"; acknowledged_at: string | null };
}

export interface CurrentFeedback {
  feedback: RespondentFeedback | null;
}

export interface FeedbackReceipt {
  feedback: RespondentFeedback;
  created: boolean;
  revision: number;
  replayed: boolean;
  replayed_revision?: number;
  redacted_keys?: string[];
}

export class FeedbackError extends Error {
  constructor(message: string, readonly code: string, readonly status?: number, readonly currentRevision?: number) {
    super(message);
    this.name = "FeedbackError";
  }
}

export class FeedbackClient {
  private readonly base: URL;

  constructor(private readonly options: FeedbackOptions) {
    if (!options.adminKey?.startsWith("rr_") || !options.projectId?.trim()) {
      throw new FeedbackError("Feedback requires an account admin key and project ID.", "configuration_error");
    }
    this.base = new URL(`/api/projects/${encodeURIComponent(options.projectId)}/feedback`, options.endpoint ?? "https://rewindrewind.com");
  }

  submitFeedback(answer: FeedbackAnswer): Promise<FeedbackReceipt> {
    const provenance = { environment: this.options.environment, release: this.options.release, ...answer.provenance };
    return this.request(this.base, JSON.stringify({ ...answer, provenance }));
  }

  currentFeedback(identity: FeedbackIdentity): Promise<CurrentFeedback> {
    const url = new URL(this.base.href + "/current");
    for (const [key, value] of Object.entries(identity)) {
      if (value !== undefined) url.searchParams.set(key, value);
    }
    return this.request(url);
  }

  private async request<T>(url: URL, body?: string): Promise<T> {
    try {
      const response = await fetch(url, {
        method: body === undefined ? "GET" : "POST",
        headers: { Authorization: `Bearer ${this.options.adminKey}`, "Content-Type": "application/json" },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 5000),
      });
      if (response.status >= 300 && response.status < 400) {
        throw new FeedbackError("Feedback endpoint returned a redirect.", "http_error", response.status);
      }
      const data = await response.json() as T & { error?: { message?: string; code?: string }; current_revision?: number };
      if (!response.ok) {
        throw new FeedbackError(data?.error?.message ?? `HTTP ${response.status}`, data?.error?.code ?? "http_error", response.status, data?.current_revision);
      }
      return data;
    } catch (error) {
      if (error instanceof FeedbackError) throw error;
      throw new FeedbackError("Feedback request failed before a valid response arrived.", "transport_error");
    }
  }
}
