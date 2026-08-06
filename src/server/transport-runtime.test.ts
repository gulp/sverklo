import { describe, expect, it } from "vitest";
import { ResourceError } from "../utils/resource-errors.js";
import {
  assertRequestBudget,
  formatTransportToolError,
  HttpBodyError,
  MAX_HTTP_BODY_BYTES,
  readJsonBody,
} from "./transport-runtime.js";

describe("transport-runtime helpers", () => {
  it("assertRequestBudget throws INDEX_CANCELLED when aborted", () => {
    const ac = new AbortController();
    ac.abort();
    expect(() => assertRequestBudget({ signal: ac.signal }, "search")).toThrow(
      ResourceError,
    );
    try {
      assertRequestBudget({ signal: ac.signal }, "search");
    } catch (err) {
      expect(err).toBeInstanceOf(ResourceError);
      expect((err as ResourceError).code).toBe("INDEX_CANCELLED");
    }
  });

  it("assertRequestBudget throws RESOURCE_DEADLINE past deadline", () => {
    expect(() =>
      assertRequestBudget({ deadlineAtMs: 1 }, "refs", () => 100),
    ).toThrow(ResourceError);
    try {
      assertRequestBudget({ deadlineAtMs: 1 }, "refs", () => 100);
    } catch (err) {
      expect((err as ResourceError).code).toBe("RESOURCE_DEADLINE");
    }
  });

  it("formatTransportToolError never returns success-shaped resource failures", () => {
    const result = formatTransportToolError(
      new ResourceError("POOL_CAPACITY", { operation: "search" }),
    );
    expect(result.isError).toBe(true);
    const payload = JSON.parse(String(result.content[0].text));
    expect(payload.ok).toBe(false);
    expect(payload.error.code).toBe("POOL_CAPACITY");
  });

  it("parses valid JSON across chunk boundaries", async () => {
    async function* chunks(): AsyncGenerator<Buffer> {
      yield Buffer.from('{"json":');
      yield Buffer.from('true}');
    }
    await expect(readJsonBody(chunks())).resolves.toEqual({ json: true });
  });

  it("rejects an oversized body before concatenating beyond the bound", async () => {
    async function* chunks(): AsyncGenerator<Buffer> {
      yield Buffer.alloc(MAX_HTTP_BODY_BYTES);
      yield Buffer.from("x");
    }
    await expect(readJsonBody(chunks())).rejects.toMatchObject({
      code: "HTTP_BODY_TOO_LARGE",
      status: 413,
    } satisfies Partial<HttpBodyError>);
  });

  it("rejects malformed JSON as a client-body parse error", async () => {
    async function* chunks(): AsyncGenerator<string> {
      yield "not-json";
    }
    await expect(readJsonBody(chunks())).rejects.toThrow(SyntaxError);
  });
});
