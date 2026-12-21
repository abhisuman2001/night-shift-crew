import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadShiftWindow } from "../src/shift-window.js";

const HOUR = 3_600_000;

describe("loadShiftWindow", () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "shift-window-"));
    path = join(dir, "shift.json");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("starts the clock on the first start and saves it", async () => {
    const window = await loadShiftWindow(path, 1000, 7);
    expect(window).toEqual({ startedAt: 1000, deadlineMs: 1000 + 7 * HOUR, resumed: false });
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ startedAt: 1000, shiftHours: 7 });
  });

  it("keeps the original deadline on a restart, even with other hours set", async () => {
    await loadShiftWindow(path, 1000, 7);
    const restarted = await loadShiftWindow(path, 1000 + 2 * HOUR, 12);
    expect(restarted).toEqual({ startedAt: 1000, deadlineMs: 1000 + 7 * HOUR, resumed: true });
  });

  it("refuses a corrupt shift file rather than starting a new clock", async () => {
    await writeFile(path, "{not json", "utf8");
    await expect(loadShiftWindow(path, 0, 7)).rejects.toThrow("not valid JSON");
  });

  it("refuses a shift file without numeric fields", async () => {
    await writeFile(path, JSON.stringify({ startedAt: "x", shiftHours: 7 }), "utf8");
    await expect(loadShiftWindow(path, 0, 7)).rejects.toThrow("numeric startedAt");
  });
});
