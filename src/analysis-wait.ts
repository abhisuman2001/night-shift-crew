export interface AnalysisSource {
  latestAnalysisDate(projectKey: string): Promise<string | undefined>;
}

export interface AnalysisWait {
  readonly timeoutMs: number;
  readonly pollMs: number;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

/** Sonar writes offsets as +0000; Date.parse wants +00:00. */
export function parseSonarDate(text: string): number {
  return Date.parse(text.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
}

/**
 * Polls until the project's newest analysis is dated after sinceMs, so the next scan sees the merged code's numbers.
 * Returns false when the timeout passes first; the shift then carries on rather than waiting forever.
 */
export async function awaitMainAnalysis(source: AnalysisSource, projectKey: string, sinceMs: number, wait: AnalysisWait): Promise<boolean> {
  const giveUpAt = wait.now() + wait.timeoutMs;
  for (;;) {
    const date = await source.latestAnalysisDate(projectKey);
    if (date !== undefined && parseSonarDate(date) > sinceMs) {
      return true;
    }
    if (wait.now() >= giveUpAt) {
      return false;
    }
    await wait.sleep(wait.pollMs);
  }
}
