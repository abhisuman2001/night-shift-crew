import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";

/** Keeps one checkpoint per issue as JSON on disk. Writes go to a temp file and are renamed into place. */
export class CheckpointStore {
  constructor(
    private readonly dir: string,
    /** Runs after each checkpoint is on disk. The crash test hook uses it to exit at a chosen step. */
    private readonly afterSave?: (key: string, checkpoint: AgentWorkflowCheckpoint) => Promise<void>,
  ) {}

  pathFor(key: string): string {
    return join(this.dir, `${key.replace(/[^A-Za-z0-9_.-]/g, "_")}.json`);
  }

  async save(key: string, checkpoint: AgentWorkflowCheckpoint): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const target = this.pathFor(key);
    const temp = `${target}.tmp`;
    await writeFile(temp, JSON.stringify(checkpoint), "utf8");
    await rename(temp, target);
    await this.afterSave?.(key, checkpoint);
  }

  /** The saved checkpoint, or undefined when none exists. A corrupt file throws rather than being skipped. */
  async load(key: string): Promise<AgentWorkflowCheckpoint | undefined> {
    try {
      return JSON.parse(await readFile(this.pathFor(key), "utf8")) as AgentWorkflowCheckpoint;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return undefined;
      }
      throw error;
    }
  }

  async remove(key: string): Promise<void> {
    await rm(this.pathFor(key), { force: true });
  }
}
