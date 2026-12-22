import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runOrThrow, runProcess, timeoutFor, windowsTool } from "../src/clients/exec.js";

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function eventually(check: () => boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return check();
}

describe("timeouts and non-interactive env", () => {
  it("gives git and gh 120 s and every other command 600 s", () => {
    expect(timeoutFor("git")).toBe(120_000);
    expect(timeoutFor("gh")).toBe(120_000);
    expect(timeoutFor("cmd")).toBe(600_000);
  });

  it("kills a program that outlives its timeout, together with the children it started", async () => {
    const pidFile = join(tmpdir(), `nightshift-exec-${String(process.pid)}-${String(Date.now())}.pid`);
    const script = `const {spawn}=require('child_process');const fs=require('fs');const g=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync(${JSON.stringify(pidFile)},String(g.pid));setInterval(()=>{},1000);`;
    try {
      await expect(runProcess(process.execPath, ["-e", script], process.cwd(), { timeoutMs: 3000 })).rejects.toThrow("timed out after");
      const grandchild = Number(readFileSync(pidFile, "utf8"));
      expect(await eventually(() => !alive(grandchild), 5000)).toBe(true);
    } finally {
      rmSync(pidFile, { force: true });
    }
  }, 20_000);

  it("points git at the gh credential helper through the environment", async () => {
    const result = await runProcess(process.execPath, ["-e", "process.stdout.write(process.env.GIT_CONFIG_VALUE_1)"], process.cwd());
    expect(result.stdout).toBe("!gh auth git-credential");
  });

  it("sets the non-interactive variables so no credential prompt can open", async () => {
    const result = await runProcess(process.execPath, ["-e", "process.stdout.write(process.env.GIT_TERMINAL_PROMPT + ',' + process.env.GH_PROMPT_DISABLED)"], process.cwd());
    expect(result.stdout).toBe("0,1");
  });
});

describe("windowsTool", () => {
  it("builds system tool paths under SystemRoot, falling back to C:\\Windows", () => {
    expect(windowsTool("System32\\taskkill.exe", { SystemRoot: "D:\\WinRoot" })).toBe("D:\\WinRoot\\System32\\taskkill.exe");
    expect(windowsTool("System32\\taskkill.exe", {})).toBe("C:\\Windows\\System32\\taskkill.exe");
    expect(windowsTool("System32\\taskkill.exe", { SystemRoot: "" })).toBe("C:\\Windows\\System32\\taskkill.exe");
  });
});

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
