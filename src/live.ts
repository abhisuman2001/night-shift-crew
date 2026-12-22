import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CommandSubagentRunner, FileSubagentSessionStore, SubagentSupervisor } from "@future-agi/omega-core";
import { runProcess } from "./clients/exec.js";
import { withNetworkRetry } from "./clients/network.js";
import { GitClient, type GitIdentity } from "./clients/git.js";
import { GitHubClient } from "./clients/github.js";
import { type HttpResponse, SonarClient } from "./clients/sonar.js";
import type { CrewConfig } from "./config.js";
import { loadSafeRules, type SafeRules } from "./rules.js";
import type { SonarIssue } from "./scout.js";
import type { ShiftLog } from "./shift.js";
import type { SupervisedRunner } from "./tirion.js";
import type { IssuePorts } from "./workflow/issue-workflow.js";
import { applyTirionPermissions, tirionHome } from "./tirion-permissions.js";
import { agentProvider } from "./agents/model.js";
import { createGatekeeper, fixtureGatekeeperReply } from "./agents/gatekeeper-agent.js";
import { branchNameFor, createIssuePorts } from "./workflow/ports.js";

/** git and gh calls retry transient network failures with backoff; checks run plain. */
const runNetwork = withNetworkRetry(runProcess);

/** The crew's own clone of the target. Never the user's checkout. */
export const CLONE_DIR = join("work", "target");
/** Fixed, so a restarted crew finds and sweeps the sessions its predecessor left behind. */
export const SUPERVISOR_ID = "night-shift-crew";
export const SESSION_STORE = join("runs", "subagent-sessions.json");
export const TIRION_TIMEOUT_SECONDS = 900;
export const TIRION_MAX_MODEL_REQUESTS = 20;
const REMOTE = "origin";
const BASE = "main";
const GIT_IDENTITY: GitIdentity = { name: "night-shift-crew", email: "night-shift-crew@localhost" };
/** Civic_Track's server checks, run in server/. jest passes with no test files, so a no-test target is not a failure. */
export const CHECK_COMMANDS: readonly (readonly string[])[] = [
  ["npx", "tsc", "--noEmit"],
  ["npx", "jest", "--passWithNoTests"],
];
const CHECK_DIR = "server";

export interface LiveWorld {
  readonly projectKey: string;
  readonly rules: SafeRules;
  readonly sonar: SonarClient;
  /** Clones the target when absent and clears sessions a dead run left open. Call once before a shift. */
  readonly prepare: () => Promise<void>;
  readonly makePorts: (issue: SonarIssue) => IssuePorts;
}

export interface LiveWorldOptions {
  readonly config: CrewConfig;
  readonly runDir: string;
  readonly dryRun: boolean;
  readonly log: ShiftLog;
  readonly rulesPath?: string;
}

const httpFetch = async (url: string, headers: Readonly<Record<string, string>>): Promise<HttpResponse> => {
  const response = await fetch(url, { headers });
  return { status: response.status, headers: response.headers, json: () => response.json() };
};

function tail(text: string): string {
  return text.trim().slice(-500);
}

/** Runs one check command in the target's server folder. A non-zero exit throws with the end of its output. */
function checkRunner(cwd: string): (command: readonly string[]) => Promise<void> {
  return async (command) => {
    const [program, ...args] = command;
    if (program === undefined) {
      throw new Error("empty check command");
    }
    // npx is a .cmd shim on Windows, which execFile cannot start directly, so it runs through cmd /c there.
    const [exe, exeArgs] = process.platform === "win32" ? ["cmd", ["/c", program, ...args]] : [program, args];
    const result = await runProcess(exe, exeArgs, cwd);
    if (result.code !== 0) {
      throw new Error(`${command.join(" ")} exited ${String(result.code)}: ${tail(result.stderr || result.stdout)}`);
    }
  };
}

/** Clones the target with gh (it uses the user's gh login) when the crew's clone is absent. */
async function ensureClone(repo: string, clone: string): Promise<void> {
  if (existsSync(join(clone, ".git"))) {
    return;
  }
  const result = await runNetwork("gh", ["repo", "clone", repo, clone], process.cwd());
  if (result.code !== 0) {
    throw new Error(`gh repo clone ${repo} failed: ${tail(result.stderr)}`);
  }
}

/** The Sonar reader alone, for the read-only scout: it needs no repo, git or gh. */
export function createSonarReader(config: CrewConfig): { readonly projectKey: string; readonly sonar: SonarClient } {
  if (config.sonarToken === undefined || config.sonarProjectKey === undefined) {
    throw new Error("the scout needs SONAR_TOKEN and SONAR_PROJECT_KEY");
  }
  return {
    projectKey: config.sonarProjectKey,
    sonar: new SonarClient({ baseUrl: config.sonarUrl, token: config.sonarToken, http: httpFetch }),
  };
}

/**
 * Binds the real clients: Sonar over HTTPS, git and gh in work/target, and Tirion as a supervised command.
 * Nothing here runs until prepare() or a port is called; constructing it touches no network.
 */
export function createLiveWorld(options: LiveWorldOptions): LiveWorld {
  const { config } = options;
  if (config.sonarToken === undefined || config.sonarProjectKey === undefined || config.targetRepo === undefined) {
    throw new Error("live wiring needs SONAR_TOKEN, SONAR_PROJECT_KEY and TARGET_REPO");
  }
  const repo = config.targetRepo;
  const clone = resolve(CLONE_DIR);
  const sonar = new SonarClient({ baseUrl: config.sonarUrl, token: config.sonarToken, http: httpFetch });
  const git = new GitClient(runNetwork, clone, GIT_IDENTITY);
  const gh = new GitHubClient(runNetwork, repo, clone);
  const supervisor = new SubagentSupervisor({
    supervisorId: SUPERVISOR_ID,
    runner: new CommandSubagentRunner(),
    store: new FileSubagentSessionStore(SESSION_STORE),
  });
  const tirion: SupervisedRunner = supervisor;
  const rules = loadSafeRules(readFileSync(options.rulesPath ?? join("config", "safe-rules.json"), "utf8"));
  const runTirionDir = resolve(options.runDir, "tirion");
  const runCheck = checkRunner(join(clone, CHECK_DIR));
  return {
    projectKey: config.sonarProjectKey,
    rules,
    sonar,
    prepare: async () => {
      await ensureClone(repo, clone);
      await applyTirionPermissions(clone, tirionHome());
      mkdirSync(runTirionDir, { recursive: true });
      await supervisor.sweepStaleSessions("restarted by the crew");
    },
    makePorts: (issue) => {
      const ports = createIssuePorts({
        issue,
        git,
        gh,
        sonar,
        gatekeeper: createGatekeeper(agentProvider(config.crewModel, fixtureGatekeeperReply)),
        tirion,
        tirionRun: {
          cwd: clone,
          timeoutSeconds: TIRION_TIMEOUT_SECONDS,
          resultFile: join(runTirionDir, `${issue.key}.json`),
          maxModelRequests: TIRION_MAX_MODEL_REQUESTS,
        },
        rules,
        remote: REMOTE,
        base: BASE,
        projectKey: config.sonarProjectKey ?? "",
        checkCommands: CHECK_COMMANDS,
        runCheck,
        dryRun: options.dryRun,
        gatePolls: 60,
        gateIntervalMs: 30_000,
        sleep: (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)),
        log: options.log,
      });
      // A new issue starts from origin/main. A resumed one (its branch exists locally) keeps its own commits.
      return {
        ...ports,
        branch: async (state) => {
          if (!(await git.localBranchExists(branchNameFor(issue.key)))) {
            await git.syncTo(REMOTE, BASE);
          }
          return ports.branch(state);
        },
      };
    },
  };
}
