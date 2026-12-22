import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { attemptedKeys, readLedger, recordAttempt, retryableKeys } from "../src/ledger.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ledger-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("attempted ledger", () => {
  it("reads a missing file as an empty ledger", async () => {
    expect(await readLedger(join(dir, "attempted.json"))).toEqual({});
  });

  it("keeps a permission_fail retryable once, then closes it", async () => {
    const path = join(dir, "runs", "attempted.json");
    const entry = { status: "failed", terminal: undefined, at: "t", reason: "permission_fail" };
    await recordAttempt(path, "AX3", entry);
    expect(attemptedKeys(await readLedger(path))).toEqual(new Set());
    await recordAttempt(path, "AX3", entry);
    expect(attemptedKeys(await readLedger(path))).toEqual(new Set(["AX3"]));
    expect((await readLedger(path))["AX3"]?.attempts).toBe(2);
  });

  it("lists only the permission_fail entries that may be retried now", async () => {
    const path = join(dir, "runs", "attempted.json");
    const entry = { status: "failed", terminal: undefined, at: "t", reason: "permission_fail" };
    await recordAttempt(path, "AX5", entry);
    await recordAttempt(path, "AX6", { status: "failed", terminal: undefined, at: "t" });
    expect(retryableKeys(await readLedger(path))).toEqual(new Set(["AX5"]));
    await recordAttempt(path, "AX5", entry);
    expect(retryableKeys(await readLedger(path))).toEqual(new Set());
  });

  it("keeps a network failure retryable for three attempts, then closes it", async () => {
    const path = join(dir, "runs", "attempted.json");
    const entry = { status: "failed", terminal: undefined, at: "t", reason: "network" };
    await recordAttempt(path, "AX7", entry);
    await recordAttempt(path, "AX7", entry);
    expect(retryableKeys(await readLedger(path))).toEqual(new Set(["AX7"]));
    expect(attemptedKeys(await readLedger(path))).toEqual(new Set());
    await recordAttempt(path, "AX7", entry);
    expect(retryableKeys(await readLedger(path))).toEqual(new Set());
    expect(attemptedKeys(await readLedger(path))).toEqual(new Set(["AX7"]));
  });

  it("keeps any other failure permanently attempted", async () => {
    const path = join(dir, "runs", "attempted.json");
    await recordAttempt(path, "AX4", { status: "failed", terminal: undefined, at: "t" });
    expect(attemptedKeys(await readLedger(path))).toEqual(new Set(["AX4"]));
  });

  it("keeps earlier entries when a new one is recorded", async () => {
    const path = join(dir, "runs", "attempted.json");
    await recordAttempt(path, "AX1", { status: "succeeded", terminal: "draft-only", at: "2026-12-19T01:00:00Z" });
    await recordAttempt(path, "AX2", { status: "failed", terminal: undefined, at: "2026-12-19T02:00:00Z" });
    const ledger = await readLedger(path);
    expect(attemptedKeys(ledger)).toEqual(new Set(["AX1", "AX2"]));
    expect(ledger["AX2"]?.status).toBe("failed");
  });

  it("leaves no temp file behind after a write", async () => {
    const path = join(dir, "attempted.json");
    await recordAttempt(path, "AX1", { status: "failed", terminal: undefined, at: "t" });
    expect(JSON.parse(await readFile(path, "utf8"))).toHaveProperty("AX1");
    await expect(readFile(`${path}.tmp`, "utf8")).rejects.toThrow();
  });
});
