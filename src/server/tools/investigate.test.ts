import { describe, expect, it, vi } from "vitest";
import { ResourceError } from "../../utils/resource-errors.js";

const runInvestigate = vi.hoisted(() => vi.fn());

vi.mock("../../search/investigate.js", () => ({
  runInvestigate,
  formatInvestigate: vi.fn(),
}));
vi.mock("../../memory/evidence-emit.js", () => ({
  emitForHits: vi.fn(() => ({ footer: "" })),
}));

const { handleInvestigate } = await import("./investigate.js");

describe("investigate resource failures", () => {
  it("propagates ResourceError for the MCP dispatcher to mark isError", async () => {
    const failure = new ResourceError("RESOURCE_DEADLINE", {
      operation: "investigate_vector_scan",
    });
    runInvestigate.mockRejectedValueOnce(failure);

    await expect(handleInvestigate({} as never, { query: "deadline" }))
      .rejects.toBe(failure);
  });

  it("does the same for search_iterative", async () => {
    const { handleSearchIterative } = await import("./search-iterative.js");
    const failure = new ResourceError("RETRIEVAL_BUDGET_EXCEEDED", {
      operation: "investigate_vector_scan",
    });
    runInvestigate.mockRejectedValueOnce(failure);

    await expect(handleSearchIterative({} as never, { query: "bounded" }))
      .rejects.toBe(failure);
  });
});
