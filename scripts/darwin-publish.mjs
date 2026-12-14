#!/usr/bin/env node
/**
 * Darwin timetable ingest, stage 3: publish boards to the shared store.
 *
 * `DARWIN-INGEST.md` §3 stage 3. The write half. `lib/timetable.ts` is the read
 * half and the two share `lib/timetablePacking.ts`, so the format has one
 * definition and `npm test` owns it.
 *
 * Four things this gets right on purpose:
 *
 *   1. **A snapshot is switched on in one write.** Its boards go under its own
 *      id, beside the snapshot the app is reading, and are counted back. Only
 *      then does meta move to name them. A run that dies half way leaves the old
 *      snapshot whole and in use; a reader never sees two snapshots mixed
 *      (`SERVER-AUDIT.md` finding 2). The old snapshot is then set to expire in
 *      two hours, long enough for a request already reading it to finish.
 *   2. **Every board expires.** A board is rewritten by each day's run, so a
 *      time to live costs nothing while the job is healthy — and empties the
 *      store within three days if the job stops. A store that empties says so;
 *      one that keeps serving four-day-old boards does not.
 *   3. **Re-running is safe.** Same file in, same keys out, same values. A retry
 *      after a network failure is just the same work again.
 *   4. **Each day has an index** of the stations with a board, so the app can tell
 *      a station with no trains from a board that has gone missing.
 *
 * **Days past Darwin come from Network Rail.** `--schedule` adds every service day up
 * to five days ahead that Darwin's file does not reach, built from Network Rail's
 * SCHEDULE full extract (`RTT-EXIT.md` §2, stage 0) through the same board builder.
 * Darwin always wins a day it covers. If the extract cannot be had, the Darwin days
 * are still published and the run says so.
 *
 * Run:  node scripts/darwin-publish.mjs --file ~/Downloads
 *       node scripts/darwin-publish.mjs --bucket            (what the daily job runs)
 *       node scripts/darwin-publish.mjs --bucket --dry-run
 *       node scripts/darwin-publish.mjs --file ~/Downloads --schedule --dry-run
 *       ... --schedule-file <path>   a SCHEDULE extract already on this machine
 */

import { readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Redis } from '@upstash/redis';

import { loadEnvLocal } from './lib/rtt.mjs';
import { parseDarwinKey } from './lib/darwin-scan.mjs';
import { choosePair, fetchFromBucket, localPaths } from './lib/darwin-source.mjs';
import { parseReference, parseTimetable } from './lib/darwin-parse.mjs';
import { buildBoards } from './lib/darwin-board.mjs';
import { downloadExtract, readWindow, scheduleJourneys } from './lib/nr-schedule.mjs';
import { boardKey, dayKey, encodeBoard, indexKey, META_KEY, packBoard, packIndex } from '../lib/timetablePacking.ts';
import { addDays, currentServiceDate } from '../lib/serviceDay.ts';

loadEnvLocal();

/**
 * How long a board lives.
 *
 * Three days: longer than the gap between publishes, shorter than the point at
 * which a board becomes a lie. It is the backstop under the staleness check in
 * `lib/timetable.ts`, not a replacement for it — that reports an old snapshot
 * within 48 hours, while this eventually removes it.
 */
const TTL_SECONDS = 72 * 60 * 60;

/**
 * How long the snapshot being replaced lives on once the new one is switched on.
 *
 * A request that read the old meta a moment ago still reads the old boards; two hours is
 * far longer than any request, and short enough that two snapshots are held side by side
 * for only a little of each day.
 */
const RETIRE_SECONDS = 2 * 60 * 60;

/** Roughly how many bytes to put in one write to the store. */
const BATCH_BYTES = 400_000;

/** How far ahead the app's pager reaches: today plus this many days. `BoardModel.maximumDaysAhead`. */
const HORIZON_DAYS = 5;

/**
 * The most one snapshot may weigh, packed.
 *
 * Measured as stored, compressed: six days come to about 62 MiB. The store holds
 * 256 MiB, and while a new snapshot is written the old one is still there, so one
 * snapshot must stay under half. A run over this refuses to write
 * rather than fill the store and fail half way through the boards.
 */
const SNAPSHOT_LIMIT_BYTES = 110 * 1024 * 1024;

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const allValuesOf = (f) =>
  args.reduce((out, a, i) => (a === f && args[i + 1] ? [...out, args[i + 1]] : out), []);

const FILES = allValuesOf('--file');
const FROM_BUCKET = has('--bucket');
const DRY_RUN = has('--dry-run');
const SCHEDULE_FILE = allValuesOf('--schedule-file')[0] ?? null;
const WITH_SCHEDULE = has('--schedule') || Boolean(SCHEDULE_FILE);

const withCommas = (n) => n.toLocaleString('en-GB');
const mib = (b) => `${(b / 1024 / 1024).toFixed(1)} MiB`;

function fail(lines) {
  console.error(`\n  ${[].concat(lines).join('\n  ')}\n`);
  process.exit(1);
}

if (!FILES.length && !FROM_BUCKET) {
  fail([
    'Nothing to publish. Choose a source.',
    '',
    '  --file <path>   files or a folder on this machine.',
    '  --bucket        the delivery bucket. What the daily job uses; needs',
    '                  DARWIN_S3_BUCKET and credentials.',
  ]);
}

/* ------------------------------------------------------------ credentials */

const url = process.env.KV_REST_API_URL?.trim() || process.env.UPSTASH_REDIS_REST_URL?.trim();
const token = process.env.KV_REST_API_TOKEN?.trim() || process.env.UPSTASH_REDIS_REST_TOKEN?.trim();

if (!url || !token) {
  if (!DRY_RUN) {
    fail([
      'No shared store configured.',
      '',
      'Set KV_REST_API_URL and KV_REST_API_TOKEN in .env.local. The deployment',
      'already has them, so the quickest way to get them locally is:',
      '',
      '  vercel env pull .env.local',
      '',
      'Or use --dry-run to see exactly what would be written without writing it.',
    ]);
  }
  console.log('\n  no store configured; --dry-run reports what would be written');
}

/* ------------------------------------------------------------- find files */

let timetablePath;
let referencePath;
let cleanup = () => {};

if (FROM_BUCKET) {
  let fetched;
  try {
    fetched = await fetchFromBucket();
  } catch (error) {
    fail([error.message, '', 'To publish from files on this machine instead, use --file.']);
  }
  timetablePath = fetched.timetable;
  referencePath = fetched.reference;
  cleanup = fetched.cleanup;
  console.log(`\n  bucket   ${fetched.objects} objects, newest publish ${fetched.stamp}`);
  for (const d of fetched.downloaded) console.log(`    ${mib(d.bytes).padStart(9)}  ${d.key}`);
} else {
  const paths = localPaths(FILES);
  const pair = await choosePair(paths);
  timetablePath = pair.timetable;
  referencePath = pair.reference;
  if (!timetablePath) fail('No timetable file found. That is the large one, named _vN.');
  if (!referencePath) {
    fail([
      'No reference file found. That is the small one, named _ref_vN.',
      '',
      'The timetable speaks TIPLOC and this app is keyed by CRS. Without the',
      'reference file there is no mapping between them.',
    ]);
  }
}

const timetableStamp = parseDarwinKey(timetablePath)?.stamp ?? null;
const referenceStamp = parseDarwinKey(referencePath)?.stamp ?? null;
if (timetableStamp && referenceStamp && timetableStamp !== referenceStamp) {
  fail([
    'The timetable and reference files are from different publishes.',
    `  timetable ${timetableStamp}`,
    `  reference ${referenceStamp}`,
    '',
    'A warning would do for a measurement run. This one writes what the app',
    'serves, so it refuses: TIPLOCs would resolve against the wrong day and a',
    'station that opened in between would simply be missing.',
  ]);
}

/* ------------------------------------------------------------------ build */

console.log(`\n  timetable  ${timetablePath.split('/').pop()}`);
console.log(`  reference  ${referencePath.split('/').pop()}`);

const { locations, operators } = await parseReference(referencePath);
const builder = buildBoards();
let stats;
const started = Date.now();
stats = await parseTimetable(timetablePath, { locations, onJourney: (j) => builder.add(j) });

// Days Darwin does not reach, from Network Rail. Built into the same builder, so a
// SCHEDULE board and a Darwin board are packed by one piece of code.
//
// A Darwin day counts only if it is whole. The file's last day can hold a handful of
// trains -- the ones that start before its cut-off -- and a day like that is replaced,
// not topped up. Whole means at least half the fullest day, as `coverageProblems` says.
const darwinBoards = builder.finish();
const darwinCounts = {};
for (const b of darwinBoards.values()) darwinCounts[b.serviceDate] = (darwinCounts[b.serviceDate] ?? 0) + b.departures.length;
const fullestDarwin = Math.max(0, ...Object.values(darwinCounts));
const darwinDates = new Set(Object.keys(darwinCounts).filter((d) => darwinCounts[d] >= fullestDarwin / 2));
const sources = Object.fromEntries(Object.keys(darwinCounts).map((d) => [d, 'darwin']));
let schedule = WITH_SCHEDULE ? 'failed' : 'off';
let scheduleId = null;

if (WITH_SCHEDULE) {
  const today = currentServiceDate();
  const wanted = [];
  for (let i = 0; i <= HORIZON_DAYS; i += 1) {
    const date = addDays(today, i);
    if (!darwinDates.has(date)) wanted.push(date);
  }

  if (!wanted.length) {
    schedule = 'ok';
    console.log('\n  schedule   Darwin already reaches the horizon; nothing to add');
  } else {
    try {
      const path = SCHEDULE_FILE ?? (await downloadExtract(join(tmpdir(), 'nr-schedule'), {
        log: (line) => console.log(`  ${line}`),
      }));
      const national = JSON.parse(readFileSync(new URL('../data/national.json', import.meta.url), 'utf8'));
      const stations = national.stations ?? national;
      const knownCrs = new Set(stations.map((s) => s.crs));
      const appName = new Map(stations.map((s) => [s.crs, s.name]));
      // A destination should read the same on day 1 and day 2, so names are Darwin's.
      const nameByCrs = new Map();
      for (const loc of locations.values()) if (loc.crs && !nameByCrs.has(loc.crs)) nameByCrs.set(loc.crs, loc.name);
      // The extract's own names are capitals ("GATWICK AIRPORT"), so never those.
      const nameOf = (crs, tiploc) => locations.get(tiploc)?.name ?? nameByCrs.get(crs) ?? appName.get(crs) ?? crs;

      const readStarted = Date.now();
      const extract = await readWindow(path, { knownCrs, darwin: locations, from: addDays(wanted[0], -1), to: wanted.at(-1) });
      // Only now, with the extract read: a partial Darwin day gives way to it.
      for (const [key, board] of darwinBoards) if (wanted.includes(board.serviceDate)) darwinBoards.delete(key);
      const built = scheduleJourneys(extract, wanted, (j) => builder.add(j), { nameOf });
      scheduleId = String(extract.stats.header?.timestamp ?? '') || null;
      for (const date of wanted) sources[date] = 'schedule';
      schedule = 'ok';
      console.log(`\n  schedule   ${path.split('/').pop()}, extract ${scheduleId ?? 'unknown'}`);
      console.log(`             ${withCommas(built.journeys)} journeys for ${wanted.join(', ')}, in ${((Date.now() - readStarted) / 1000).toFixed(1)}s`);
    } catch (error) {
      // Today and tomorrow matter more than day five. Publish what Darwin gave, and
      // let the job fail afterwards so somebody hears about it.
      console.log(`\n::warning::Network Rail SCHEDULE not added: ${error.message}`);
      console.log('  Publishing the Darwin days only.');
    }
  }
}

const boards = builder.finish();

const serviceDates = [...new Set([...boards.values()].map((b) => b.serviceDate))].sort();
let departures = 0;
for (const b of boards.values()) departures += b.departures.length;

/**
 * Darwin's stamp, `20260910020536`, as the London instant it is.
 *
 * Stored so `lib/timetable.ts` can age the snapshot against when Darwin made
 * the file rather than when this ran — a job cycling happily against a feed
 * that stopped delivering would otherwise look fresh for ever.
 */
const generatedAt = timetableStamp
  ? `${timetableStamp.slice(0, 4)}-${timetableStamp.slice(4, 6)}-${timetableStamp.slice(6, 8)}T${timetableStamp.slice(8, 10)}:${timetableStamp.slice(10, 12)}:${timetableStamp.slice(12, 14)}`
  : new Date().toISOString().slice(0, 19);

const darwinId = stats.timetableId ?? timetableStamp ?? 'unknown';
const meta = {
  // The SCHEDULE extract is part of the id when it was used. A re-run on the same Darwin
  // file but a newer extract is a different snapshot, and must not write into the live
  // one. Still starts with Darwin's date, which the workflow's freshness check reads.
  timetableId: scheduleId ? `${darwinId}-s${scheduleId}` : darwinId,
  generatedAt,
  publishedAt: new Date().toISOString(),
  serviceDates,
  boardCount: boards.size,
  departureCount: departures,
  operators: Object.fromEntries(operators),
  keyed: 'snapshot',
  layout: 'day-hash',
  sources,
  ...(scheduleId && { scheduleId }),
  departuresByDate: Object.fromEntries(
    serviceDates.map((date) => [
      date,
      [...boards.values()].filter((b) => b.serviceDate === date).reduce((n, b) => n + b.departures.length, 0),
    ])
  ),
};

// One field per station, in one hash per day. See `dayKey` for why.
const days = serviceDates.map((date) => ({
  date,
  key: dayKey(meta.timetableId, date),
  fields: [...boards.values()]
    .filter((b) => b.serviceDate === date)
    .map((b) => ({ crs: b.crs, value: encodeBoard(b.departures) })),
}));

// One index per day: the stations with a board. Written with the boards, before meta.
const indexes = days.map(({ date, fields }) => ({
  key: indexKey(meta.timetableId, date),
  value: packIndex(fields.map((f) => f.crs)),
}));

const packedBytes = [...boards.values()].reduce((n, b) => n + Buffer.byteLength(packBoard(b.departures)), 0);
const totalBytes = days.reduce((n, d) => n + d.fields.reduce((m, f) => m + f.value.length, 0), 0);
let largest = { bytes: 0, where: '' };
for (const d of days) for (const f of d.fields) if (f.value.length > largest.bytes) largest = { bytes: f.value.length, where: `${f.crs} ${d.date}` };

console.log(`\n  ${withCommas(boards.size)} boards, ${withCommas(departures)} departures`);
console.log(`  ${mib(packedBytes)} packed, ${mib(totalBytes)} stored compressed`);
console.log(`  service days ${serviceDates.map((d) => `${d} (${sources[d] ?? '?'})`).join(', ')}`);
console.log(`  generated ${generatedAt}, timetable id ${meta.timetableId}`);
console.log(`  largest board ${(largest.bytes / 1024).toFixed(0)} KiB stored, at ${largest.where}`);
console.log(`  built in ${((Date.now() - started) / 1000).toFixed(1)}s`);

if (process.env.GITHUB_OUTPUT) {
  const { appendFileSync } = await import('node:fs');
  appendFileSync(process.env.GITHUB_OUTPUT, `schedule=${schedule}\n`);
}

if (totalBytes > SNAPSHOT_LIMIT_BYTES && DRY_RUN) {
  console.log(`\n  over the limit: ${mib(totalBytes)} against ${mib(SNAPSHOT_LIMIT_BYTES)}. A real run would refuse.`);
} else if (totalBytes > SNAPSHOT_LIMIT_BYTES) {
  cleanup();
  fail([
    `This snapshot is ${mib(totalBytes)}, over the ${mib(SNAPSHOT_LIMIT_BYTES)} one snapshot may use.`,
    '',
    'The store holds 256 MiB and the old snapshot stays in it while the new one is',
    'written, so a snapshot over half would fill it part way through. Nothing written.',
  ]);
}

/** Each day's fields in writes of about `BATCH_BYTES`: one `HSET` each. */
const writes = days.flatMap(({ key, fields }) => {
  const out = [];
  let current = {};
  let bytes = 0;
  for (const { crs, value } of fields) {
    current[crs] = value;
    bytes += value.length;
    if (bytes >= BATCH_BYTES) {
      out.push({ key, fields: current });
      current = {};
      bytes = 0;
    }
  }
  if (Object.keys(current).length) out.push({ key, fields: current });
  return out;
});

if (DRY_RUN || !url || !token) {
  cleanup();
  console.log(
    `\n  --dry-run: nothing written. Would send ${withCommas(writes.length)} hash writes for ${days.length} days, ` +
      `${indexes.length} indexes and meta, ttl ${TTL_SECONDS / 3600}h.\n`
  );
  process.exit(0);
}

/* ---------------------------------------------------------------- publish */

const redis = new Redis({ url, token });

// The snapshot the app reads now, so it can be retired once the new one is on.
const previous = await redis.get(META_KEY);

// A failed run under this id may have left a part-written day. Never the live
// snapshot: that id is only ever reused by a run with the same inputs, so its
// contents would be rewritten identically, and deleting them would break readers.
if (previous?.timetableId !== meta.timetableId) {
  await redis.del(...days.map((d) => d.key), ...indexes.map((i) => i.key));
}

console.log();
let written = 0;
for (const { key, fields } of writes) {
  await redis.hset(key, fields);
  written += 1;
  process.stdout.write(`\r  written ${withCommas(written)} / ${withCommas(writes.length)} hash writes`);
}
{
  const finish = redis.pipeline();
  for (const { key } of days) finish.expire(key, TTL_SECONDS);
  for (const { key, value } of indexes) finish.set(key, value, { ex: TTL_SECONDS });
  await finish.exec();
}

// Counted back before anything names it. A write that failed has thrown by now, but
// one that was dropped silently has not, and this is what catches that.
const counts = await (() => {
  const check = redis.pipeline();
  for (const { key } of days) check.hlen(key);
  check.exists(...indexes.map((i) => i.key));
  return check.exec();
})();
const short = days.filter((d, i) => counts[i] !== d.fields.length);
const indexesPresent = counts.at(-1);
if (short.length || indexesPresent !== indexes.length) {
  cleanup();
  fail([
    ...short.map((d) => `${d.date}: ${withCommas(counts[days.indexOf(d)])} of ${withCommas(d.fields.length)} boards are in the store.`),
    ...(indexesPresent !== indexes.length ? [`Only ${indexesPresent} of ${indexes.length} day indexes are in the store.`] : []),
    '',
    'Meta has not been changed, so the app is still reading the previous snapshot,',
    'whole. Re-run the job; the publish is idempotent.',
  ]);
}

// Last, and only now. Everything above is in place and counted, so this one write is the
// moment the snapshot becomes the one the app reads.
await redis.set(META_KEY, meta, { ex: TTL_SECONDS });

// Retire the snapshot that was in use. Not deleted: a request that read the old meta a
// moment ago is still reading its boards. A snapshot from before snapshot keys shares no
// names with this one and expires on its own TTL.
let retired = 0;
if (previous?.keyed === 'snapshot' && previous.timetableId !== meta.timetableId) {
  let retire = redis.pipeline();
  let queued = 0;
  const send = async () => {
    if (queued) await retire.exec();
    retire = redis.pipeline();
    queued = 0;
  };
  for (const date of previous.serviceDates ?? []) {
    if (previous.layout === 'day-hash') {
      retire.expire(dayKey(previous.timetableId, date), RETIRE_SECONDS);
      retired += 1;
      queued += 1;
    } else {
      // The layout before day hashes: a key per board, found through the index.
      const listed = (await redis.get(indexKey(previous.timetableId, date))) ?? '';
      for (const crs of String(listed).split(',').filter(Boolean)) {
        retire.expire(boardKey(crs, date, previous.timetableId), RETIRE_SECONDS);
        retired += 1;
        if (++queued >= 1000) await send();
      }
    }
    retire.expire(indexKey(previous.timetableId, date), RETIRE_SECONDS);
    queued += 1;
  }
  await send();
}

// For the workflow's check that the store now names exactly this snapshot.
if (process.env.GITHUB_OUTPUT) {
  const { appendFileSync } = await import('node:fs');
  appendFileSync(process.env.GITHUB_OUTPUT, `timetable_id=${meta.timetableId}\n`);
}

cleanup();
console.log(`\n\n  published ${meta.timetableId}. ${days.length} days in ${withCommas(written)} writes + meta, ttl ${TTL_SECONDS / 3600}h.`);
if (retired) console.log(`  retired ${previous.timetableId}: expires in ${RETIRE_SECONDS / 3600}h.`);
console.log();
