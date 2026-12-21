import {
  AgentWorkflowRunner,
  defineWorkflow,
  inputStep,
  OmegaRuntime,
  outputStep,
  toolStep,
  ToolRegistry,
  type JsonValue,
  type ToolDefinition,
} from "@future-agi/omega-core";
import type { CheckpointStore } from "../checkpoint-store.js";

/** The per-issue steps in order. Each one's output is merged into the state the next one receives. */
export const STEP_ORDER = ["branch", "fix", "checks", "push", "open_pr", "gate", "merge_or_close"] as const;
export type StepName = (typeof STEP_ORDER)[number];

export type StepPort = (state: Readonly<Record<string, JsonValue>>) => Promise<Record<string, JsonValue>>;
export type IssuePorts = Readonly<Record<StepName, StepPort>>;

/** A tool result is an envelope whose `content` holds the step's own fields. Returns that content, else the value itself. */
function contentOf(value: unknown): unknown {
  if (typeof value === "object" && value !== null && !Array.isArray(value) && "content" in value) {
    return (value as Record<string, unknown>)["content"];
  }
  return value;
}

/** The issue state a step receives: the upstream content without the per-call id, so it does not grow each step. */
function stateOf(input: unknown): Record<string, JsonValue> {
  const content = contentOf(input);
  if (typeof content !== "object" || content === null || Array.isArray(content)) {
    return {};
  }
  const state: Record<string, JsonValue> = { ...(content as Record<string, JsonValue>) };
  delete state["callId"];
  return state;
}

function toolFor(step: StepName, port: StepPort): ToolDefinition {
  return {
    name: `nightshift_${step}`,
    description: `Night-shift step ${step}`,
    inputSchema: { type: "object" },
    annotations: { readOnly: false },
    mutating: true,
    execute: async (input) => {
      const state = stateOf(input);
      return { ...state, ...(await port(state)) };
    },
  };
}

/** Builds the workflow for one issue. Its id is nightshift-<issueKey>, so a resume finds the same graph. */
export function buildIssueWorkflow(issueKey: string, ports: IssuePorts): { workflow: ReturnType<typeof defineWorkflow>; tools: ToolDefinition[] } {
  const tools = STEP_ORDER.map((step) => toolFor(step, ports[step]));
  const steps = STEP_ORDER.map((step, index) => toolStep(step, tools[index] as ToolDefinition));
  const workflow = defineWorkflow({
    id: `nightshift-${issueKey}`,
    name: `nightshift ${issueKey}`,
    steps: [inputStep("in"), ...steps, outputStep("out")],
  });
  return { workflow, tools };
}

export type IssueRunStatus = "succeeded" | "failed" | "already-finished";

export interface IssueRunResult {
  readonly status: IssueRunStatus;
  readonly resumed: boolean;
  readonly terminal: string | undefined;
  readonly error: string | undefined;
}

/** The furthest step in the saved checkpoint's completed nodes, in step order. */
export function lastCompletedStep(completedNodeIds: readonly string[]): StepName | undefined {
  let last: StepName | undefined;
  for (const step of STEP_ORDER) {
    if (completedNodeIds.includes(step)) {
      last = step;
    }
  }
  return last;
}

export interface RunIssueOptions {
  readonly issueKey: string;
  readonly ports: IssuePorts;
  readonly store: CheckpointStore;
  /** Called before a saved, unfinished checkpoint is resumed, with the last step it completed. */
  readonly onResume?: (step: StepName) => Promise<void>;
  /** A retry discards the saved checkpoint and the branch step starts the issue's branch fresh. */
  readonly retry?: boolean;
}

/**
 * Runs one issue through the Omega graph. Each superstep is checkpointed to disk before the next one starts.
 * If a checkpoint exists, the run resumes from it and completed steps are not run again. A finished checkpoint
 * returns without calling any port. Idempotency probes in the ports cover the step that was in flight at a crash.
 */
export async function runIssueWorkflow(options: RunIssueOptions): Promise<IssueRunResult> {
  const { workflow, tools } = buildIssueWorkflow(options.issueKey, options.ports);
  const registry = new ToolRegistry();
  for (const tool of tools) {
    registry.register(tool);
  }
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools: registry }),
    journal: false,
    durability: "sync",
    onCheckpoint: (checkpoint) => options.store.save(options.issueKey, checkpoint),
  });
  if (options.retry === true) {
    await options.store.remove(options.issueKey);
  }
  const input = { input: { issue: options.issueKey, fixAttempts: 0, retry: options.retry === true } };
  const saved = await options.store.load(options.issueKey);
  if (saved?.phase === "finished") {
    return { status: "already-finished", resumed: true, terminal: undefined, error: undefined };
  }
  const resumed = saved !== undefined;
  const resumeStep = saved === undefined ? undefined : lastCompletedStep(saved.completedNodeIds);
  if (resumeStep !== undefined) {
    await options.onResume?.(resumeStep);
  }
  const output = resumed
    ? await runner.resume(workflow.workflow, input, { checkpoint: saved })
    : await runner.run(workflow.workflow, input);
  // A resumed run keeps the failed attempt's record too; the last record is the attempt that finished.
  const mergeStep = [...output.steps].reverse().find((step) => step.nodeId === "merge_or_close");
  const terminal = stringField(contentOf(mergeStep?.output), "terminal");
  const error = output.status === "succeeded" ? undefined : extractError(output.output, output.steps);
  return {
    status: output.status === "succeeded" ? "succeeded" : "failed",
    resumed,
    terminal,
    error,
  };
}

/** A string field of a plain object, or undefined. Content-part arrays and scalars have none. */
function stringField(value: unknown, key: string): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "string" ? field : undefined;
}

function extractError(output: unknown, steps: readonly { readonly error?: string }[]): string {
  const failed = steps.find((step) => step.error !== undefined);
  return failed?.error ?? stringField(output, "error") ?? "workflow failed";
}
