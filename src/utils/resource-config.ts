/**
 * Validated resource budgets for the memory-bounded runtime (sverklo-1ht.1.2 / R1).
 *
 * Env vars (defaults from docs/plans/memory-bounded-runtime.md):
 *   SVERKLO_MAX_RESIDENT_INDEXERS       default 2
 *   SVERKLO_SQLITE_CACHE_MB             default 16
 *   SVERKLO_EMBED_MAX_ITEMS             default 32
 *   SVERKLO_EMBED_MAX_BYTES             default 8 MiB
 *   SVERKLO_RETRIEVAL_MAX_CANDIDATES    default 10_000
 *   SVERKLO_RESOURCE_MODE               default bounded
 *   SVERKLO_RETRIEVAL_MODE              default bounded; legacy is an explicit rollback
 *   SVERKLO_ALLOW_UNBOUNDED             required for mode=unbounded
 *
 * Invalid / negative / non-finite / malformed / unapproved unbounded
 * values throw ResourceConfigError at parse time (startup).
 */

export type ResourceMode = "bounded" | "observe" | "legacy" | "unbounded";
export type RetrievalMode = "bounded" | "legacy";

export const RESOURCE_CONFIG_ERROR_CODE = "RESOURCE_CONFIG_INVALID" as const;

export interface DiagnosticBudgets {
  maxResidentIndexers: number;
  embedMaxItems: number;
  embedMaxBytes: number;
  retrievalMaxCandidates: number;
}

export interface ResourceConfig {
  mode: ResourceMode;
  /**
   * Limits consumed by hard admission (pool/queue). In observe/legacy/unbounded
   * these are lifted to LEGACY_LIMIT so behavior matches pre-bounded runtime.
   */
  maxResidentIndexers: number;
  sqliteCacheMb: number;
  embedMaxItems: number;
  /** Hard ceiling on queued embedding payload bytes. */
  embedMaxBytes: number;
  retrievalMaxCandidates: number;
  /** Independent retrieval rollback switch; omitted by legacy test fixtures means bounded. */
  retrievalMode?: RetrievalMode;
  /** True when SVERKLO_ALLOW_UNBOUNDED enabled the unbounded mode escape hatch. */
  allowUnbounded: boolean;
  /**
   * True only in `bounded` mode. Observe/legacy/unbounded keep legacy admission
   * behavior while still emitting diagnostics against {@link diagnosticBudgets}.
   */
  admissionEnforced: boolean;
  /**
   * Configured bounded budgets for pressure gauges and observe-mode comparison.
   * Always the env-configured values (never LEGACY_LIMIT).
   */
  diagnosticBudgets: DiagnosticBudgets;
}

export const RESOURCE_CONFIG_DEFAULTS: Readonly<ResourceConfig> = Object.freeze({
  mode: "bounded",
  maxResidentIndexers: 2,
  sqliteCacheMb: 16,
  embedMaxItems: 32,
  embedMaxBytes: 8 * 1024 * 1024,
  retrievalMaxCandidates: 10_000,
  retrievalMode: "bounded",
  allowUnbounded: false,
  admissionEnforced: true,
  diagnosticBudgets: Object.freeze({
    maxResidentIndexers: 2,
    embedMaxItems: 32,
    embedMaxBytes: 8 * 1024 * 1024,
    retrievalMaxCandidates: 10_000,
  }),
});

const LEGACY_LIMIT = Number.MAX_SAFE_INTEGER;

const MODES = new Set<ResourceMode>(["bounded", "observe", "legacy", "unbounded"]);

export class ResourceConfigError extends Error {
  readonly code = RESOURCE_CONFIG_ERROR_CODE;
  readonly field: string;
  readonly raw: string | undefined;

  constructor(field: string, message: string, raw?: string) {
    super(`RESOURCE_CONFIG_INVALID ${field}: ${message}`);
    this.name = "ResourceConfigError";
    this.field = field;
    this.raw = raw;
  }
}

function truthyFlag(raw: string | undefined): boolean {
  if (raw === undefined || raw === "") return false;
  const v = raw.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function rejectEmpty(field: string, raw: string | undefined): void {
  if (raw !== undefined && raw.trim() === "") {
    throw new ResourceConfigError(field, "value is empty (omit the variable to use the default)", raw);
  }
}

/**
 * Parse a positive finite integer. Rejects floats, hex, trailing junk, 0, negatives.
 */
export function parsePositiveInt(field: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  rejectEmpty(field, raw);
  const trimmed = raw.trim();
  if (!/^[0-9]+$/.test(trimmed)) {
    throw new ResourceConfigError(
      field,
      `expected a positive decimal integer, got ${JSON.stringify(raw)}`,
      raw
    );
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n) || !Number.isSafeInteger(n) || n <= 0) {
    throw new ResourceConfigError(
      field,
      `expected a positive finite integer, got ${JSON.stringify(raw)}`,
      raw
    );
  }
  return n;
}

/**
 * Parse byte budgets. Accepts:
 *   - plain positive integer (bytes)
 *   - integer with IEC suffix KiB / MiB / GiB (case-insensitive)
 *
 * Ambiguous SI suffixes (KB/MB/GB) are rejected so 8MB cannot silently mean
 * either 8e6 or 8×2^20.
 */
export function parseByteSize(field: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  rejectEmpty(field, raw);
  const trimmed = raw.trim();
  // Reject ambiguous SI suffixes (KB/MB/GB) before the IEC matcher.
  if (/^[0-9]+\s*(kb|mb|gb)$/i.test(trimmed)) {
    throw new ResourceConfigError(
      field,
      `ambiguous SI suffix (use KiB/MiB/GiB or bare bytes), got ${JSON.stringify(raw)}`,
      raw
    );
  }
  const m = /^([0-9]+)\s*(kib|mib|gib)?$/i.exec(trimmed);
  if (!m) {
    throw new ResourceConfigError(
      field,
      `expected byte size like 8388608 or 8MiB, got ${JSON.stringify(raw)}`,
      raw
    );
  }
  const n = Number(m[1]);
  if (!Number.isFinite(n) || !Number.isSafeInteger(n) || n <= 0) {
    throw new ResourceConfigError(field, `non-positive or non-finite size`, raw);
  }
  const unit = (m[2] ?? "").toLowerCase();
  const mult =
    unit === "kib" ? 1024 : unit === "mib" ? 1024 * 1024 : unit === "gib" ? 1024 * 1024 * 1024 : 1;
  const bytes = n * mult;
  if (!Number.isSafeInteger(bytes)) {
    throw new ResourceConfigError(field, `byte size overflows safe integer range`, raw);
  }
  return bytes;
}

export function parseResourceMode(raw: string | undefined, fallback: ResourceMode): ResourceMode {
  if (raw === undefined) return fallback;
  rejectEmpty("SVERKLO_RESOURCE_MODE", raw);
  const v = raw.trim().toLowerCase() as ResourceMode;
  if (!MODES.has(v)) {
    throw new ResourceConfigError(
      "SVERKLO_RESOURCE_MODE",
      `expected one of bounded|observe|legacy|unbounded, got ${JSON.stringify(raw)}`,
      raw
    );
  }
  return v;
}

export function parseRetrievalMode(
  raw: string | undefined,
  fallback: RetrievalMode = "bounded",
): RetrievalMode {
  if (raw === undefined) return fallback;
  rejectEmpty("SVERKLO_RETRIEVAL_MODE", raw);
  const value = raw.trim().toLowerCase();
  if (value !== "bounded" && value !== "legacy") {
    throw new ResourceConfigError(
      "SVERKLO_RETRIEVAL_MODE",
      `expected one of bounded|legacy, got ${JSON.stringify(raw)}`,
      raw,
    );
  }
  return value;
}

/** Parse and validate resource configuration from an env-like record. */
export function parseResourceConfig(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env
): ResourceConfig {
  const allowUnbounded = truthyFlag(env.SVERKLO_ALLOW_UNBOUNDED);
  const mode = parseResourceMode(env.SVERKLO_RESOURCE_MODE, RESOURCE_CONFIG_DEFAULTS.mode);

  if (mode === "unbounded" && !allowUnbounded) {
    throw new ResourceConfigError(
      "SVERKLO_RESOURCE_MODE",
      "mode=unbounded requires SVERKLO_ALLOW_UNBOUNDED=1 (development escape hatch only)",
      env.SVERKLO_RESOURCE_MODE
    );
  }

  const configured = {
    maxResidentIndexers: parsePositiveInt(
      "SVERKLO_MAX_RESIDENT_INDEXERS",
      env.SVERKLO_MAX_RESIDENT_INDEXERS,
      RESOURCE_CONFIG_DEFAULTS.maxResidentIndexers
    ),
    sqliteCacheMb: parsePositiveInt(
      "SVERKLO_SQLITE_CACHE_MB",
      env.SVERKLO_SQLITE_CACHE_MB,
      RESOURCE_CONFIG_DEFAULTS.sqliteCacheMb
    ),
    embedMaxItems: parsePositiveInt(
      "SVERKLO_EMBED_MAX_ITEMS",
      env.SVERKLO_EMBED_MAX_ITEMS,
      RESOURCE_CONFIG_DEFAULTS.embedMaxItems
    ),
    embedMaxBytes: parseByteSize(
      "SVERKLO_EMBED_MAX_BYTES",
      env.SVERKLO_EMBED_MAX_BYTES,
      RESOURCE_CONFIG_DEFAULTS.embedMaxBytes
    ),
    retrievalMaxCandidates: parsePositiveInt(
      "SVERKLO_RETRIEVAL_MAX_CANDIDATES",
      env.SVERKLO_RETRIEVAL_MAX_CANDIDATES,
      RESOURCE_CONFIG_DEFAULTS.retrievalMaxCandidates
    ),
  };
  const legacyResources =
    mode === "legacy" || mode === "unbounded" || mode === "observe";
  const diagnosticBudgets: DiagnosticBudgets = Object.freeze({
    maxResidentIndexers: configured.maxResidentIndexers,
    embedMaxItems: configured.embedMaxItems,
    embedMaxBytes: configured.embedMaxBytes,
    retrievalMaxCandidates: configured.retrievalMaxCandidates,
  });
  return {
    mode,
    maxResidentIndexers: legacyResources ? LEGACY_LIMIT : configured.maxResidentIndexers,
    sqliteCacheMb: configured.sqliteCacheMb,
    embedMaxItems: legacyResources ? LEGACY_LIMIT : configured.embedMaxItems,
    embedMaxBytes: legacyResources ? LEGACY_LIMIT : configured.embedMaxBytes,
    retrievalMaxCandidates: configured.retrievalMaxCandidates,
    retrievalMode: parseRetrievalMode(
      env.SVERKLO_RETRIEVAL_MODE,
      RESOURCE_CONFIG_DEFAULTS.retrievalMode,
    ),
    allowUnbounded,
    admissionEnforced: mode === "bounded",
    diagnosticBudgets,
  };
}

/** One-line startup diagnostic (no secrets, no absolute paths). */
export function formatResourceConfigDiagnostic(cfg: ResourceConfig): string {
  return [
    `resource_mode=${cfg.mode}`,
    `admission_enforced=${cfg.admissionEnforced ? 1 : 0}`,
    `max_resident_indexers=${cfg.maxResidentIndexers}`,
    `diag_max_resident_indexers=${cfg.diagnosticBudgets.maxResidentIndexers}`,
    `sqlite_cache_mb=${cfg.sqliteCacheMb}`,
    `embed_max_items=${cfg.embedMaxItems}`,
    `embed_max_bytes=${cfg.embedMaxBytes}`,
    `retrieval_max_candidates=${cfg.retrievalMaxCandidates}`,
    `retrieval_mode=${cfg.retrievalMode ?? "bounded"}`,
    `allow_unbounded=${cfg.allowUnbounded ? 1 : 0}`,
  ].join(" ");
}

/** Return operator-visible warnings for observe / rollback modes. */
export function resourceConfigWarnings(cfg: ResourceConfig): string[] {
  const warnings: string[] = [];
  if (cfg.mode === "observe") {
    warnings.push(
      "[sverklo:warning] resource_mode=observe: admission limits not enforced; " +
        "diagnostics compare against configured budgets (phase-0 observe)",
    );
  }
  if (cfg.retrievalMode === "legacy") {
    warnings.push(
      "[sverklo:warning] retrieval_mode=legacy disables the candidate budget; rollback only for one release",
    );
  }
  if (cfg.mode === "legacy" || cfg.mode === "unbounded") {
    warnings.push(
      `[sverklo:warning] resource_mode=${cfg.mode} disables pool and embedding admission limits; rollback only for one release`,
    );
  }
  return warnings;
}

let cached: ResourceConfig | null = null;

/** Parse once per process; throws ResourceConfigError on invalid env. */
export function loadResourceConfig(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  opts: { forceReload?: boolean } = {}
): ResourceConfig {
  if (!opts.forceReload && cached) return cached;
  cached = parseResourceConfig(env);
  return cached;
}

/** Test helper — clears the process-wide cache. */
export function resetResourceConfigCache(): void {
  cached = null;
}
