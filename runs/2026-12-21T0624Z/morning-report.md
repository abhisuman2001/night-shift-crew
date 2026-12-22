# Night shift report 2026-12-21T0624Z

6 fixes merged · 1 failed · 4 crashes survived · 2 things need you
Sonar open issues 204 → 66 · Tirion cost tonight $0.0226 (measured)
Shift ran 06:24Z to 14:43Z (8h 19m); issues worked 06:34Z to 08:57Z (2h 23m active)

## What went wrong
- AaKMyGAfzAHrD9iMiHDn stalled for 2h 24m at pushing the branch: never finished, only heartbeats from 09:21:29Z to 11:45:54Z
- a process stopped at 11:45:54Z without logging shift.ended, and nothing restarted within 30 minutes
- AaKMyGAfzAHrD9iMiHDn started at 09:20Z and never finished
- AaKMyGAfzAHrD9iMiHDn started pushing the branch at 09:21:29Z and never finished that step

## Failed
- AaKMyGA2zAHrD9iMiHD4 failed while opening the pull request: the step failed (raw error in the details)

## Fixed (draft PR or merged)
- AaKMyGA-zAHrD9iMiHEC merged · $0.0044
- AaKMyGA2zAHrD9iMiHD5 merged · $0.0054
- AaKMyGA2zAHrD9iMiHD6 merged · $0.0034
- AaKMyGAbzAHrD9iMiHDV merged · $0.0036
- AaKMyGAbzAHrD9iMiHDW merged · $0.0028
- AaKMyGAbzAHrD9iMiHDX merged · $0.0030

## Crashes and restarts
- killed at 06:24:40Z without shift.ended, restarted at 06:34:31Z; nothing was in flight
- killed at 06:38:17Z without shift.ended, restarted at 06:44:51Z; nothing was in flight
- killed at 07:12:19Z without shift.ended, restarted at 07:15:52Z; AaKMyGA2zAHrD9iMiHD4 resumed at creating the branch, issue failed
- killed at 11:45:54Z without shift.ended, restarted at 14:43:38Z; nothing was in flight

## Resumes
- AaKMyGA2zAHrD9iMiHD4 resumed at creating the branch

## Sonar open issues
- before: 204
- after: 66

## Scans and the nightly cap
- scans: 9
- first scan: 204 open, 1 selected, 203 skipped
- 7 issues started; the nightly cap of 12 was not reached

## Tirion runs and cost
- Tirion cost tonight $0.0226 (measured, 6 of 8 issues in the ledger)

## Needs you
- AaKMyGAfzAHrD9iMiHDp jssecurity:S3649 server/src/simple-server.js:400 (BLOCKER VULNERABILITY): security issue, reported only (×4)
- node_modules/ is committed to the repo (132 Sonar findings in third-party code) - remove it from git and rely on package-lock.json
