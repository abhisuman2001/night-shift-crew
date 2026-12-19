import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentWorkflowRunner, defineWorkflow, inputStep, OmegaRuntime, outputStep, toolStep, ToolRegistry, type ToolDefinition } from "@future-agi/omega-core";

/** Spike: a two-tool workflow runs under AgentWorkflowRunner and writes a checkpoint per superstep to disk. */
describe("omega workflow spike", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "omega-spike-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("runs two tool steps and checkpoints each superstep", async () => {
    const echo: ToolDefinition = {
      name: "echo_step",
      description: "Returns its input label.",
      inputSchema: { type: "object", properties: { label: { type: "string" } } },
      annotations: { readOnly: true },
      execute: (input) => ({ label: typeof input["label"] === "string" ? input["label"] : "" }),
    };
    const workflow = defineWorkflow({
      name: "spike",
      steps: [
        inputStep("in"),
        toolStep("first", echo, { arguments: { label: "one" } }),
        toolStep("second", echo, { arguments: { label: "two" } }),
        outputStep("out"),
      ],
    });
    const checkpointPath = join(dir, "checkpoint.json");
    const checkpoints: string[] = [];
    const registry = new ToolRegistry();
    registry.register(echo);
    const runner = new AgentWorkflowRunner({
      runtime: new OmegaRuntime({ tools: registry }),
      journal: false,
      durability: "sync",
      onCheckpoint: async (checkpoint) => {
        checkpoints.push(checkpoint.id);
        await writeFile(checkpointPath, JSON.stringify(checkpoint), "utf8");
      },
    });
    const output = await runner.run(workflow.workflow, { input: { issue: "AX1" } });
    expect(output.status).toBe("succeeded");
    expect(checkpoints.length).toBeGreaterThan(0);
    const saved = JSON.parse(await readFile(checkpointPath, "utf8")) as { phase: string };
    expect(typeof saved.phase).toBe("string");
  });
});
