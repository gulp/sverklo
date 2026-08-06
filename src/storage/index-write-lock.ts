/**
 * Exclusive per-index write lock for project `index.db` files.
 *
 * Cross-process serialization for offline CLI writers vs the long-lived
 * MCP/HTTP owner. Defence-in-depth against SQLITE_BUSY lives in
 * `createDatabase` (`PRAGMA busy_timeout`); this lock is the primary gate.
 *
 * Lock path: `<dirname(dbPath)>/index.lock` (same directory as index.db).
 * In-memory databases skip locking.
 */

import {
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export type IndexLockMode = "owner" | "offline";

export interface IndexLockPayload {
  pid: number;
  mode: IndexLockMode;
  holderLabel: string;
  acquiredAt: string;
}

export interface AcquireIndexWriteLockOptions {
  mode?: IndexLockMode;
  /** Wall-clock wait before failing. Owner defaults to 0; offline to 10s. */
  timeoutMs?: number;
  /** Poll interval while waiting for a live holder. */
  pollMs?: number;
  /** Label written into the lock and surfaced in errors. */
  holderLabel?: string;
}

export interface IndexWriteLockHandle {
  lockPath: string;
  pid: number;
  mode: IndexLockMode;
  holderLabel: string;
  release(): void;
}

export class IndexWriteLockError extends Error {
  readonly code = "ERR_INDEX_WRITE_LOCK";
  readonly lockPath: string;
  readonly holderPid: number | null;
  readonly holderLabel: string | null;

  constructor(
    message: string,
    opts: {
      lockPath: string;
      holderPid?: number | null;
      holderLabel?: string | null;
    },
  ) {
    super(message);
    this.name = "IndexWriteLockError";
    this.lockPath = opts.lockPath;
    this.holderPid = opts.holderPid ?? null;
    this.holderLabel = opts.holderLabel ?? null;
  }
}

const DEFAULT_OFFLINE_TIMEOUT_MS = 10_000;
const DEFAULT_OWNER_TIMEOUT_MS = 0;
const DEFAULT_POLL_MS = 50;

const OWNER_HOLDER_LABEL = "sverklo-owner.service";
const OFFLINE_HOLDER_LABEL = "sverklo-offline";

/** Sidecar lock next to `index.db`. Empty string means locking is skipped. */
export function lockPathForDb(dbPath: string): string {
  if (!dbPath || dbPath === ":memory:" || dbPath.startsWith("file:")) {
    return "";
  }
  return join(dirname(dbPath), "index.lock");
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM: process exists but we cannot signal it — treat as alive.
    return code === "EPERM";
  }
}

function readPayload(lockPath: string): IndexLockPayload | null {
  try {
    const raw = readFileSync(lockPath, "utf-8");
    const parsed = JSON.parse(raw) as Partial<IndexLockPayload>;
    if (typeof parsed.pid !== "number") return null;
    return {
      pid: parsed.pid,
      mode: parsed.mode === "owner" ? "owner" : "offline",
      holderLabel:
        typeof parsed.holderLabel === "string" && parsed.holderLabel.length > 0
          ? parsed.holderLabel
          : OFFLINE_HOLDER_LABEL,
      acquiredAt:
        typeof parsed.acquiredAt === "string"
          ? parsed.acquiredAt
          : new Date(0).toISOString(),
    };
  } catch {
    return null;
  }
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, ms);
}

function formatLockError(
  lockPath: string,
  holder: IndexLockPayload | null,
): IndexWriteLockError {
  const holderPid = holder?.pid ?? null;
  const holderLabel = holder?.holderLabel ?? "unknown";
  const pidPart = holderPid != null ? `pid ${holderPid}` : "unknown pid";
  const message =
    `Index is locked by another sverklo process (${pidPart}, holder: ${holderLabel}) ` +
    `at ${lockPath}. Stop the holder or wait for it to release the lock. ` +
    `Long-lived MCP/HTTP owners typically identify as ${OWNER_HOLDER_LABEL}.`;
  return new IndexWriteLockError(message, { lockPath, holderPid, holderLabel });
}

function tryReclaimStale(lockPath: string): boolean {
  const holder = readPayload(lockPath);
  if (!holder) {
    // An empty/partial record may be an active writer between exclusive file
    // creation and payload publication. It is impossible to prove stale, so
    // fail closed; operators can use forceRemoveIndexWriteLock explicitly.
    return false;
  }
  if (isProcessAlive(holder.pid)) return false;
  try {
    unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Acquire an exclusive write lock for the project index.
 * Returns `null` when `dbPath` does not need a lock (in-memory).
 */
export function acquireIndexWriteLock(
  dbPath: string,
  opts: AcquireIndexWriteLockOptions = {},
): IndexWriteLockHandle | null {
  const lockPath = lockPathForDb(dbPath);
  if (!lockPath) return null;

  const mode: IndexLockMode = opts.mode ?? "offline";
  const timeoutMs =
    opts.timeoutMs ??
    (mode === "owner" ? DEFAULT_OWNER_TIMEOUT_MS : DEFAULT_OFFLINE_TIMEOUT_MS);
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  const holderLabel =
    opts.holderLabel ??
    (mode === "owner" ? OWNER_HOLDER_LABEL : OFFLINE_HOLDER_LABEL);

  mkdirSync(dirname(lockPath), { recursive: true });

  const deadline = Date.now() + Math.max(0, timeoutMs);
  let released = false;

  const commit = (): IndexWriteLockHandle => {
    const payload: IndexLockPayload = {
      pid: process.pid,
      mode,
      holderLabel,
      acquiredAt: new Date().toISOString(),
    };
    // Exclusive create — fails if another process won the race.
    const fd = openSync(lockPath, "wx");
    try {
      writeFileSync(fd, JSON.stringify(payload, null, 2) + "\n", "utf-8");
    } catch (err) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
      try {
        unlinkSync(lockPath);
      } catch {
        /* ignore */
      }
      throw err;
    }
    closeSync(fd);

    return {
      lockPath,
      pid: process.pid,
      mode,
      holderLabel,
      release(): void {
        if (released) return;
        released = true;
        try {
          const current = readPayload(lockPath);
          if (current && current.pid !== process.pid) return;
          unlinkSync(lockPath);
        } catch {
          // Already released or raced with a reclaim — ignore.
        }
      },
    };
  };

  while (true) {
    try {
      return commit();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;

      if (tryReclaimStale(lockPath)) {
        continue;
      }

      const holder = readPayload(lockPath);
      if (Date.now() >= deadline) {
        throw formatLockError(lockPath, holder);
      }
      sleepSync(pollMs);
    }
  }
}

/** Test helper: force-remove a lock file regardless of pid. */
export function forceRemoveIndexWriteLock(dbPath: string): void {
  const lockPath = lockPathForDb(dbPath);
  if (!lockPath || !existsSync(lockPath)) return;
  unlinkSync(lockPath);
}
