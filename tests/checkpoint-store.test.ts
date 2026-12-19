import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";
import { CheckpointStore } from "../src/checkpoint-store.js";

const checkpoint = (phase: AgentWorkflowCheckpoint["phase"]): AgentWorkflowCheckpoint =>
  ({ id: "c1", phase, superstep: 0, createdAt: "t", completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: {} });

describe("CheckpointStore", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ckpt-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("saves and loads a checkpoint, and leaves no temp file behind", async () => {
    const store = new CheckpointStore(join(dir, "checkpoints"));
    await store.save("AX1", checkpoint("after_superstep"));
    expect((await store.load("AX1"))?.phase).toBe("after_superstep");
    expect(await readdir(join(dir, "checkpoints"))).toEqual(["AX1.json"]);
  });

  it("returns undefined when no checkpoint exists", async () => {
    expect(await new CheckpointStore(dir).load("missing")).toBeUndefined();
  });

  it("overwrites the previous checkpoint for the same issue", async () => {
    const store = new CheckpointStore(dir);
    await store.save("AX1", checkpoint("after_superstep"));
    await store.save("AX1", checkpoint("finished"));
    expect((await store.load("AX1"))?.phase).toBe("finished");
  });

  it("sanitizes the key into a safe file name", () => {
    expect(new CheckpointStore(dir).pathFor("a/b\\c d")).toBe(join(dir, "a_b_c_d.json"));
  });

  it("removes a checkpoint", async () => {
    const store = new CheckpointStore(dir);
    await store.save("AX1", checkpoint("finished"));
    await store.remove("AX1");
    expect(await store.load("AX1")).toBeUndefined();
  });

  it("throws on a corrupt file rather than skipping it", async () => {
    const store = new CheckpointStore(dir);
    await store.save("AX1", checkpoint("finished"));
    const { writeFile } = await import("node:fs/promises");
    await writeFile(store.pathFor("AX1"), "{not json", "utf8");
    await expect(store.load("AX1")).rejects.toThrow();
  });
});
