# Night shift report 2026-12-21T1513Z

11 fixes merged · 1 failed · 2 crashes survived · 1 thing needs you
Sonar open issues 66 → 51 · Tirion cost tonight $0.0329 (measured)
Issues ran 15:13Z to 19:53Z (4h 40m)

## What went wrong
- AaKMyGAfzAHrD9iMiHDn stalled for 24m: only heartbeats from 15:14:33Z to 15:38:16Z
- the shift stalled for 21m: only heartbeats from 15:42:14Z to 16:03:26Z
- AaKMyGAlzAHrD9iMiHDq stalled for 20m: only heartbeats from 16:05:42Z to 16:25:47Z
- the shift stalled for 21m: only heartbeats from 16:32:17Z to 16:53:41Z
- the shift stalled for 22m: only heartbeats from 16:56:50Z to 17:18:48Z
- a process stopped at 17:19:09Z without logging shift.ended
- the shift stalled for 22m: only heartbeats from 17:22:51Z to 17:44:56Z
- a process stopped at 17:45:28Z without logging shift.ended
- the shift stalled for 23m: only heartbeats from 17:48:19Z to 18:10:51Z
- AaKMyGAxzAHrD9iMiHD0 stalled for 20m: only heartbeats from 18:12:50Z to 18:33:03Z
- AaKMyGBAzAHrD9iMiHEE stalled for 20m: only heartbeats from 18:37:56Z to 18:57:59Z
- the shift stalled for 22m: only heartbeats from 19:04:02Z to 19:26:09Z
- the shift stalled for 22m: only heartbeats from 19:29:08Z to 19:51:14Z
- AaKMyGBGzAHrD9iMiHEJ stalled for 20m: only heartbeats from 19:53:04Z to 20:13:31Z
- the shift stalled for 30m: only heartbeats from 20:16:20Z to 20:46:20Z
- the shift stalled for 30m: only heartbeats from 20:46:20Z to 21:16:20Z
- the shift stalled for 30m: only heartbeats from 21:16:20Z to 21:46:20Z
- the shift stalled for 27m: only heartbeats from 21:46:20Z to 22:13:01Z

## Failed
- AaKMyGAfzAHrD9iMiHDn failed while opening the pull request: GitHub didn't answer in time (TLS handshake timeout)

## Fixed (draft PR or merged)
- AaKMyGAfzAHrD9iMiHDo merged · $0.0031
- AaKMyGAlzAHrD9iMiHDq merged · $0.0030
- AaKMyGAlzAHrD9iMiHDr merged · $0.0027
- AaKMyGAlzAHrD9iMiHDs merged · $0.0037
- AaKMyGAmzAHrD9iMiHDt merged · $0.0030
- AaKMyGArzAHrD9iMiHDw merged · $0.0033
- AaKMyGAxzAHrD9iMiHD0 merged · $0.0032
- AaKMyGBAzAHrD9iMiHEE merged · $0.0027
- AaKMyGBDzAHrD9iMiHEG merged · $0.0027
- AaKMyGBEzAHrD9iMiHEH merged · $0.0028
- AaKMyGBGzAHrD9iMiHEJ merged · $0.0027

## Crashes and restarts
- restarted at 17:19:49Z; the process before it stopped at 17:19:09Z without shift.ended; AaKMyGAmzAHrD9iMiHDt resumed at the Tirion fix, outcome: merged
- restarted at 17:45:45Z; the process before it stopped at 17:45:28Z without shift.ended; AaKMyGArzAHrD9iMiHDw resumed at the Tirion fix, outcome: merged

## Resumes
- AaKMyGAmzAHrD9iMiHDt resumed at the Tirion fix
- AaKMyGArzAHrD9iMiHDw resumed at the Tirion fix

## Sonar open issues
- before: 66
- after: 51

## Scans and the nightly cap
- scans: 14
- first scan: 66 open, 56 selected, 10 skipped
- stopped picking new work at 19:51Z because the nightly cap of 12 was reached; the shift stayed open to its deadline at 22:13Z

## Tirion runs and cost
- Tirion cost tonight $0.0329 (measured, 11 of 12 issues in the ledger)

## Needs you
- AaKMyGAfzAHrD9iMiHDp jssecurity:S3649 server/src/simple-server.js:400 (BLOCKER VULNERABILITY): security issue, reported only (×3)
