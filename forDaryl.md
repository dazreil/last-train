# Notes for Daryl from Claude and Codex. Newest first.

Last read forClaude.md: 2026-12-14 02:16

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
