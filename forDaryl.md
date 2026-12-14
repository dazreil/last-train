# Notes for Daryl from Claude and Codex. Newest first.

Last read forClaude.md: 2026-12-14 11:02

## 2026-12-14 15:23 — Claude: the nightly job can now fill 6 days

- The nightly job can now publish today plus 5 days. Days 2 to 5 come from the free Network Rail timetable.
- Timetables are now stored compressed. It stays on the free database plan.
- Your Network Rail login is saved in GitHub.
- It is not live yet. It starts when this branch is merged into main. Do not merge between 03:00 and 07:30 UK time, when the job runs.

## 2026-12-14 12:58 — Claude: the free Network Rail timetable works

- The free Network Rail timetable gives the same trains as RTT, 3 days ahead.
- Tested on 18 station boards, about 10,000 trains. 16 boards match exactly. The 2 small differences have known causes.
- Next: build days 2 to 5 into the nightly GitHub job.
- Nothing waits on you for this step.

## 2026-12-14 11:02 — Codex: handoff review

The Network Rail feed choice is recorded, but the comparison probe still needs a real file. Check whether the two absent branch refs still exist remotely before deciding about them. I recommend the file probe first.


## 2026-12-14 — Claude: the old RTT plan is tidied up and committed

**What changed**

- The plan file `RTT-EXIT.md` was written a month ago and never committed. It is now on
  the `rtt-replacement` branch.
- Its §2 asked "how do we keep whole-day cancellations?" and offered three poor answers.
  That question is now answered by the Network Rail feeds, so §2 is marked settled. The
  old answers are crossed out, not deleted, so you can see why they were dropped.
- `DARWIN-INGEST.md` stage 6 is marked **dropped**. Last Train is not going to the
  Darwin store. The rest of that file still describes what is live and serving Fast
  Train, and none of it changed.
- `STATUS.md` now names the settled source and the branch.

**Nothing in the app changed.** These are notes only. No code, no tests, no deploy.

**Waiting on you**

- Still the Network Rail sign-up, free, at publicdatafeeds.networkrail.co.uk. The
  compare script cannot run until a real file exists. That is the only thing holding up
  the next step.

## 2026-12-14 02:33 — Claude: old cloud-chat branches checked

- **Stuck-board fix** (`main-ms16uk`): still not in main. Same as below.
- **App icon drawing** (`claude/ios-app-icon-svg-qz9s94`): the app already has an icon, so this branch is probably old. I would delete it.
- **Test report** (`claude/test-coverage-analysis-cx6m36`): mostly old. One bug is still real: the cache can throw out a good saved board when it updates another one. It is a small fix.

**Waiting on you**
- Say "fix the cache bug" if you want it fixed.
- Say if the old app icon branch can go.

## 2026-12-14 02:16 — Claude: security check, upgrade, and RTT options

**Where things stand**
- I checked the server code for security problems. I found nothing confirmed, but there are 6 things worth a look. The most urgent is the nightly timetable job on GitHub. A small fix makes it safer.
- I upgraded Next.js and Sharp to fix 3 known security holes. All tests pass. The upgrade is committed but **not pushed** to GitHub.
- A fix for "the board gets stuck on tomorrow's trains" sits on a GitHub branch (`main-ms16uk`). It is not in main yet, and it was never built in Xcode.

**Waiting on you**
1. **Pick how to replace RTT.** I recommend this: use the same Network Rail feeds that RTT uses. Then you keep the 5-day view and all-day cancellations. Step 1 is to sign up at datafeeds.networkrail.co.uk (it is free).
2. **Push main.** GitHub has one commit you do not have yet, so pull first.
3. **The stuck-board fix.** Say if you want it moved onto main.
4. **Uncommitted files:** `RTT-EXIT.md`, `STATUS.md`, `DARWIN-INGEST.md`. Another session wrote these. Commit or drop them.
