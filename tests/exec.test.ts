import { describe, expect, it } from "vitest";
import { runOrThrow, runProcess } from "../src/clients/exec.js";

describe("runProcess", () => {
  it("returns the exit code and stdout of a finished program", async () => {
    const result = await runProcess(process.execPath, ["-e", "process.stdout.write('hi'); process.exit(3)"], process.cwd());
    expect(result).toEqual({ code: 3, stdout: "hi", stderr: "" });
  });

  it("rejects when the program cannot start", async () => {
    await expect(runProcess("definitely-not-a-program-xyz", [], process.cwd())).rejects.toThrow("could not run");
  });
});

describe("runOrThrow", () => {
  it("returns stdout on zero exit", async () => {
    expect(await runOrThrow(runProcess, process.execPath, ["-e", "process.stdout.write('ok')"], process.cwd())).toBe("ok");
  });

  it("throws with the program name and stderr on non-zero exit", async () => {
    await expect(
      runOrThrow(runProcess, process.execPath, ["-e", "process.stderr.write('boom'); process.exit(2)"], process.cwd()),
    ).rejects.toThrow("exited 2: boom");
  });
});
