import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RunLogger } from "../src/logger.js";

describe("RunLogger", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "crew-log-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("appends JSON lines to run.jsonl with a timestamp and kind", async () => {
    const logger = new RunLogger(dir, () => new Date("2026-01-02T03:04:05.000Z"));
    await logger.init();
    await logger.event("issue.started", { issue: "AX-1", attempt: 1, files: ["a.ts"] });
    const line = JSON.parse((await readFile(join(dir, "run.jsonl"), "utf8")).trim()) as Record<string, unknown>;
    expect(line).toEqual({ ts: "2026-01-02T03:04:05.000Z", kind: "issue.started", issue: "AX-1", attempt: 1, files: ["a.ts"] });
  });

  it("writes a human line to run.log and keeps earlier events", async () => {
    const logger = new RunLogger(dir);
    await logger.init();
    await logger.event("one", { ok: true });
    await logger.event("two", { status: null });
    const text = await readFile(join(dir, "run.log"), "utf8");
    expect(text.split("\n").filter(Boolean)).toHaveLength(2);
    expect(text).toContain("one ok=true");
    expect(text).toContain("two status=null");
    const jsonl = await readFile(join(dir, "run.jsonl"), "utf8");
    expect(jsonl.trim().split("\n")).toHaveLength(2);
  });
});
