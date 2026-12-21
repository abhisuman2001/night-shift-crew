import { type ModelProvider, type ModelUsage, runAgent } from "@future-agi/omega-core";
import type { SonarIssue } from "../scout.js";

export type Risk = "low" | "medium" | "high";
const RISKS: readonly Risk[] = ["low", "medium", "high"];

export interface ScoutRating {
  readonly key: string;
  readonly risk: Risk;
  readonly reason: string;
  /** False drops the issue for this scan. The model cannot add an issue. */
  readonly keep: boolean;
}

export interface ScoutReview {
  /** One rating per candidate passed in, in the same order. */
  readonly ratings: readonly ScoutRating[];
  /** Token usage of the Scout's model call, when the provider reported it. */
  readonly usage?: ModelUsage | undefined;
}

/** Rates the candidates the deterministic filter let through. Never adds one. */
export type ScoutReviewer = (candidates: readonly SonarIssue[]) => Promise<ScoutReview>;

const INSTRUCTIONS = [
  "You are Scout, the first agent of a night shift that fixes safe Sonar code-smell issues in the Civic_Track repository.",
  "You get a JSON array of candidate issues that already passed the allowlist, the denied paths and the nightly cap.",
  'Reply with only a JSON array, one entry per candidate: {"key": "<issue key>", "risk": "low" | "medium" | "high", "reason": "<one line>", "keep": true | false}.',
  "Rate the risk of changing the code at that file and line. Set keep to false only to drop an issue that looks unsafe to fix.",
  "Do not invent keys and do not add issues.",
].join("\n");

/** Fallback for a candidate the model did not rate: kept at medium risk, so the guards and the gates still decide. */
function unrated(candidate: SonarIssue, reason: string): ScoutRating {
  return { key: candidate.key, risk: "medium", reason, keep: true };
}

function isRisk(value: unknown): value is Risk {
  return typeof value === "string" && (RISKS as readonly string[]).includes(value);
}

/** Matches the model's reply to the candidates. Anything malformed for one candidate leaves that candidate unrated. */
export function parseScoutReply(reply: string, candidates: readonly SonarIssue[]): ScoutRating[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(reply);
  } catch {
    return candidates.map((candidate) => unrated(candidate, "unreadable model reply"));
  }
  const entries = Array.isArray(parsed) ? parsed : [];
  const byKey = new Map<string, ScoutRating>();
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) {
      continue;
    }
    const { key, risk, reason, keep } = entry as Record<string, unknown>;
    if (typeof key !== "string" || !isRisk(risk) || typeof reason !== "string") {
      continue;
    }
    byKey.set(key, { key, risk, reason, keep: keep !== false });
  }
  return candidates.map((candidate) => byKey.get(candidate.key) ?? unrated(candidate, "no rating from the model"));
}

/** The fixture's scripted Scout: it rates every candidate low risk and keeps it. Reads the candidate list the reviewer sent. */
export function fixtureScoutReply(userText: string): string {
  const candidates = JSON.parse(userText) as { key: string }[];
  return JSON.stringify(candidates.map((candidate) => ({ key: candidate.key, risk: "low", reason: "fixture rating", keep: true })));
}

/** A reviewer backed by an Omega agent. A provider failure keeps every candidate at medium risk, with the error as the reason. */
export function createScoutReviewer(provider: ModelProvider): ScoutReviewer {
  return async (candidates) => {
    const input = JSON.stringify(
      candidates.map((issue) => ({ key: issue.key, rule: issue.rule, severity: issue.severity, file: issue.file, line: issue.line, message: issue.message })),
    );
    try {
      const result = await runAgent({ name: "Scout", instructions: INSTRUCTIONS, model: provider.id }, input, { providers: [provider] });
      const reply = typeof result.content === "string" ? result.content : "";
      return { ratings: parseScoutReply(reply, candidates), usage: result.usage };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ratings: candidates.map((candidate) => unrated(candidate, `scout model unavailable: ${message}`)) };
    }
  };
}
