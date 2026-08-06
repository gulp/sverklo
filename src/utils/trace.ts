import { appendFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { createHash, randomBytes } from "node:crypto";

const TRACE_ENABLED =
  process.env.SVERKLO_DEBUG === "1" || process.env.SVERKLO_TRACE === "1";

const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

const TRACE_DIR = join(homedir(), ".sverklo");
const TRACE_PATH = join(TRACE_DIR, "trace.log");

export { TRACE_PATH };

function generateTraceId(): string {
  // 128 bits keeps collision probability negligible across concurrent owners.
  return "t-" + randomBytes(16).toString("hex");
}

/** Low-risk scalar metadata we include from tool args. Everything else is omitted. */
const SAFE_ARG_KEYS = new Set(["language", "type", "token_budget", "category", "max_files"]);

/** User-controlled values are represented only by bounded metadata, never content. */
const REDACTED_ARG_KEYS = new Set(["query", "symbol", "name", "scope", "ref", "repo", "path", "pattern"]);

function sanitizeArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(args)) {
    if (SAFE_ARG_KEYS.has(key)) {
      const val = args[key];
      if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") out[key] = val;
    } else if (REDACTED_ARG_KEYS.has(key)) {
      const val = args[key];
      if (typeof val === "string") out[`${key}_chars`] = Math.min(val.length, 10_000);
    }
  }
  return out;
}

function sanitizeErrorMessage(message: string): string {
  let out = message
    .replace(/(bearer\s+)[^\s]+/gi, "$1[redacted]")
    .replace(/\b(password|token|secret|api[_-]?key|authorization)=([^\s,;]+)/gi, "$1=[redacted]")
    .replace(
      /\/(?:home|Users|tmp|var|private)\/[^\s,"')\]]+/g,
      (path) => `path:${createHash("sha256").update(path).digest("hex").slice(0, 12)}`,
    )
    .replace(
      /[A-Za-z]:\\[^\s,"')\]]+/g,
      (path) => `path:${createHash("sha256").update(path).digest("hex").slice(0, 12)}`,
    );
  return out.slice(0, 500);
}

function writeLine(line: string): void {
  try {
    mkdirSync(TRACE_DIR, { recursive: true });

    // Rotate: truncate if over 10MB
    try {
      const stat = statSync(TRACE_PATH);
      if (stat.size > MAX_FILE_SIZE) {
        writeFileSync(TRACE_PATH, "");
      }
    } catch {
      // File doesn't exist yet, that's fine
    }

    appendFileSync(TRACE_PATH, line + "\n");
  } catch {
    // Tracing is best-effort, never throw
  }
}

export interface TraceHandle {
  traceId: string;
  end(resultChars: number): void;
  error(err: unknown): void;
}

/**
 * Start a trace for a tool call. Returns a handle to finalize it.
 * No-ops when tracing is disabled.
 */
export function traceStart(
  tool: string,
  args: Record<string, unknown>
): TraceHandle {
  const traceId = generateTraceId();
  const startMs = Date.now();

  if (TRACE_ENABLED) {
    writeLine(
      JSON.stringify({
        trace: traceId,
        tool,
        phase: "request",
        args: sanitizeArgs(args),
        ts: startMs,
      })
    );
  }

  return {
    traceId,
    end(resultChars: number) {
      if (!TRACE_ENABLED) return;
      writeLine(
        JSON.stringify({
          trace: traceId,
          tool,
          phase: "response",
          duration_ms: Date.now() - startMs,
          result_chars: resultChars,
          ts: Date.now(),
        })
      );
    },
    error(err: unknown) {
      if (!TRACE_ENABLED) return;
      const message = sanitizeErrorMessage(err instanceof Error ? err.message : String(err));
      writeLine(
        JSON.stringify({
          trace: traceId,
          tool,
          phase: "error",
          duration_ms: Date.now() - startMs,
          error: message,
          ts: Date.now(),
        })
      );
    },
  };
}
