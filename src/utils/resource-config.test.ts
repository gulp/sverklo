import { describe, it, expect, beforeEach } from "vitest";
import {
  RESOURCE_CONFIG_DEFAULTS,
  ResourceConfigError,
  formatResourceConfigDiagnostic,
  loadResourceConfig,
  parseByteSize,
  parsePositiveInt,
  parseResourceConfig,
  parseRetrievalMode,
  parseResourceMode,
  resourceConfigWarnings,
  resetResourceConfigCache,
} from "./resource-config.js";

beforeEach(() => {
  resetResourceConfigCache();
});

describe("parsePositiveInt", () => {
  it("returns fallback when unset", () => {
    expect(parsePositiveInt("X", undefined, 7)).toBe(7);
  });

  it("parses positive integers", () => {
    expect(parsePositiveInt("X", "42", 1)).toBe(42);
  });

  it.each(["0", "-1", "1.5", "1e3", "0x10", "  ", "abc", "1abc", "NaN", "Infinity"])(
    "rejects %j",
    (raw) => {
      expect(() => parsePositiveInt("X", raw, 1)).toThrow(ResourceConfigError);
    }
  );
});

describe("parseByteSize", () => {
  it("parses bare bytes and MiB suffixes", () => {
    expect(parseByteSize("B", "1024", 1)).toBe(1024);
    expect(parseByteSize("B", "8MiB", 1)).toBe(8 * 1024 * 1024);
    expect(parseByteSize("B", "8mib", 1)).toBe(8 * 1024 * 1024);
    expect(parseByteSize("B", "1KiB", 1)).toBe(1024);
  });

  it.each(["", "8.5MiB", "-8MiB", "MiB", "8XB", "8MB", "8kb"])("rejects %j", (raw) => {
    expect(() => parseByteSize("B", raw, 1)).toThrow(ResourceConfigError);
  });

  it("accepts IEC suffixes only", () => {
    expect(parseByteSize("B", "8MiB", 1)).toBe(8 * 1024 * 1024);
    expect(parseByteSize("B", "1KiB", 1)).toBe(1024);
  });
});

describe("parseResourceMode", () => {
  it.each(["bounded", "observe", "legacy", "unbounded"] as const)("accepts %s", (mode) => {
    expect(parseResourceMode(mode, "bounded")).toBe(mode);
  });

  it("rejects unknown modes", () => {
    expect(() => parseResourceMode("turbo", "bounded")).toThrow(/SVERKLO_RESOURCE_MODE/);
  });
});

describe("parseRetrievalMode", () => {
  it.each(["bounded", "legacy"] as const)("accepts %s", (mode) => {
    expect(parseRetrievalMode(mode)).toBe(mode);
  });

  it("rejects unknown and empty values", () => {
    expect(() => parseRetrievalMode("unbounded")).toThrow(/SVERKLO_RETRIEVAL_MODE/);
    expect(() => parseRetrievalMode(" ")).toThrow(ResourceConfigError);
  });
});

describe("parseResourceConfig", () => {
  it("returns plan defaults when env is empty", () => {
    const cfg = parseResourceConfig({});
    expect(cfg).toEqual({ ...RESOURCE_CONFIG_DEFAULTS, allowUnbounded: false });
  });

  it("applies overrides; observe lifts admission but keeps diagnostic budgets", () => {
    const cfg = parseResourceConfig({
      SVERKLO_RESOURCE_MODE: "observe",
      SVERKLO_MAX_RESIDENT_INDEXERS: "4",
      SVERKLO_SQLITE_CACHE_MB: "32",
      SVERKLO_EMBED_MAX_ITEMS: "64",
      SVERKLO_EMBED_MAX_BYTES: "16MiB",
      SVERKLO_RETRIEVAL_MAX_CANDIDATES: "5000",
      SVERKLO_RETRIEVAL_MODE: "legacy",
    });
    expect(cfg.mode).toBe("observe");
    expect(cfg.admissionEnforced).toBe(false);
    expect(cfg.maxResidentIndexers).toBe(Number.MAX_SAFE_INTEGER);
    expect(cfg.embedMaxItems).toBe(Number.MAX_SAFE_INTEGER);
    expect(cfg.embedMaxBytes).toBe(Number.MAX_SAFE_INTEGER);
    expect(cfg.sqliteCacheMb).toBe(32);
    expect(cfg.retrievalMaxCandidates).toBe(5000);
    expect(cfg.retrievalMode).toBe("legacy");
    expect(cfg.diagnosticBudgets).toEqual({
      maxResidentIndexers: 4,
      embedMaxItems: 64,
      embedMaxBytes: 16 * 1024 * 1024,
      retrievalMaxCandidates: 5000,
    });
  });

  it("allows legacy and observe modes without the unbounded flag", () => {
    const legacy = parseResourceConfig({ SVERKLO_RESOURCE_MODE: "legacy" });
    expect(legacy.mode).toBe("legacy");
    expect(legacy.admissionEnforced).toBe(false);
    expect(legacy.maxResidentIndexers).toBe(Number.MAX_SAFE_INTEGER);
    expect(legacy.embedMaxItems).toBe(Number.MAX_SAFE_INTEGER);
    expect(legacy.retrievalMode).toBe("bounded");
    expect(legacy.diagnosticBudgets.maxResidentIndexers).toBe(2);

    const observe = parseResourceConfig({ SVERKLO_RESOURCE_MODE: "observe" });
    expect(observe.mode).toBe("observe");
    expect(observe.admissionEnforced).toBe(false);
    expect(observe.maxResidentIndexers).toBe(Number.MAX_SAFE_INTEGER);
    expect(observe.diagnosticBudgets.maxResidentIndexers).toBe(2);
  });

  it("keeps resource and retrieval rollback switches independent", () => {
    const retrievalOnly = parseResourceConfig({ SVERKLO_RETRIEVAL_MODE: "legacy" });
    expect(retrievalOnly.mode).toBe("bounded");
    expect(retrievalOnly.maxResidentIndexers).toBe(2);

    const resourceOnly = parseResourceConfig({ SVERKLO_RESOURCE_MODE: "legacy" });
    expect(resourceOnly.retrievalMode).toBe("bounded");
    expect(resourceOnly.retrievalMaxCandidates).toBe(10_000);
  });

  it("rejects unbounded without SVERKLO_ALLOW_UNBOUNDED", () => {
    expect(() => parseResourceConfig({ SVERKLO_RESOURCE_MODE: "unbounded" })).toThrow(
      /ALLOW_UNBOUNDED/
    );
  });

  it("allows unbounded when the development flag is set", () => {
    const cfg = parseResourceConfig({
      SVERKLO_RESOURCE_MODE: "unbounded",
      SVERKLO_ALLOW_UNBOUNDED: "1",
    });
    expect(cfg.mode).toBe("unbounded");
    expect(cfg.allowUnbounded).toBe(true);
  });

  it("rejects empty strings as missing/malformed", () => {
    expect(() =>
      parseResourceConfig({ SVERKLO_MAX_RESIDENT_INDEXERS: "" })
    ).toThrow(ResourceConfigError);
  });

  it("rejects negative and non-finite numeric env values", () => {
    expect(() =>
      parseResourceConfig({ SVERKLO_SQLITE_CACHE_MB: "-3" })
    ).toThrow(ResourceConfigError);
    expect(() =>
      parseResourceConfig({ SVERKLO_EMBED_MAX_ITEMS: "1.2" })
    ).toThrow(ResourceConfigError);
  });

  it("surfaces stable error code and field", () => {
    try {
      parseResourceConfig({ SVERKLO_RETRIEVAL_MAX_CANDIDATES: "nope" });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ResourceConfigError);
      const e = err as ResourceConfigError;
      expect(e.code).toBe("RESOURCE_CONFIG_INVALID");
      expect(e.field).toBe("SVERKLO_RETRIEVAL_MAX_CANDIDATES");
    }
  });
});

describe("loadResourceConfig / diagnostic", () => {
  it("caches until forceReload", () => {
    const a = loadResourceConfig({ SVERKLO_MAX_RESIDENT_INDEXERS: "3" });
    const b = loadResourceConfig({ SVERKLO_MAX_RESIDENT_INDEXERS: "9" });
    expect(a).toBe(b);
    expect(a.maxResidentIndexers).toBe(3);
    const c = loadResourceConfig(
      { SVERKLO_MAX_RESIDENT_INDEXERS: "9" },
      { forceReload: true }
    );
    expect(c.maxResidentIndexers).toBe(9);
  });

  it("formats a startup diagnostic line", () => {
    const line = formatResourceConfigDiagnostic(RESOURCE_CONFIG_DEFAULTS);
    expect(line).toContain("resource_mode=bounded");
    expect(line).toContain("admission_enforced=1");
    expect(line).toContain("max_resident_indexers=2");
    expect(line).toContain("diag_max_resident_indexers=2");
    expect(line).toContain(`embed_max_bytes=${8 * 1024 * 1024}`);
    expect(line).toContain("retrieval_mode=bounded");
  });
});

describe("resourceConfigWarnings", () => {
  it("warns for observe and for explicitly enabled rollback modes", () => {
    expect(resourceConfigWarnings(RESOURCE_CONFIG_DEFAULTS)).toEqual([]);
    const observe = resourceConfigWarnings(
      parseResourceConfig({ SVERKLO_RESOURCE_MODE: "observe" }),
    );
    expect(observe).toEqual([expect.stringContaining("resource_mode=observe")]);
    expect(observe.join("\n")).not.toMatch(/rollback only/);
    expect(resourceConfigWarnings(parseResourceConfig({ SVERKLO_RETRIEVAL_MODE: "legacy" }))).toEqual([
      expect.stringContaining("retrieval_mode=legacy"),
    ]);
    expect(resourceConfigWarnings(parseResourceConfig({ SVERKLO_RESOURCE_MODE: "legacy" }))).toEqual([
      expect.stringContaining("resource_mode=legacy"),
    ]);
    expect(
      resourceConfigWarnings(
        parseResourceConfig({
          SVERKLO_RESOURCE_MODE: "legacy",
          SVERKLO_RETRIEVAL_MODE: "legacy",
        }),
      ),
    ).toHaveLength(2);
  });
});
