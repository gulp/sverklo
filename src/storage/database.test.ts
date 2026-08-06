import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  createDatabase,
  readSqliteCacheMb,
  sqliteCacheSizePragma,
} from "./database.js";
import {
  resetResourceConfigCache,
  RESOURCE_CONFIG_DEFAULTS,
  loadResourceConfig,
} from "../utils/resource-config.js";
import {
  collectResourceDiagnostics,
  resetResourceRuntimeSnapshotForTest,
} from "../telemetry/resource-diagnostics.js";

describe("SQLite cache configuration (sverklo-1ht.7.1)", () => {
  beforeEach(() => {
    resetResourceConfigCache();
    resetResourceRuntimeSnapshotForTest();
  });

  afterEach(() => {
    resetResourceConfigCache();
    vi.unstubAllEnvs();
  });

  it("builds a negative KiB pragma from MiB", () => {
    expect(sqliteCacheSizePragma(16)).toBe("PRAGMA cache_size = -16384");
    expect(sqliteCacheSizePragma(1)).toBe("PRAGMA cache_size = -1024");
    expect(() => sqliteCacheSizePragma(0)).toThrow(RangeError);
  });

  it("defaults to 16 MiB and pragma readback matches", () => {
    const db = createDatabase(":memory:", {
      cacheMb: RESOURCE_CONFIG_DEFAULTS.sqliteCacheMb,
    });
    expect(RESOURCE_CONFIG_DEFAULTS.sqliteCacheMb).toBe(16);
    expect(readSqliteCacheMb(db)).toBeCloseTo(16, 5);
    db.close();
  });

  it("applies an explicit per-connection override", () => {
    const db = createDatabase(":memory:", { cacheMb: 8 });
    expect(readSqliteCacheMb(db)).toBeCloseTo(8, 5);
    db.close();
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid explicit cache override %s instead of falling back",
    (cacheMb) => {
      expect(() => createDatabase(":memory:", { cacheMb })).toThrow(RangeError);
    }
  );

  it("surfaces observed cache MiB in resource diagnostics", () => {
    createDatabase(":memory:", { cacheMb: 16 }).close();
    const d = collectResourceDiagnostics({
      config: RESOURCE_CONFIG_DEFAULTS,
    });
    expect(d.database.cache_mb_configured).toBe(16);
    expect(d.database.cache_mb_observed).toBeCloseTo(16, 5);
  });

  it("honors SVERKLO_SQLITE_CACHE_MB via resource config", () => {
    const cfg = loadResourceConfig(
      { SVERKLO_SQLITE_CACHE_MB: "32" },
      { forceReload: true }
    );
    expect(cfg.sqliteCacheMb).toBe(32);
    const db = createDatabase(":memory:", { cacheMb: cfg.sqliteCacheMb });
    expect(readSqliteCacheMb(db)).toBeCloseTo(32, 5);
    db.close();
  });

  it("rejects malformed cache configuration instead of silently using the default", () => {
    vi.stubEnv("SVERKLO_SQLITE_CACHE_MB", "not-a-number");
    resetResourceConfigCache();
    expect(() => createDatabase(":memory:")).toThrow(/RESOURCE_CONFIG_INVALID/);
  });
});
