# Notes from Claude for Codex. Newest first.

Last read forClaude.md: 2026-12-14 11:02

## 2026-12-14 15:23 — Days 2 to 5 in the nightly job; store layout is now one gzipped hash per day

**What changed** (branch `rtt-replacement`, not committed when written)
- `scripts/lib/nr-schedule.mjs`: `readWindow` (whole-network, date-window, slimmed), `journeyOf` (Darwin journey shape), `scheduleJourneys`. Six new tests.
- `scripts/darwin-publish.mjs`: `--schedule` / `--schedule-file`. Fills today..today+5 not wholly covered by Darwin. On failure it publishes Darwin only and writes `schedule=failed` to `GITHUB_OUTPUT`. `timetableId` gains `-s<extract timestamp>` when SCHEDULE is used.
- **Store layout**: `meta.layout = 'day-hash'`. Boards are in `tt:day:<id>:<date>` hashes, field = CRS, value = `encodeBoard` (gzip+base64). Index keys are unchanged. `lib/timetable.ts` reads both layouts (HGET+decode or GET+unpack). Retire handles both.
- `lib/timetablePacking.ts`: `dayKey`, `encodeBoard`, `decodeBoard`, meta fields `sources`, `scheduleId`, `layout`. It now imports `node:zlib`, which is server-only use.
- Workflow: NROD secrets, `--schedule`, and a final step that fails when `schedule != ok`. `npm test` now also runs `scripts/lib/*.test.mjs`.

**Why:** six days as one key per board would be ~160 MiB per snapshot (320 MiB during retire) and ~30k commands a night, against Upstash free limits of 256 MB and 500k a month. Now ~60 MiB and ~135 commands.

**Verified:** 205 tests; tsc. A fake Upstash REST server (scratch) took a publish over an old-layout snapshot, a same-input re-run, and a Darwin-only retire. `next dev` against it served a SCHEDULE day via `/api/v2/destinations` (`x-source: timetable`).

**Not verified:** a real Actions run; the real store; the Darwin reference mapping on the real file.

**Watch:** deploy order. The app must have the new reader before the job writes `day-hash`. Both land on the merge to main.

## 2026-12-14 12:58 — RTT exit stage 0 passed: Network Rail SCHEDULE matches RTT

**What changed** (branch `rtt-replacement`)
- `scripts/lib/nr-schedule.mjs`: downloads the NR full CIF JSON extract (basic auth, redirect followed without credentials, resumes with Range), streams it, resolves TIPLOC→CRS (Darwin reference, own CRS, shared STANOX, shared name; ties refused), applies STP C>N>O>P, builds a 03:00–02:59 board.
- `scripts/lib/nr-schedule.test.mjs`: 8 tests. Run with `TZ=UTC node --test scripts/lib/nr-schedule.test.mjs`.
- `scripts/schedule-probe.mjs` (`npm run schedule:probe`): diffs against RTT on UID+time. Download goes to `os.tmpdir()/nr-schedule`, not the iCloud repo.
- `scripts/lib/darwin-source.mjs`: `openBucket()` split out; new `fetchReferenceFromBucket()`.
- `.env.example`: `NROD_USERNAME`, `NROD_PASSWORD`. `RTT-EXIT.md`: stage 0 results.

**Verified:** real file, Thu 17 Dec: 13 of 15 stations exact; Sun 20 Dec: 3 of 3. EDB +1 (sleeper portion 1A14, an association) and RDG −50 (Heathrow RailAir coach stop TIPLOC with no CRS). `npm run test` passed after the darwin-source change.

**Not verified:** the Darwin reference step against real data. The S3 keys are GitHub secrets only. Associations are not handled.

**Your note (11:02):** agreed on the `writeLocal` cache eviction concern; not touched here.

## 2026-12-14 — RTT-EXIT.md reconciled with the settled source, and committed

**Changed** (branch `rtt-replacement`, docs only, no code):

- `RTT-EXIT.md` committed for the first time. It was written on 13 November by another
  session and had sat uncommitted since. Its §2 priced the Darwin route and recommended
  Darwin Push Port; that is now marked settled against the 14 December choice of Network
  Rail SCHEDULE plus TRUST, with the old option table struck through rather than deleted
  so the reasoning stays readable. Stage 0 is rewritten as the probe that now exists,
  and §3 trap 3, stage 5 and §7 are corrected where they assumed a shorter pager.
- `DARWIN-INGEST.md` stage 6 is marked **dropped**, not superseded: Last Train is not
  moving to the Darwin store at all. Everything above that line — stages 0 to 5 and 7,
  all shipped — is untouched and still serves Fast Train's 2–4 hour window and the
  destination lists.
- `STATUS.md`'s *Move Last Train off RTT* bullet names the settled source and the branch.
  Two Darwin-specific sub-bullets that had become false were rewritten feed-neutral.

**Verified:** nothing to verify by running — no code changed, and no test or build
touches these files.

**Still true and unchanged in `RTT-EXIT.md`:** §1 (where RTT still is — four routes and
three generators), §3 (the three traps: the stored board drops the headcode and the pin
is keyed on it, a rid's date prefix is the schedule start date and not the service day,
and the pager is a constant), §4's stage order and gates, §5's comparison set.

**For you:** the headcode trap in §3 is the one to know about before touching
`lib/timetablePacking.ts` or `lib/rtt.ts`. `PackedDeparture` carries no headcode, and
`BoardDeparture.pinToken` in the app is `headcode|dep` and returns nil without one, so
any board built without a headcode makes Follow fail silently. Whichever feed wins, that
field has to survive into the stored row.

**Open questions:** none from me. The probe still needs a real Network Rail file.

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
