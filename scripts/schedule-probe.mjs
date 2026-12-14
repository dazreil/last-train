/**
 * Does Network Rail's SCHEDULE give the same boards as Realtime Trains?
 *
 * `RTT-EXIT.md` plan C, step 1. Before any of the feed is built into the ingest,
 * read one full extract, build the whole-day board for a few stations on a day
 * Darwin cannot reach, and lay it beside RTT's answer for the same day.
 *
 * The extract is downloaded once a day into the system temp directory and reused,
 * using the Network Rail Open Data login in `.env.local` (`NROD_USERNAME`,
 * `NROD_PASSWORD`). Not into the repo: it lives in iCloud Drive, and a 150 MB write
 * there is how the file provider wedges (see `scripts/lib/darwin-source.mjs`).
 *
 * Stops are named with Darwin's reference file, fetched from the ingest bucket
 * when `DARWIN_S3_*` is set, or given with `--reference`. Without it the extract's
 * own CRS fields are used, and platform groups such as the Elizabeth line core go
 * unnamed. See `resolveStations`.
 *
 *   npm run schedule:probe
 *   npm run schedule:probe -- --date 2026-12-18 --stations SOC,CLJ,UPM
 *   npm run schedule:probe -- --no-rtt                 # the schedule side only
 *   npm run schedule:probe -- --file extract.json.gz   # a file you already have
 *   npm run schedule:probe -- --reference ref_v99.xml.gz
 *
 * The RTT side spends one request per station, cached in `.rtt-cache` like the
 * other generators, and reads its token from `.env.local` itself.
 *
 * Expected differences, which are not faults:
 *   - VSTP trains (added at short notice) are in RTT and not in the extract.
 *   - A train RTT shows as cancelled may be missing here if it was cancelled in
 *     the timetable, or present here if it was cancelled on the day.
 */

import { readSchedule, boardFor, addDays, downloadExtract } from './lib/nr-schedule.mjs';
import { parseReference } from './lib/darwin-parse.mjs';
import { fetchReferenceFromBucket } from './lib/darwin-source.mjs';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rtt, loadEnvLocal, currentServiceDate, serviceDayWindow, requestsSpent } from './lib/rtt.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const value = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const FILE_ARG = value('--file');
const DATE = value('--date') ?? addDays(currentServiceDate(), 3);
const STATIONS = (value('--stations') ?? 'SOC,CLJ,UPM').split(',').map((s) => s.trim().toUpperCase());
const WITH_RTT = !args.includes('--no-rtt');
const REFERENCE_ARG = value('--reference');

loadEnvLocal();
const FILE = FILE_ARG ?? (await downloadExtract(join(tmpdir(), 'nr-schedule')).catch((error) => {
  console.error(`\nCould not download the extract: ${error.message}`);
  process.exit(1);
}));

let darwin = null;
const referencePath = REFERENCE_ARG
  ?? (process.env.DARWIN_S3_BUCKET
    ? await fetchReferenceFromBucket().then((r) => r.path).catch((error) => {
      console.log(`  Darwin reference not fetched (${error.message}). Using the extract's own CRS fields.`);
      return null;
    })
    : null);
if (referencePath) {
  darwin = (await parseReference(referencePath)).locations;
  console.log(`  Darwin reference: ${referencePath.split('/').pop()}, ${darwin.size.toLocaleString()} locations`);
} else if (!REFERENCE_ARG) {
  console.log('  No Darwin reference. Platform groups at large stations may go unnamed.');
}

const clock = (m) => {
  const h = Math.floor(m / 60) % 24;
  return `${String(h).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

/** Minutes from midnight opening `serviceDate`, from RTT's offset-less local time. */
function minutesFrom(serviceDate, naive) {
  if (!naive) return null;
  const [date, time] = naive.split('T');
  const days = Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${serviceDate}T00:00:00Z`)) / 86_400_000);
  return days * 1440 + Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
}

async function rttBoard(crs) {
  const lineUp = await rtt('/gb-nr/location', { code: crs, ...serviceDayWindow(DATE) }, { cache: true });
  return (lineUp?.services ?? [])
    .filter((s) => s.scheduleMetadata?.inPassengerService !== false)
    .map((s) => ({
      headcode: s.scheduleMetadata?.trainReportingIdentity ?? null,
      dep: minutesFrom(DATE, s.temporalData?.departure?.scheduleAdvertised),
      cancelled: Boolean(s.temporalData?.departure?.isCancelled),
      destination: s.destination?.[0]?.location?.description ?? null,
      id: s.scheduleMetadata?.uniqueIdentity ?? null,
    }))
    .filter((s) => s.dep !== null);
}

console.log(`\nReading ${FILE}`);
const started = Date.now();
const knownCrs = new Set(JSON.parse(readFileSync(join(ROOT, 'data', 'national.json'), 'utf8')).stations.map((s) => s.crs));
const schedule = await readSchedule(FILE, { crsCodes: STATIONS, knownCrs, darwin }).catch((error) => {
  // A cut-off download still starts as valid gzip, so it fails only at the end,
  // and a partial extract would be missing trains rather than wrong about them.
  if (error.code === 'Z_BUF_ERROR') {
    console.error('\nThe file ends early: the download was cut off. Run again without --file to download a fresh copy.');
    process.exit(1);
  }
  throw error;
});
const { stats } = schedule;
console.log(
  `  ${stats.lines.toLocaleString()} lines, ${stats.tiplocs.toLocaleString()} TIPLOCs, ` +
    `${stats.schedules.toLocaleString()} schedules, ${stats.kept.toLocaleString()} touch ${STATIONS.join(', ')} ` +
    `(${((Date.now() - started) / 1000).toFixed(1)}s)`
);
if (stats.header) {
  console.log(`  extract: ${stats.header.classification ?? ''} ${stats.header.timestamp ?? ''} ${stats.header.Metadata?.type ?? ''}`.trimEnd());
}
console.log(`  service day: ${DATE} (03:00 to 02:59)`);

const summary = [];
for (const crs of STATIONS) {
  const ours = boardFor(schedule, crs, DATE);
  console.log(`\n${crs}: ${ours.length} departures from SCHEDULE`);
  if (!WITH_RTT) {
    for (const d of ours.slice(0, 5)) console.log(`  ${clock(d.dep)} ${d.headcode ?? '----'} ${d.toc ?? '--'} to ${d.destination}${d.isBus ? ' (bus)' : ''}`);
    if (ours.length > 5) console.log(`  ... and ${ours.length - 5} more`);
    summary.push({ crs, schedule: ours.length });
    continue;
  }

  const theirs = await rttBoard(crs);
  // By train UID and time. A replacement bus has no headcode in RTT (`0B00` here),
  // and the UID is the identity both sources share. RTT's id is `gb-nr:UID:date`.
  const key = (d) => `${d.uid ?? d.id?.split(':')[1]}|${d.dep}`;
  const ourKeys = new Map(ours.map((d) => [key(d), d]));
  const theirKeys = new Map(theirs.map((d) => [key(d), d]));

  const matched = [...ourKeys.keys()].filter((k) => theirKeys.has(k));
  const onlyOurs = ours.filter((d) => !theirKeys.has(key(d)));
  const onlyTheirs = theirs.filter((d) => !ourKeys.has(key(d)));
  const onlyTheirsLive = onlyTheirs.filter((d) => !d.cancelled);

  console.log(`  RTT: ${theirs.length} (${theirs.filter((d) => d.cancelled).length} cancelled)`);
  console.log(`  matched by headcode and time: ${matched.length}`);
  console.log(`  only in SCHEDULE: ${onlyOurs.length}`);
  for (const d of onlyOurs.slice(0, 15)) {
    console.log(`    ${clock(d.dep)} ${d.headcode ?? '----'} ${d.uid} ${d.stp} to ${d.destination}${d.isBus ? ' (bus)' : ''}`);
  }
  console.log(`  only in RTT: ${onlyTheirs.length} (${onlyTheirsLive.length} not cancelled)`);
  for (const d of onlyTheirs.slice(0, 15)) {
    console.log(`    ${clock(d.dep)} ${d.headcode ?? '----'} ${d.id ?? ''} to ${d.destination}${d.cancelled ? ' (cancelled)' : ''}`);
  }
  summary.push({ crs, schedule: ours.length, rtt: theirs.length, matched: matched.length, onlyOurs: onlyOurs.length, onlyTheirsLive: onlyTheirsLive.length });
}

console.log('\nSummary');
console.table(summary);
if (WITH_RTT) console.log(`RTT requests spent: ${requestsSpent()}`);
