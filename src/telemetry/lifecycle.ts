import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { isResourceErrorCode } from "../utils/resource-errors.js";
import {
  beginRequestTrace,
  type RequestTraceHandle,
  type RequestTraceSpanName,
} from "./request-trace.js";

export type LifecycleOutcome = "ok" | "error" | "timeout";

export interface LifecycleEvent {
  event: "request_finished";
  timestamp: string;
  request_id: string;
  repo_key: string;
  operation: string;
  phase: string;
  deadline_ms: number | null;
  duration_ms: number;
  heap_used_bytes: number;
  rss_bytes: number;
  resident_indexers: number;
  lease_count: number;
  queue_items: number;
  queue_bytes: number;
  db_cache_mb: number;
  candidates_seen: number;
  candidates_retained: number;
  outcome: LifecycleOutcome;
  error_code: string | null;
}

export interface LifecycleContext {
  requestId: string;
  repoKey: string;
  operation: string;
  startedAt: number;
  deadlineMs: number | null;
  /** Bounded correlated span (no-op when tracing disabled). */
  span: RequestTraceHandle["span"];
  finish(fields?: Partial<Omit<LifecycleEvent, "event" | "timestamp" | "request_id" | "repo_key" | "operation" | "duration_ms">>): LifecycleEvent;
}

/** Request-scoped lifecycle for correlating pool/queue spans. */
export const lifecycleStorage = new AsyncLocalStorage<LifecycleContext>();

/** Active request lifecycle, if any (used by pool/queue instrumentation). */
export function currentLifecycle(): LifecycleContext | undefined {
  return lifecycleStorage.getStore();
}

type CounterName =
  | "requests"
  | "errors"
  | "timeouts"
  | "queue_rejections"
  | "resource_failures"
  | "evictions"
  | "legacy_mode_starts"
  | "observe_mode_starts";

interface Histogram {
  count: number;
  sum: number;
  max: number;
}

export interface LifecycleMetricsSnapshot {
  counters: Record<CounterName, number>;
  histograms: Record<string, Histogram>;
  active_requests: number;
}

const counters: Record<CounterName, number> = {
  requests: 0,
  errors: 0,
  timeouts: 0,
  queue_rejections: 0,
  resource_failures: 0,
  evictions: 0,
  legacy_mode_starts: 0,
  observe_mode_starts: 0,
};
const histograms = new Map<string, Histogram>();
let activeRequests = 0;

function repoKey(rootPath: string | undefined): string {
  if (!rootPath) return "unknown";
  return createHash("sha256").update(rootPath).digest("hex").slice(0, 16);
}

function metric(name: string, value: number): void {
  const current = histograms.get(name) ?? { count: 0, sum: 0, max: 0 };
  current.count += 1;
  current.sum += Math.max(0, value);
  current.max = Math.max(current.max, value);
  histograms.set(name, current);
}

/** Record a bounded operational counter without exposing a dynamic label. */
export function incrementLifecycleCounter(name: CounterName, amount = 1): void {
  if (!Number.isFinite(amount)) return;
  counters[name] = Math.max(0, counters[name] + Math.max(0, amount));
}

/** Record a numeric sample for dashboards (queue, retrieval, index phases). */
export function observeLifecycleMetric(name: string, value: number): void {
  if (!Number.isFinite(value)) return;
  metric(name, value);
}

function write(event: LifecycleEvent): void {
  // stderr is intentionally used: MCP stdio stdout must remain protocol-only.
  try {
    process.stderr.write(`${JSON.stringify(event)}\n`);
  } catch {
    // Observability must never break a tool response.
  }
}

export function beginLifecycle(
  operation: string,
  rootPath?: string,
  deadlineMs: number | null = null,
): LifecycleContext {
  const requestId = randomUUID();
  const startedAt = Date.now();
  const repo = repoKey(rootPath);
  activeRequests += 1;
  counters.requests += 1;

  const trace = beginRequestTrace(requestId, operation, repo, startedAt);

  let finished = false;
  return {
    requestId,
    repoKey: repo,
    operation,
    startedAt,
    deadlineMs,
    span: (name: RequestTraceSpanName, options) => trace.span(name, options),
    finish(fields = {}) {
      if (finished) {
        return {
          event: "request_finished",
          timestamp: new Date(startedAt).toISOString(),
          request_id: requestId,
          repo_key: repo,
          operation,
          phase: "complete",
          deadline_ms: deadlineMs,
          duration_ms: 0,
          heap_used_bytes: 0,
          rss_bytes: 0,
          resident_indexers: 0,
          lease_count: 0,
          queue_items: 0,
          queue_bytes: 0,
          db_cache_mb: 0,
          candidates_seen: 0,
          candidates_retained: 0,
          outcome: "ok",
          error_code: null,
        };
      }
      finished = true;
      activeRequests = Math.max(0, activeRequests - 1);
      const outcome = fields.outcome ?? "ok";
      if (outcome === "error") counters.errors += 1;
      if (outcome === "timeout") counters.timeouts += 1;
      if (typeof fields.error_code === "string" && isResourceErrorCode(fields.error_code)) {
        counters.resource_failures += 1;
      }
      const duration = Math.max(0, Date.now() - startedAt);
      metric("request_duration_ms", duration);
      const memory = process.memoryUsage();
      metric("resident_indexers", fields.resident_indexers ?? 0);
      metric("lease_count", fields.lease_count ?? 0);
      metric("queue_items", fields.queue_items ?? 0);
      metric("queue_bytes", fields.queue_bytes ?? 0);
      metric("candidates_seen", fields.candidates_seen ?? 0);
      metric("candidates_retained", fields.candidates_retained ?? 0);
      const event: LifecycleEvent = {
        event: "request_finished",
        timestamp: new Date().toISOString(),
        request_id: requestId,
        repo_key: repo,
        operation,
        phase: fields.phase ?? "complete",
        deadline_ms: deadlineMs,
        duration_ms: duration,
        heap_used_bytes: memory.heapUsed,
        rss_bytes: memory.rss,
        resident_indexers: fields.resident_indexers ?? 0,
        lease_count: fields.lease_count ?? 0,
        queue_items: fields.queue_items ?? 0,
        queue_bytes: fields.queue_bytes ?? 0,
        db_cache_mb: fields.db_cache_mb ?? 0,
        candidates_seen: fields.candidates_seen ?? 0,
        candidates_retained: fields.candidates_retained ?? 0,
        outcome,
        error_code: fields.error_code ?? null,
      };
      trace.span("terminal", {
        durationMs: duration,
        errorCode: event.error_code,
        attrs: {
          outcome,
          phase: event.phase,
          candidates_seen: event.candidates_seen,
          candidates_retained: event.candidates_retained,
        },
      });
      write(event);
      return event;
    },
  };
}

export function lifecycleMetrics(): LifecycleMetricsSnapshot {
  return {
    counters: { ...counters },
    histograms: Object.fromEntries(
      [...histograms.entries()].map(([name, value]) => [name, { ...value }]),
    ),
    active_requests: activeRequests,
  };
}

export function resetLifecycleMetricsForTest(): void {
  for (const key of Object.keys(counters) as CounterName[]) counters[key] = 0;
  histograms.clear();
  activeRequests = 0;
}
