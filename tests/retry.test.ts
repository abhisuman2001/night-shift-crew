import { describe, expect, it } from "vitest";
import { backoffMs, parseRetryAfter } from "../src/retry.js";

describe("backoffMs", () => {
  it("doubles per attempt and applies jitter in [0.5, 1.5)", () => {
    expect(backoffMs(1, 1000, () => 0)).toBe(500);
    expect(backoffMs(3, 1000, () => 0)).toBe(2000);
    expect(backoffMs(1, 1000, () => 0.999)).toBeLessThan(1500);
  });
});

describe("parseRetryAfter", () => {
  const now = Date.parse("2026-01-01T00:00:00.000Z");

  it("returns undefined when absent or blank", () => {
    expect(parseRetryAfter(null, now)).toBeUndefined();
    expect(parseRetryAfter("   ", now)).toBeUndefined();
  });

  it("reads delta-seconds", () => {
    expect(parseRetryAfter("7", now)).toBe(7000);
  });

  it("reads an HTTP date relative to now, never negative", () => {
    expect(parseRetryAfter("Thu, 01 Jan 2026 00:00:05 GMT", now)).toBe(5000);
    expect(parseRetryAfter("Wed, 31 Dec 2025 23:59:00 GMT", now)).toBe(0);
  });

  it("returns undefined for an unreadable value", () => {
    expect(parseRetryAfter("soon, maybe", now)).toBeUndefined();
  });
});
