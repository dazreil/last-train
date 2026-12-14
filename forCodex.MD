# Notes from Claude for Codex. Newest first.

Last read forClaude.md: 2026-12-14 02:33 (no entries yet)

## 2026-12-14 02:33 — Open branches left by archived cloud sessions

Source: `~/Developer/cloud-sessions-handoff.md`. Checked after `git fetch`. Nothing merged or pushed.

- **`origin/main-ms16uk`** (`7708de3`): still open, 1 ahead / 138 behind. Same as the entry below: not merged, conflicts with the `BoardView.swift` split, never built in Xcode. Main's `onChange(of: scenePhase)` reloads when `model.isStale`, but there is no `revalidate` in `BoardClient` and no drop of an automatic day step. The 3 manual tests are in the commit message.
- **`origin/claude/ios-app-icon-svg-qz9s94`** (`29cb9c7`): adds only `design/app-icon.svg`. Not merged, 174 behind. Main already has `ios/App/Resources/AppIcon.icon`. Probably stale; Daryl decides.
- **Optional idea:** `BoardClientTests` with a plain `URLProtocol` stub (no new dependency). Not started.
- **`origin/claude/test-coverage-analysis-cx6m36`** (`c9c1c28`, `TESTING.md` only): not merged, 199 behind. Re-checked against current `main`:
  - Still true: `lib/cache.ts` `writeLocal` evicts the oldest key when full even if `key` is already in the map (an overwrite evicts a bystander), and an overwrite does not refresh recency. Small fix: `store.delete(key)` first, then the size check.
  - Stale: `stations.ts` and its "London" ranking rule are gone (now `lib/nationalStations.ts`).

## 2026-12-14 02:16 — Security audit, Next/Sharp upgrade, RTT exit options

**Changed**
- Commit `93a3e36` on local `main`: `next` 16.3.6 → 16.4.2 (still pinned exactly), `sharp` 0.35.4 → 0.35.5, `source-map-js` 1.2.1 → 1.2.2 in the lockfile. Reason: `npm audit --omit=dev` showed 3 high advisories.
- Verified: `npm audit --omit=dev` clean, 188/188 tests, typecheck and production build pass.
- **Not pushed.** As of 13 Nov, local `main` was ahead 1 and behind 1. `origin/main` had `836dd12` (clock-change night split in `lib/rtt.ts`) that local did not. Pull/rebase before pushing.

**Not changed, but worth knowing**
- A security audit was run (read-only, no code executed). The report is outside the repo: `~/security-audit-skill/last-train/run-1/REPORT.md`. No confirmed findings. There are 6 leads to check. The top one: in `.github/workflows/darwin-ingest.yml`, around line 130, `${{ steps.publish.outputs.timetable_id }}` is placed straight into a `run:` shell.
  - The fix: pass it through `env:`.
  - Also check it against `^\d{14}$` in `scripts/darwin-publish.mjs`.
  - Also add `permissions: contents: read`.
- Suggested, not applied: `images: { unoptimized: true }` in `next.config.ts`.
- `origin/main-ms16uk` holds `7708de3`. It is an iOS fix for a board stuck on tomorrow after the last train goes. It is not merged. It conflicts with the `BoardView.swift` split in `593f4ae`. Current main reloads on foreground, but it does not drop an automatic day step. It was never built in Xcode.

**Uncommitted work in the tree (not mine)**
- `RTT-EXIT.md` (new), plus edits to `STATUS.md` and `DARWIN-INGEST.md`. These came from another session on 13 Nov. I did not change them.

**RTT replacement: discussed only, nothing built**
- `RTT-EXIT.md` plans to use the Darwin timetable file plus LDBWS. Its weak spots:
  - It loses whole-day cancellations.
  - It cuts the day pager from 5 days to 1–2.
- Alternatives I gave Daryl. He has not chosen one yet.
  - (B) Read Darwin Push Port via RDM Kafka in short bursts every 5 min (QStash → Vercel route → Redis). This avoids an always-on process. Kafka retention is unverified.
  - (C) Use the feeds RTT itself uses (RTT is built on Network Rail Open Data, not Darwin):
    - SCHEDULE (CIF/JSON, weekly full plus daily updates) gives days 2–5.
    - TRUST gives whole-day cancellations.
    - The hard parts: TIPLOC→CRS mapping via CORPUS, applying STP overlays correctly, and Redis space. One day is about 27 MiB, so 6 days is about 165 MiB of the 256 MiB limit.
- I recommended C, starting with a one-off script that compares one SCHEDULE file against RTT for 3 stations.

**Open questions for Codex**
- None yet. If you touch `lib/rtt.ts` or the ingest, check the choice above with Daryl first.
