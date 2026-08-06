import { describe, expect, it } from "vitest";
import { extractUncoveredReferences } from "./reference-coverage.js";

const chunk = (startLine: number, endLine: number) => ({ startLine, endLine });

describe("uncovered graph references", () => {
  it("returns absolute lines outside parser chunks without duplicating covered calls", () => {
    const source = [
      "function covered() {",
      "  return createWorkspaceLock();",
      "}",
      "const first = createWorkspaceLock();",
      "const second = createWorkspaceLock();",
    ].join("\n");
    expect(extractUncoveredReferences(source, [chunk(1, 3)])).toEqual([
      { name: "createWorkspaceLock", line: 4 },
      { name: "createWorkspaceLock", line: 5 },
    ]);
  });

  it("merges overlapping and adjacent ranges and handles empty chunk coverage", () => {
    expect(extractUncoveredReferences(
      "const before = run();\nconst covered = run();\nconst after = run();",
      [chunk(2, 2), chunk(2, 3)],
    )).toEqual([{ name: "run", line: 1 }]);
    expect(extractUncoveredReferences("run();", [])).toEqual([{ name: "run", line: 1 }]);
  });

  it("preserves source offsets across imports, comments, and blank lines", () => {
    const source = "import { run } from './run.js';\n\n// keep offset\nrun();\n";
    expect(extractUncoveredReferences(source, [])).toEqual([{ name: "run", line: 4 }]);
  });
});
