import { describe, expect, it, vi } from "vitest";
import { isTransientHttpError, withRetry } from "../src/shared/withRetry.js";

describe("withRetry [NFR2.5]", () => {
  it("returns the first success without retrying", async () => {
    const fn = vi.fn().mockResolvedValue("ok");
    expect(await withRetry(fn)).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("retries until success within the attempt budget", async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new Error("t1"))
      .mockRejectedValueOnce(new Error("t2"))
      .mockResolvedValue("ok");
    expect(await withRetry(fn, { attempts: 3, backoffMs: 1 })).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("rethrows the last error when attempts are exhausted", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("down"));
    await expect(withRetry(fn, { attempts: 3, backoffMs: 1 })).rejects.toThrow("down");
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("honors a custom attempt count", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("x"));
    await expect(withRetry(fn, { attempts: 1 })).rejects.toThrow("x");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("waits between attempts (backoff grows)", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("x"));
    const t0 = Date.now();
    await expect(withRetry(fn, { attempts: 3, backoffMs: 20 })).rejects.toThrow();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(20); // at least one backoff
  });
});

describe("isTransientHttpError — transient/permanent split [NFR2.5]", () => {
  it("retries timeouts, network drops, 5xx and 429", () => {
    const abort = new Error("t"); abort.name = "AbortError";
    for (const e of [
      abort,
      new Error("AWS Context request failed: 503 /profiles/x"),
      new Error("greenlight_http_429"),
      new Error("fetch failed"),
      new Error("ECONNRESET"),
    ]) {
      expect(isTransientHttpError(e)).toBe(true);
    }
  });

  it("does not retry 4xx, credential or validation failures", () => {
    for (const e of [
      new Error("AWS Context request failed: 404 /profiles/x"),
      new Error("greenlight_http_403"),
      new Error("no_aws_credentials"),
      new Error("invalid PersonaProfile"),
    ]) {
      expect(isTransientHttpError(e)).toBe(false);
    }
  });

  it("shouldRetry=false stops after the first failure", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("permanent_400"));
    await expect(
      withRetry(fn, { attempts: 3, backoffMs: 1, shouldRetry: () => false }),
    ).rejects.toThrow("permanent_400");
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
