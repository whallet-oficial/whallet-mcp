import { afterEach, describe, expect, test } from "bun:test";
import { restoreFetch, stubFetch, stubFetchSequence } from "./helpers/fetch-stub.js";
import { fetchWhallet, makeWhalletRequest } from "../../src/http/api.js";

const KEY = "whk_test_secret_123";
afterEach(() => restoreFetch());

describe("makeWhalletRequest", () => {
  test("uses the /v1 base", async () => {
    const calls = stubFetch({ ok: true });
    await makeWhalletRequest({ path: "/customers/list", apiKey: KEY, method: "GET" });
    expect(calls[0].url).toBe("https://api.whallet.org/v1/customers/list");
  });

  test("injects Authorization Bearer", async () => {
    const calls = stubFetch({ ok: true });
    await makeWhalletRequest({ path: "/x", apiKey: KEY, method: "GET" });
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${KEY}`);
  });

  test("HTTP error becomes an Error with status and detail", async () => {
    stubFetch({ error: "insufficient funds" }, 400);
    await expect(
      makeWhalletRequest({ path: "/x", apiKey: KEY, method: "GET" })
    ).rejects.toThrow("insufficient funds");
  });

  test("no key → required API key error", async () => {
    stubFetch({ ok: true });
    await expect(
      makeWhalletRequest({ path: "/x", method: "GET" })
    ).rejects.toThrow(/API key é obrigatória/);
  });
});

describe("fetchWhallet (cold start)", () => {
  const NO_WAIT = [0, 0, 0, 0];
  const URL = "https://api.whallet.org/v1/stores/get";

  test("GET retries 502/503 until the API answers", async () => {
    const calls = stubFetchSequence([502, 503, 401]);
    const res = await fetchWhallet(URL, { method: "GET" }, NO_WAIT);
    expect(res.status).toBe(401);
    expect(calls).toHaveLength(3);
  });

  test("GET retries a refused connection", async () => {
    const calls = stubFetchSequence([new TypeError("Connection refused"), 200]);
    const res = await fetchWhallet(URL, {}, NO_WAIT);
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  test("GET gives up after the last delay and returns the last answer", async () => {
    const calls = stubFetchSequence([504]);
    const res = await fetchWhallet(URL, { method: "GET" }, NO_WAIT);
    expect(res.status).toBe(504);
    expect(calls).toHaveLength(NO_WAIT.length + 1);
  });

  test("POST is never retried: it may already have created the charge", async () => {
    const calls = stubFetchSequence([503, 200]);
    const res = await fetchWhallet(URL, { method: "POST", body: "{}" }, NO_WAIT);
    expect(res.status).toBe(503);
    expect(calls).toHaveLength(1);
  });

  test("other errors are not retried", async () => {
    const calls = stubFetchSequence([500, 200]);
    const res = await fetchWhallet(URL, { method: "GET" }, NO_WAIT);
    expect(res.status).toBe(500);
    expect(calls).toHaveLength(1);
  });
});
