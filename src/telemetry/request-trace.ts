/**
 * Bounded request correlation / span buffer (sverklo-1ht.2.4).
 *
 * Correlates admission → pool acquire/release → eviction → index phases →
 * embed batches → retrieval scans → retries → terminal outcomes under one
 * request_id. Never records source contents, vectors, credentials, or
 * unrestricted absolute paths. Disable with SVERKLO_REQUEST_TRACE=0.
 */

import { createHash } from "node:crypto";

export const REQUEST_TRACE_SPAN_NAMES = [
  "admission",
  "indexer_acquire",
  "indexer_release",
  "eviction",
  "index_phase",
  "embed_batch",
  "retrieval_scan",
  "retry",
  "terminal",
] as const;

export type RequestTraceSpanName = (typeof REQUEST_TRACE_SPAN_NAMES)[number];

export interface RequestTraceSpan {
  name: RequestTraceSpanName;
  /** Milliseconds since request start. */
  t_ms: number;
  duration_ms?: number;
  attrs?: Record<string, string | number | boolean | null>;
  error_code?: string | null;
}

export interface RequestTraceSnapshot {
  request_id: string;
  operation: string;
  repo_key: string;
  started_at_ms: number;
  spans: RequestTraceSpan[];
  terminal: boolean;
}

export interface RequestTraceHandle {
  requestId: string;
  span(
    name: RequestTraceSpanName,
    options?: {
      durationMs?: number;
      attrs?: Record<string, unknown>;
      errorCode?: string | null;
    },
  ): void;
  snapshot(): RequestTraceSnapshot;
}

/** Max spans retained per request (oldest non-terminal dropped first). */
export const MAX_SPANS_PER_REQUEST = 64;
/** Max finished/active traces retained in the process ring buffer. */
export const MAX_RETAINED_TRACES = 128;

const SENSITIVE_ATTR_KEYS = new Set([
  "content",
  "text",
  "body",
  "source",
  "vector",
  "embedding",
  "password",
  "token",
  "secret",
  "authorization",
  "credential",
  "credentials",
  "api_key",
  "apikey",
  "absolute_path",
  "abspath",
  "home",
  // Selectors can contain source snippets, credentials, or private names.
  "query",
  "symbol",
  "scope",
  "repo",
  "pattern",
]);

let tracingEnabled = resolveEnabled(process.env.SVERKLO_REQUEST_TRACE);
const traces = new Map<string, MutableTrace>();
const retentionOrder: string[] = [];

interface MutableTrace {
  requestId: string;
  operation: string;
  repoKey: string;
  startedAt: number;
  spans: RequestTraceSpan[];
  terminal: boolean;
}

function resolveEnabled(raw: string | undefined): boolean {
  if (raw === undefined || raw === "") return true;
  const v = raw.trim().toLowerCase();
  if (v === "0" || v === "false" || v === "off" || v === "no") return false;
  return true;
}

/** Test / ops: force enable/disable without changing tool behavior. */
export function setRequestTracingEnabled(enabled: boolean): void {
  tracingEnabled = enabled;
}

export function isRequestTracingEnabled(): boolean {
  return tracingEnabled;
}

export function resetRequestTracesForTest(): void {
  traces.clear();
  retentionOrder.length = 0;
  tracingEnabled = resolveEnabled(process.env.SVERKLO_REQUEST_TRACE);
}

/**
 * Redact attribute bags: drop sensitive keys, hash absolute-looking paths,
 * truncate long strings. Never pass through vectors or source bodies.
 */
export function redactTraceAttrs(
  attrs: Record<string, unknown> | undefined,
): Record<string, string | number | boolean | null> | undefined {
  if (!attrs) return undefined;
  const out: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(attrs)) {
    const lower = key.toLowerCase();
    if (lower === "path" && typeof value === "string") {
      out[key] = `path:${createHash("sha256").update(value).digest("hex").slice(0, 12)}`;
      continue;
    }
    if (SENSITIVE_ATTR_KEYS.has(lower) || lower.includes("vector") || lower.includes("embedding")) {
      out[key] = "[redacted]";
      continue;
    }
    if (value === null) {
      out[key] = null;
      continue;
    }
    if (typeof value === "boolean" || typeof value === "number") {
      if (typeof value === "number" && !Number.isFinite(value)) continue;
      out[key] = value;
      continue;
    }
    if (typeof value === "string") {
      out[key] = redactString(value);
      continue;
    }
    if (ArrayBuffer.isView(value) || Array.isArray(value)) {
      out[key] = "[redacted]";
      continue;
    }
    // Objects / unknown → type tag only
    out[key] = `[${typeof value}]`;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function redactString(value: string): string {
  if (value.length === 0) return value;
  // Absolute paths (POSIX / Windows drive)
  if (
    value.startsWith("/") ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    value.includes("/home/") ||
    value.includes("\\Users\\")
  ) {
    return `path:${createHash("sha256").update(value).digest("hex").slice(0, 12)}`;
  }
  if (value.length > 120) return `${value.slice(0, 120)}...`;
  return value;
}

function touchRetention(requestId: string): void {
  const idx = retentionOrder.indexOf(requestId);
  if (idx >= 0) retentionOrder.splice(idx, 1);
  retentionOrder.push(requestId);
  while (retentionOrder.length > MAX_RETAINED_TRACES) {
    const evict = retentionOrder.shift();
    if (evict) traces.delete(evict);
  }
}

export function beginRequestTrace(
  requestId: string,
  operation: string,
  repoKey: string,
  startedAt: number = Date.now(),
): RequestTraceHandle {
  const mutable: MutableTrace = {
    requestId,
    operation,
    repoKey,
    startedAt,
    spans: [],
    terminal: false,
  };

  if (tracingEnabled) {
    traces.set(requestId, mutable);
    touchRetention(requestId);
    pushSpan(mutable, {
      name: "admission",
      t_ms: 0,
      attrs: { operation },
    });
  }

  return {
    requestId,
    span(name, options = {}) {
      if (!tracingEnabled) return;
      const current = traces.get(requestId) ?? mutable;
      if (current.terminal && name !== "terminal") return;
      pushSpan(current, {
        name,
        t_ms: Math.max(0, Date.now() - current.startedAt),
        duration_ms: options.durationMs,
        attrs: redactTraceAttrs(options.attrs),
        error_code: options.errorCode ?? null,
      });
      if (name === "terminal") current.terminal = true;
      traces.set(requestId, current);
      touchRetention(requestId);
    },
    snapshot() {
      const current = traces.get(requestId) ?? mutable;
      return freeze(current);
    },
  };
}

function pushSpan(trace: MutableTrace, span: RequestTraceSpan): void {
  trace.spans.push(span);
  while (trace.spans.length > MAX_SPANS_PER_REQUEST) {
    // Prefer dropping the oldest non-terminal span; keep admission + terminal.
    const dropAt = trace.spans.findIndex(
      (s, i) => i > 0 && s.name !== "terminal" && s.name !== "admission",
    );
    if (dropAt >= 0) {
      trace.spans.splice(dropAt, 1);
    } else {
      trace.spans.shift();
    }
  }
}

function freeze(trace: MutableTrace): RequestTraceSnapshot {
  return {
    request_id: trace.requestId,
    operation: trace.operation,
    repo_key: trace.repoKey,
    started_at_ms: trace.startedAt,
    spans: trace.spans.map((s) => ({ ...s, attrs: s.attrs ? { ...s.attrs } : undefined })),
    terminal: trace.terminal,
  };
}

export function getRequestTrace(requestId: string): RequestTraceSnapshot | undefined {
  const t = traces.get(requestId);
  return t ? freeze(t) : undefined;
}

export function listRequestTraceIds(): string[] {
  return [...retentionOrder];
}

/**
 * Reconstruct span names for a request (for failure diagnosis).
 * Returns [] when tracing disabled or unknown id — never invents spans.
 */
export function correlateRequestSpans(requestId: string): RequestTraceSpanName[] {
  const snap = getRequestTrace(requestId);
  if (!snap) return [];
  return snap.spans.map((s) => s.name);
}
