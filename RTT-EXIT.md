# Leaving Realtime Trains

**Status:** plan. Written 13 November 2026. **§2 is settled and the source has changed
— see the note below. §§1 and 3 to 7 still stand.** Work is under way on branch
`rtt-replacement`. **Stage 0 passed on 14 December 2026.**

Remove Realtime Trains from the repo. The prize is the £29 a month and a quota nobody
can drain.

This was written as "replace RTT with the two Darwin sources the app already holds" —
the **timetable snapshot** published nightly (`DARWIN-INGEST.md`) for the schedule, and
**LDBWS** for what is actually happening — finishing `DARWIN-INGEST.md` stage 6 and
going past it to the last RTT call.

**That is no longer the source.** §2 priced the Darwin route and found it costs
whole-day cancellations and most of the day pager. A later session asked the question
this document did not: *where does RTT itself get its data?* The answer is Network Rail
Open Data, not Darwin, and the same feeds are free to us. See §2.

What survives unchanged is everything that is about **this repo** rather than about the
feed: where RTT still is (§1), the three traps in the code (§3), the stage order and its
gates (§4), and how it is proved (§5). A schedule is a schedule whichever file it
arrives in.

---

## 1. Where RTT still is

Four routes and three generators. Nothing else imports it.

| What uses it | Today | Replacement |
|---|---|---|
| Last Train, whole service day | `locationLineUp`, one or two per station-day | one board read from the snapshot |
| Last Train, chosen destination | a filtered line-up per destination | the onward calls already on the board |
| Last Train, waypoint placement | a filtered line-up per waypoint | the same onward calls |
| Last Train, journey minutes | `serviceDetail` ×4 on the rows shown | the same onward calls |
| Last Train, live times | already LDBWS (`lib/liveOverlay.ts`) | unchanged |
| Fast Train, fallback when LDBWS is down | `locationLineUp` + a pattern per train | the snapshot |
| Destination list, fallback | `locationLineUp` + patterns | the snapshot, which is already the primary |
| Service sheet, Last Train taps | `serviceDetail` by RTT id | the stored board, by run identifier |
| `data/national.json` | RTT `/data/stops` and `/data/locations_ungrouped` | the Darwin reference file, plus NaPTAN for coordinates as now |
| `data/adjacency.json` | about a thousand RTT line-ups and patterns | the snapshot, offline |

The whole-day board is the only expensive one. Everything else is a fallback, a tap, or
a generator that runs twice a year.

---

## 2. The one real loss, and it lands on the last train

**RTT marks a cancellation for the whole service day. LDBWS only sees two hours.**

`lib/journeys.ts` drops a departure whose `isCancelled` is true, and an RTT line-up
carries that flag for every train on the day. So at 20:00 the board already knows the
00:42 has been cancelled.

The snapshot cannot know. It is Darwin's 02:05 file, and §6 of `DARWIN-INGEST.md`
accepts a cancellation made after generation as a known gap — which was fair while the
gap only touched Fast Train's 2–4 hour window, where the app is answering a schedule
question. It is not fair for Last Train. Last Train's whole subject is one departure,
usually several hours away, and showing a cancelled one in red is the worst answer the
app can give.

Measured against the live store on 13 November 2026: the published snapshot held 3,345
cancellation flags as of 02:05. Cancellations decided during the day are not in that
number, and nothing in the app would find them past 22:42 on a 00:42 train.

Three ways out were offered here, and all three were wrong, because all three took the
Darwin file as the only alternative to RTT.

| | What it costs | What it leaves |
|---|---|---|
| ~~**A. Accept it**~~ | nothing | a cancelled last train shown as running until it is two hours away |
| ~~**B. Darwin Push Port**~~ | a new always-on consumer and a live store | the whole day covered, same as RTT |
| ~~**C. Keep RTT for this one thing**~~ | the £29 stays | nothing lost, nothing saved |

### Settled, 14 December 2026: go where RTT goes

**RTT is built on Network Rail Open Data, not on Darwin.** So the feeds behind the thing
being removed are available to us, free, from
`publicdatafeeds.networkrail.co.uk`:

- **SCHEDULE** — the CIF timetable, a weekly full file plus daily updates. It reaches
  days two to five, which is what §3 trap 3 says the Darwin file cannot.
- **TRUST** — train movements and cancellations, for the whole service day. That is the
  loss this section was written about, closed exactly.

This beats every option in the table above. It keeps the five-day pager and it keeps
whole-day cancellations, so nothing on screen gets worse when RTT goes.

**What it costs instead.** This is the work the Darwin route was avoiding, and the
reason `IOS.md` §2 rejected CIF in the first place — honestly, at the time:

- STP overlays have to be applied by hand. A day's running schedule is the permanent
  one, amended or cancelled by short-term changes. The Darwin file arrives
  pre-assembled; this one does not.
- TIPLOC to CRS needs CORPUS, a third feed.
- Short-notice trains come from VSTP, a fourth. Expect trains RTT has and a SCHEDULE
  file does not, and do not read that as a parsing fault.
- Space. One service day is about 27 MiB packed, so six days is about 165 MiB of a
  256 MiB store. It fits, with less room than two days did.

**Proved against a real file, 14 December 2026.** See stage 0 in §4 for the numbers.
Fourteen of fifteen weekday boards and all three Sunday boards match RTT train for
train.

CORPUS is **not** needed. The CIF file's own TIPLOC records carry CRS codes, and the
Darwin reference file fills the TIPLOCs that do not (see stage 0).

---

## 3. Three traps found while reading the code

**1. The stored board has no headcode, and the pin is keyed on it.**
`PackedDeparture` in `lib/timetablePacking.ts` carries `rid`, `toc`, `origin`,
`platform`, flags, destination and onward calls. It does not carry the headcode.
`BoardDeparture.pinToken` in the iOS app is `"\(headcode)|\(dep)"` and returns `nil`
without one, and `setPin(nil, …)` *unpins*. So moving Last Train to the snapshot would
make Follow silently stop working — the tap would register, the widget would never
follow anything, and nothing would fail.

The fix is cheap and must come first: `scripts/lib/darwin-parse.mjs` already reads
`trainId`, so the headcode only has to survive the pack format. See stage 1.

**2. A run identifier's date is not the service day.** A rid looks like
`202609096702022` — eight digits of schedule start date, then seven. It is tempting to
read the board's date off it in the service sheet. `DARWIN-INGEST.md` stage 1, finding 1
says why not: 438 journeys of 43,598 start on one calendar date and belong to the
previous service day, and they are without exception the small-hours trains. The date
must be passed, not derived.

**3. The pager reaches further than the file does.** `BoardModel.maximumDaysAhead` is 5.
The live snapshot on 13 November covered 11 to 14 November — today and **one** day
ahead. September's file reached two days ahead. So forward coverage is one or two days
and varies by publish; five days is not available from Darwin at all, and no amount of
keeping old publishes helps, because each new file only extends backwards.

This trap is what settled §2. Network Rail's SCHEDULE feed reaches the whole five days,
so the pager keeps its range — but stage 5 still has to be built, because a pager that
believes in a day the store cannot answer is wrong whichever feed is behind it.

---

## 4. The stages

### Stage 0 — Prove the feed against RTT

Per §2, as settled. A throwaway script that reads one real SCHEDULE file, builds a
whole-day board for a few stations, and diffs it against RTT train by train. No app code
touched. This is the same shape stage 0 of `DARWIN-INGEST.md` took, and for the same
reason: the numbers decide every stage after it.

**Passed, 14 December 2026**, on branch `rtt-replacement`. Code:
`scripts/lib/nr-schedule.mjs`, `scripts/schedule-probe.mjs`, eight tests. Run it with
`npm run schedule:probe` (needs `NROD_USERNAME` and `NROD_PASSWORD` in `.env.local`).
The script downloads the full file itself (about 157 MB, resumes when the connection
drops) into the system temp folder, not the repo.

Result, matched on Network Rail train UID plus departure time:

| Day | Stations | Exact match | Differences |
|---|---|---|---|
| Thu 17 Dec 2026 | KGX BHM MAN LDS BRI CDF NCL BTN CBG NRW SOC CLJ UPM EDB RDG | 13 of 15 | EDB +1, RDG −50 |
| Sun 20 Dec 2026 | SOC CLJ KGX | 3 of 3 | none |

About 10,000 departures in all. Both differences are explained:

- **RDG −50.** RTT groups the Heathrow RailAir coach stop under Reading. It has its own
  TIPLOC with no CRS. Same cause as the next point.
- **EDB +1.** 1A14, the Aberdeen portion of the Caledonian Sleeper, appears in the CIF
  file as its own train from Edinburgh at 04:39. RTT shows it as part of the London
  train. It is an association (a split), so stage 3's board build must not show a
  train that only starts at a split point as a separate departure.

What the probe found, and what the real build has to keep:

- **Stations with more than one TIPLOC.** Only one TIPLOC per station carries the CRS.
  Clapham Junction showed zero trains until the others were resolved — by shared
  STANOX, then by shared name. Some still do not resolve from the CIF file alone:
  Willesden Junction, the Elizabeth line core, Glasgow and Liverpool low levels, the
  RDG coach stop. The **Darwin reference file** maps them. The probe uses it when the
  Darwin S3 keys are present; they are GitHub secrets only, so that step is proved in
  the nightly job, not locally.
- **Overlays that route a train away.** An STP overlay that no longer calls at the
  station still has to replace the permanent schedule. Drop it and the permanent
  train comes back as a phantom. The reader keeps such overlays as stubs.
- **Replacement buses have no headcode in RTT.** Match on UID, not headcode.
- VSTP short-notice trains did not show up as a difference three days out. Expect them
  on day 0 and day 1, where Darwin covers.

Gate: most trains match on identity and time, and every difference is explained — VSTP
short-notice trains are expected to appear in RTT alone. A spread of unexplained
differences stops this here, before the nightly job is built on it.

### Stage 0b — Days 2 to 5 in the nightly job

**Built, 14 December 2026**, on branch `rtt-replacement`. Not yet run in GitHub Actions.

- `scripts/darwin-publish.mjs --schedule` adds every service day up to five days ahead
  that Darwin's file does not cover in full. The days are built from the SCHEDULE
  extract, through the same `buildBoards` as the Darwin days, so they are packed the
  same way. Darwin wins every day it covers in full. If Darwin holds only part of a
  day, the SCHEDULE day replaces it.
- If the extract cannot be had, the Darwin days are still published, and a later
  workflow step fails the run so the failure email goes out.
- `meta.sources` names the file behind each day, and `meta.scheduleId` names the
  extract. When the extract is used, its id is part of `timetableId`
  (`20261214020500-s1797208306`), so a re-run with a newer extract never writes into
  the live snapshot.

**The store layout had to change.** Six days of one key per board did not fit the
Upstash free plan (256 MB, 500,000 commands a month): about 160 MiB per snapshot,
twice that while the old snapshot is retired, and about 30,000 commands a night. Now
(`meta.layout: 'day-hash'`):

- one hash per snapshot and day (`dayKey`), one field per station;
- each board gzipped and base64-encoded (`encodeBoard`, `decodeBoard`).

Measured on the real extract: four SCHEDULE days are 102.9 MiB packed and 40.3 MiB
stored. Six days are about 60 MiB. A whole publish is about 135 commands, not
30,000. `lib/timetable.ts` reads both layouts, so the old snapshot still reads
while it is retired.

**Deploy order.** The app must be deployed with the new reader before the job
publishes the new layout. Both arrive with one merge to `main`. Do not merge while
the job runs (03:20 and 06:20 UTC).

Proved against an in-memory stand-in for the Upstash REST API:

- a publish over an old-layout snapshot;
- a re-run with the same inputs;
- a Darwin-only run that retires a day-hash snapshot;
- the dev app reading a SCHEDULE day through `/api/v2/destinations`
  (`x-source: timetable`, Southend 210 trains).

Not yet proved against the real store or with a real Darwin file beside the extract.

### Stage 1 — Carry the headcode

One field through the format, the ingest and the reader. Per §3 trap 1.

- `PackedDeparture` gains `headcode: string | null`.
- The pack format gains a column. `scripts/lib/darwin-board.mjs` imports the app's
  module, so there is one definition and the round-trip proof covers it on every run.
- `toNormalizedService` carries it; `NormalizedService` gains it.
- Republish. The format change makes old boards unreadable, so the version bump has to
  be a new snapshot id, which it already is.

Gate: a published board read back with headcodes on every departure, and the pin token
for a known train matches what RTT produces for the same train today.

### Stage 2 — A day shape that does not know its source

`lib/journeys.ts` is RTT-typed end to end, and the trains route reads RTT fields
directly for the operator, the platform and the destination. That is what makes the
route hard to move, not the fetch.

- Introduce one departure type the route works in. `NormalizedService` from
  `lib/darwin.ts` already is that type, and the snapshot already produces it.
- Adapt the RTT line-up into it, so both sources go through the same classification,
  the same compass tally and the same `selectBoard`.
- Nothing changes on the wire. This stage ships with RTT still serving.

Gate: `/api/v2/trains` byte-identical before and after on ten stations across four
directions and both board arrangements, RTT still the source.

### Stage 3 — Last Train reads the snapshot

The change this whole document is for.

- The day loader reads `timetableBoard` for the date, and the next day's for the first
  train back.
- The destination filter and the waypoint sets are computed from each departure's own
  onward calls. Every filtered line-up disappears.
- `journeyMinutes` comes from the onward call. The four `serviceDetail` fetches
  disappear.
- The live overlay is unchanged for the near window, and fed by the Push Port store for
  the rest of the day.
- **A missing or stale snapshot is said out loud.** `timetableBoard` already returns
  `ok`, `stale`, `unconfigured`, `missing` or `error`, and stage 4 of the ingest built
  the `notice` and `source` fields that carry it to the screen. Reuse them. A short
  board with nothing said is the fault this project keeps re-finding.

Gate: one store read and no upstream request for a whole board. Same answer as RTT on
the comparison set in §5.

### Stage 4 — The service sheet answers from the store

A Last Train tap carries a rid, which has no colon, so today it would hit the route's
"those stops have expired" branch.

- `/api/v2/service` takes the board's date and boarding CRS, reads that board, finds the
  rid and shapes the calls it already carries.
- The date is passed by the client, per §3 trap 2.
- This also fixes a live bug: a Fast Train tap on an expired board 404s today. Read from
  the store it cannot.

Gate: a tap on every row of a Last Train board returns calls, including a train after
midnight, with no upstream request.

### Stage 5 — The pager follows real coverage

Per §3 trap 3. The server already knows which dates it holds — `timetableStatus`
reports them, and `/api/timetable-health` prints them.

- The board response names the dates that can be answered.
- `maximumDaysAhead` stops being a constant and becomes what the server said.
- A day past coverage is never offered, so there is no empty board to explain.

On the Darwin route this was a visible reduction, from five days to one or two. On the
settled route it is not a reduction at all: SCHEDULE reaches five days, so the pager
keeps its range and this stage only makes the range **true** rather than assumed. Build
it either way. The bug it removes is a date offered that the store cannot answer, and a
constant cannot know that.

Gate: the pager stops where the snapshot stops, and grows on its own the day a file
covers more.

### Stage 6 — Drop the fallbacks

- `/api/v2/fast`: delete the RTT line-up and pattern fallback. When LDBWS is down the
  snapshot answers the near window too, marked `scheduled`, which is better than the
  board being empty.
- `/api/v2/destinations`: delete the RTT fallback. The timetable is already primary.
- `PATTERN_BUDGET` goes with them. It prices RTT requests and there are none left.

Gate: LDBWS credentials deliberately broken, and both routes still answer from the
store with the right notice.

### Stage 7 — The generators

Twice-a-year scripts, so last and cheapest.

- `scripts/generate-national.mjs`: the station list comes from the Darwin reference
  file. It holds 3,695 CRS-bearing locations against the app's 2,619, so the join is
  safe in the direction that matters. Coordinates stay with NaPTAN, as now.
- `scripts/generate-adjacency.mjs`: rebuild from a snapshot instead of a thousand RTT
  calls. Every journey's calling pattern is already in the parsed file, which makes this
  both free and more complete than sampling live boards.
- `scripts/national.mjs` and `scripts/spike.mjs` are RTT probes. Delete them.

Gate: regenerated `national.json` and `adjacency.json` diffed against the committed
ones, and the difference explained line by line before either is committed.

### Stage 8 — Remove it

Only when every stage above has shipped and run for a week.

- Delete `lib/rtt.ts`, `scripts/lib/rtt.mjs` and the RTT half of `lib/limits.ts`.
- Remove `RTT_ACCESS_TOKEN`, `RTT_REFRESH_TOKEN` and `RTT_API_VERSION` from Vercel,
  `.env.example` and `README.md`.
- Correct the source table in `STATUS.md`, `README.md` and `PRODUCT.md` §117, which says
  Darwin cannot serve the whole day. With the file, it can.
- Cancel the RTT Team plan last, after the token has been unset in production for a
  week and the board has not noticed.

---

## 5. How it is proved

`STATUS.md` already named the comparison this needs. It is the gate for stage 3 and it
is not optional.

Run both sources side by side and diff the boards, on:

- an engineering weekend, where trains terminate short — the trap that found the
  two-destination bug in `DARWIN-INGEST.md` stage 1;
- trains after midnight, where `ssd` and the service day disagree;
- the clock change;
- a train that splits or joins, which v1 does not follow;
- a station with a conditional service, which must never be called the last train
  without saying so;
- Clapham Junction, the largest board, for size and speed.

Record, before and after: RTT calls, cache hit rate, fallbacks, 429s, and the time to
answer. A regression in any of them is a reason to stop.

---

## 6. Rules this does not get to reopen

- The service day is 03:00–02:59, and times arrive with no timezone marker. Reuse
  `lib/serviceDay.ts`.
- Red means last train and nothing else.
- A timetable train is never presented as a live one.
- No CRS is ever typed by hand.
- An empty answer with a notice and an empty answer without one are different answers.

---

## 7. Done means

1. No route imports `lib/rtt.ts`.
2. A whole Last Train board costs one store read and no upstream request.
3. A cancellation made at any hour of the day reaches the board, from TRUST.
4. The pager offers only days the store can answer, and that is still five of them.
5. The RTT plan is cancelled.
