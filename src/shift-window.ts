import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface ShiftWindow {
  readonly startedAt: number;
  readonly deadlineMs: number;
  readonly resumed: boolean;
}

interface SavedWindow {
  readonly startedAt: number;
  readonly shiftHours: number;
}

/**
 * The night's clock. The first start writes shift.json with the start time and hours; a restart reads it back, so the
 * deadline stays where the original shift put it, whatever the restart's own settings say.
 */
export async function loadShiftWindow(path: string, now: number, shiftHours: number): Promise<ShiftWindow> {
  if (existsSync(path)) {
    const saved = parseSaved(await readFile(path, "utf8"), path);
    return { startedAt: saved.startedAt, deadlineMs: saved.startedAt + saved.shiftHours * 3_600_000, resumed: true };
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify({ startedAt: now, shiftHours }, null, 2)}\n`, "utf8");
  return { startedAt: now, deadlineMs: now + shiftHours * 3_600_000, resumed: false };
}

function parseSaved(text: string, path: string): SavedWindow {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${path} is not valid JSON; fix or remove it before restarting`);
  }
  if (typeof value === "object" && value !== null) {
    const { startedAt, shiftHours } = value as Record<string, unknown>;
    if (typeof startedAt === "number" && typeof shiftHours === "number" && shiftHours > 0) {
      return { startedAt, shiftHours };
    }
  }
  throw new Error(`${path} needs a numeric startedAt and a positive shiftHours`);
}
