import { mkdtemp, readFile, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyTirionPermissions, PROTECTED_PATTERNS, permissionSettingsToml, workspaceDirFor } from "../src/tirion-permissions.js";

const CLONE = "F:\\Hackathons\\Night-shift-hackathon\\work\\target";

const REGISTRY = [
  "schema_version = 1",
  "",
  "[[workspaces]]",
  'id = "197c260a30ce8da30984a12a82e3a8e0"',
  'label = "tirion"',
  "[[workspaces.paths]]",
  "display = '\\\\?\\C:\\Users\\me\\AppData\\Local\\Programs\\tirion'",
  "",
  "[[workspaces]]",
  'id = "4197566686050a8c06945bf6a3264e07"',
  'label = "target"',
  "[[workspaces.paths]]",
  "display = '\\\\?\\F:\\Hackathons\\Night-shift-hackathon\\work\\target'",
  "",
].join("\n");

/** Turns a deny pattern into a regex: a double star crosses folders, a single star does not, and a leading double-star folder may be absent. */
function globToRegExp(pattern: string): RegExp {
  const body = pattern
    .split("**/")
    .map((part) => part.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\uE000").replace(/\*/g, "[^/]*").replace(/\uE000/g, ".*"))
    .join("(?:.*/)?");
  return new RegExp(`^${body}$`);
}

function matchesAnyDeny(path: string): boolean {
  return PROTECTED_PATTERNS.some((pattern) => globToRegExp(pattern).test(path));
}

describe("permissionSettingsToml", () => {
  it("allows edits and reads in the clone and denies edits and reads of protected paths", () => {
    const toml = permissionSettingsToml();
    expect(toml).toContain('allow = ["Edit(**)", "Read(**)"]');
    for (const pattern of PROTECTED_PATTERNS) {
      expect(toml).toContain(`"Edit(${pattern})"`);
      expect(toml).toContain(`"Read(${pattern})"`);
    }
  });

  it("denies every shell command outright rather than asking", () => {
    const toml = permissionSettingsToml();
    expect(toml).toContain('deny = ["Bash(*)", ');
    expect(toml).not.toContain('ask = ["Bash');
  });

  it("refuses protected paths and still allows ordinary source", () => {
    for (const path of [".env", ".env.local", "server/.env", "server/database.sqlite", "server/src/migrations/001.ts", "server/src/auth/login.ts", "client/node_modules/x/index.js", "server/dist/app.js", "package.json", "client/package-lock.json"]) {
      expect(matchesAnyDeny(path), path).toBe(true);
    }
    for (const path of ["client/src/pages/Home.tsx", "server/src/routes/users.ts"]) {
      expect(matchesAnyDeny(path), path).toBe(false);
    }
  });
});

describe("workspaceDirFor", () => {
  it("finds the clone's workspace folder from Tirion's registry", () => {
    expect(workspaceDirFor(REGISTRY, CLONE)).toBe("target-4197566686050a8c06945bf6a3264e07");
  });

  it("throws when Tirion has never registered the clone", () => {
    expect(() => workspaceDirFor(REGISTRY, "F:\\elsewhere")).toThrow(/no workspace/);
  });
});

describe("workspaceDirFor edge cases", () => {
  it("slugs a label with leading and trailing dashes and matches a display path with trailing backslashes", () => {
    const registry = [
      "[[workspaces]]",
      'id = "abc123"',
      'label = "-- My Work! --"',
      "[[workspaces.paths]]",
      "display = '\\\\?\\F:\\Hackathons\\Night-shift-hackathon\\work\\target\\\\'",
    ].join("\n");
    expect(workspaceDirFor(registry, CLONE)).toBe("my-work-abc123");
  });
});

describe("applyTirionPermissions", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "tirion-home-"));
    await mkdir(join(home, "workspaces"), { recursive: true });
    await writeFile(join(home, "workspaces", "registry.toml"), REGISTRY, "utf8");
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("writes the Local settings into the clone's workspace folder", async () => {
    const path = await applyTirionPermissions(CLONE, home);
    expect(path).toBe(join(home, "workspaces", "target-4197566686050a8c06945bf6a3264e07", "config", "local-settings.toml"));
    expect(await readFile(path, "utf8")).toBe(permissionSettingsToml());
  });
});
