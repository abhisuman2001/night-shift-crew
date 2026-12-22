# Night-shift crew

Every night the crew reads the open SonarQube Cloud issues of a target repository, picks the safe ones, and has Tirion fix each one on its own branch. Each fix goes through the checks and the SonarQube quality gate on a pull request. Only a fix that passes the gate is merged. In the morning a report says what was fixed, what failed, what went wrong, and what needs a person.

## The four agents

| Agent | Role | Hands off to |
| --- | --- | --- |
| **Scout** (`src/agents/scout-agent.ts`) | Reads open Sonar issues and keeps or drops each candidate against the allowlist, the denied paths and the nightly cap. | Fixer |
| **Fixer** (Tirion, `src/tirion.ts`) | Edits one file on `nightshift/<issue key>` in the crew's own clone and commits. A diff gate rejects anything outside the one file or over the line limit. | Gatekeeper |
| **Gatekeeper** (`src/agents/gatekeeper-agent.ts`) | Runs the local checks, pushes the branch, opens a draft PR and waits for the SonarQube gate. Merges only on a pass; on a second failure it closes the PR with `needs-human`. | Reporter |
| **Reporter** (`src/reporter.ts`) | Writes `morning-report.md` and `.html` from the run log: what was fixed, what went wrong, the cost and the Sonar counts. | You |

```mermaid
flowchart LR
  S[Scout<br/>reads Sonar, keeps safe issues] -->|one issue| F[Fixer<br/>Tirion edits one file]
  F -->|commit on nightshift/key| G[Gatekeeper<br/>checks, PR, SonarQube gate]
  G -->|gate passes| M[Squash merge]
  G -->|gate fails once| F
  G -->|gate fails twice| C[Close PR + needs-human]
  M --> R[Reporter<br/>morning-report]
  C --> R
  G -->|issue skipped or failed| R
```

## Nothing merges until SonarQube passes

A pull request is merged only when its SonarQube quality gate returns a pass, and the local checks passed too. A gate failure gives the Fixer one retry with the new issues in its prompt. A second failure closes the PR and labels it `needs-human`. The crew never merges without the gate.

## Safety rules

- **Allowlist:** only the rules in `config/safe-rules.json` are fixed. Each issue must be a bug or code smell of an allowed severity.
- **Denied paths:** `.env`, `database.sqlite`, migrations, `auth/`, `node_modules/`, `dist/` and the package lock files are never edited.
- **Security issues are reported only.** Vulnerabilities, security hotspots and `jssecurity:` rules are never attempted. They appear under "Needs you" in the morning report.
- **Never pushes to `main`.** Each fix lives on its own `nightshift/<issue key>` branch, which is pushed by name without `--force`.
- **Diff gate:** one file per fix and at most `MAX_DIFF_LINES` changed lines.
- **Cap and budget:** at most `MAX_FIXES_PER_NIGHT` fixes a night and `MAX_SPEND_USD` of Tirion spend.
- **Network retries:** git and gh calls that fail on a transient network error are retried with backoff. A failure that persists is recorded as `network` and retried on the next pass.

## Real results

The crew ran unattended on the Civic_Track target. The run folders are committed:

- **Shift 2** ([`runs/2026-12-21T1513Z`](runs/2026-12-21T1513Z/morning-report.md)): 11 fixes merged, 1 failed (GitHub's TLS handshake timed out while the crew opened the pull request), 2 restarts after process kills that were resumed and merged, and the SonarQube open issues fell from 66 to 51. It ran about 7 hours.
- **Shift 1** ([`runs/2026-12-21T0624Z`](runs/2026-12-21T0624Z/morning-report.md)): the report shows a 2 h 24 m stall at the push step and an unexpected stop, both of which the reporter now detects.

## Pull-the-plug test

The test kills the crew in the middle of a fix and checks that the next start resumes it without losing or duplicating work.

```sh
npm run pull-the-plug          # crash at a random step of the second fixture issue
npm run pull-the-plug -- --hard   # SIGKILL while the next step is in flight
```

It runs the three-issue fixture shift in a child process with a fresh `runs/` folder, so it touches no real repository and calls no live API.

## Setup

1. `npm install` (Node 22 or later).
2. `cp .env.example .env`, then fill in `SONAR_TOKEN`, `SONAR_ORG`, `SONAR_PROJECT_KEY`, `GITHUB_TOKEN`, `TARGET_REPO` and `ANTHROPIC_API_KEY`. The `.env` file is gitignored; never commit real values.
3. Try it without any network or live changes:
   - `npm run shift:test`: runs the fixture shift end to end.
   - `npm run shift:dry-run`: shows what Scout would pick tonight, read-only.
4. Run a real shift with `npm run shift:night`, then rebuild its report with `npm run report -- <shift id>`.

Checks: `npm run lint`, `npm run typecheck`, `npm test`, and `npm run test:coverage`.

## Tools used

Tirion (main build tool), Omega (agent runtime), SonarQube Cloud (quality gate). Claude Code helped with planning review and setup.
