import { describe, expect, test } from "bun:test";
import { UserFacingError } from "../../src/errors.js";
import { buildQuery, paginationHint, toolError } from "../../src/tools/shared.js";

describe("buildQuery", () => {
  test("omits undefined, null and empty string", () => {
    expect(buildQuery({ a: "x", b: undefined, c: null, d: "" })).toBe("?a=x");
  });
  test("empty string when nothing is left", () => {
    expect(buildQuery({ a: undefined })).toBe("");
  });
  test("encodes values and accepts numbers", () => {
    expect(buildQuery({ q: "a b", n: 10 })).toBe("?q=a+b&n=10");
  });
});

describe("paginationHint", () => {
  test("no pagination → empty", () => {
    expect(paginationHint(undefined)).toBe("");
  });
  test("hasMore+next → next-page hint", () => {
    expect(paginationHint({ hasMore: true, next: "cur_1" })).toContain('after="cur_1"');
  });
  test("before → previous-page hint", () => {
    expect(paginationHint({ before: "cur_0" })).toContain('before="cur_0"');
  });
});

describe("toolError", () => {
  test("UserFacingError → uses the message and flags isError", () => {
    const result = toolError(new UserFacingError("boom"));
    expect(result.content[0].text).toBe("boom");
    expect(result.isError).toBe(true);
  });
  test("any other error stays in the log", () => {
    const result = toolError(new Error("connect ECONNREFUSED 10.0.0.4"));
    expect(result.content[0].text).not.toContain("10.0.0.4");
    expect(result.isError).toBe(true);
  });
});
