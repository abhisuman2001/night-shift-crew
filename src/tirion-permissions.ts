import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { trimEdges, trimTrailing } from "./trim.js";

/**
 * Paths the Fixer may never edit or read, even inside the clone. The diff gate is the real control; this keeps the
 * Fixer from touching them at all. Patterns are relative to the clone, which is Tirion's workspace root.
 */
export const PROTECTED_PATTERNS: readonly string[] = [
  ".env*",
  "**/.env*",
  "**/database.sqlite",
  "**/migrations/**",
  "**/auth/**",
  "**/node_modules/**",
  "**/dist/**",
  "**/package.json",
  "**/package-lock.json",
];

/**
 * Edit and read everything in the clone, deny the protected paths, and deny every shell command: the Fixer edits only,
 * and the crew's Gatekeeper runs the checks. A refused command then answers the call instead of failing the run.
 */
export function permissionSettingsToml(): string {
  const allow = ["Edit(**)", "Read(**)"];
  const deny = ["Bash(*)", ...PROTECTED_PATTERNS.flatMap((pattern) => [`Edit(${pattern})`, `Read(${pattern})`])];
  return [
    "# Written by the night-shift crew for its own clone (work/target). Not part of Civic_Track.",
    "[permissions]",
    `allow = [${allow.map(quote).join(", ")}]`,
    `deny = [${deny.map(quote).join(", ")}]`,
    "",
  ].join("\n");
}

function quote(value: string): string {
  return `"${value}"`;
}

/** Tirion's home: TIRION_HOME when set, else the platform default (%LOCALAPPDATA%\Tirion on Windows, ~/.tirion elsewhere). */
export function tirionHome(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (env.TIRION_HOME !== undefined && env.TIRION_HOME !== "") {
    return env.TIRION_HOME;
  }
  if (platform === "win32") {
    return join(env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Tirion");
  }
  return join(homedir(), ".tirion");
}

function normalizePath(path: string): string {
  return trimTrailing(path.replace(/^\\\\\?\\/, "").replace(/\\/g, "/"), "/").toLowerCase();
}

/**
 * Finds the workspace folder name Tirion gave the clone, from its registry. Each workspace folder is `<label>-<id>`
 * with the label slugged. Throws when the clone has never run under Tirion, since its folder does not exist yet.
 */
export function workspaceDirFor(registry: string, clone: string): string {
  const wanted = normalizePath(resolve(clone));
  for (const block of registry.split(/^\[\[workspaces\]\]$/m).slice(1)) {
    const displays = [...block.matchAll(/display = '([^']*)'/g)].map((match) => normalizePath(match[1] ?? ""));
    const id = /^id = "([^"]+)"/m.exec(block)?.[1];
    const label = /^label = "([^"]+)"/m.exec(block)?.[1];
    if (id !== undefined && label !== undefined && displays.includes(wanted)) {
      const slug = trimEdges(label.toLowerCase().replace(/[^a-z0-9]+/g, "-"), "-");
      return `${slug}-${id}`;
    }
  }
  throw new Error(`Tirion has no workspace for ${clone} yet; run tirion once in that folder, then start the shift again`);
}

/** Writes the clone's Local settings with the Fixer's permissions. Returns the file it wrote. */
export async function applyTirionPermissions(clone: string, home: string): Promise<string> {
  const registry = await readFile(join(home, "workspaces", "registry.toml"), "utf8");
  const path = join(home, "workspaces", workspaceDirFor(registry, clone), "config", "local-settings.toml");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, permissionSettingsToml(), "utf8");
  return path;
}
