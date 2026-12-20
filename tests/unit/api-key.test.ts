import { afterEach, describe, expect, test } from "bun:test";
import { resolveApiKey } from "../../src/utils/api-key.js";
import { setSessionApiKey, clearSessionApiKey } from "../../src/context.js";

// Run with `env -u WHALLET_API_KEY` — `src/config.ts` captures the global key
// at import time; with the env var set, the placeholder test wouldn't return null.

describe("resolveApiKey", () => {
  afterEach(() => clearSessionApiKey("sess_1"));

  test("a param shaped like a Whallet key takes priority", () => {
    setSessionApiKey("sess_1", "whk_session_secret");
    expect(resolveApiKey("sess_1", "whk_test_real_secret")).toBe("whk_test_real_secret");
  });

  test.each(["api_key", "sua_chave_api", "whk_", "whk_ with spaces inside", "abc_live_123456789"])(
    "param %p is ignored",
    (value) => {
      expect(resolveApiKey(undefined, value)).toBeNull();
    },
  );

  test("falls back to the session key when there's no valid param", () => {
    setSessionApiKey("sess_1", "whk_session_secret");
    expect(resolveApiKey("sess_1", "your_api_key")).toBe("whk_session_secret");
  });
});
