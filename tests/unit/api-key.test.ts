import { afterEach, describe, expect, test } from "bun:test";
import { looksLikeApiKey, resolveApiKey } from "../../src/utils/api-key.js";
import { clearSessionApiKey, setSessionApiKey } from "../../src/context.js";

describe("resolveApiKey", () => {
  afterEach(() => clearSessionApiKey("sess_1"));

  test("uses the key of the session", () => {
    setSessionApiKey("sess_1", "whk_session_secret");
    expect(resolveApiKey("sess_1")).toBe("whk_session_secret");
  });

  test("an HTTP session never falls back to the global key", () => {
    expect(resolveApiKey("sess_without_key")).toBeNull();
  });
});

describe("looksLikeApiKey", () => {
  test.each(["api_key", "sua_chave_api", "whk_", "whk_ with spaces inside", "abc_live_123456789", `whk_${"x".repeat(300)}`])("refuses %p", (value) => {
    expect(looksLikeApiKey(value)).toBe(false);
  });
  test("accepts live and test keys", () => {
    expect(looksLikeApiKey("whk_abcdefghijk")).toBe(true);
    expect(looksLikeApiKey("whk_test_abcdefghijk")).toBe(true);
  });
});
