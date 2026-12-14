/**
 * Network Rail SCHEDULE, the JSON full extract.
 *
 * `RTT-EXIT.md` plan C. The feed Realtime Trains itself is built on: Network Rail's
 * own timetable, from ITPS, published as a weekly full extract with daily updates.
 * Darwin's file reaches one or two days ahead; this one reaches months, which is
 * what the five-day pager needs.
 *
 * One JSON object per line, gzipped:
 *
 *   {"JsonTimetableV1": {...}}   header
 *   {"TiplocV1": {...}}          locations, all before the first schedule
 *   {"JsonAssociationV1": {...}} joins and splits, ignored here
 *   {"JsonScheduleV1": {...}}    one schedule per line
 *   {"EOF": true}
 *
 * A train UID can have several schedules: the permanent one (`P`) and short-term
 * ones laid over it for some dates (`O` overlay, `N` new, `C` cancellation). Which
 * one runs on a date is decided by `scheduleOn`, and getting that order right is
 * the whole difficulty of this feed.
 *
 * Read only here. Nothing is written to a store.
 */

import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';

import { _internals as darwinParse } from './darwin-parse.mjs';

/**
 * The full extract, every operator. The endpoint answers with a redirect to a
 * short-lived signed S3 URL; fetch drops the credentials when it follows it.
 */
export const FULL_EXTRACT_URL =
  'https://publicdatafeeds.networkrail.co.uk/ntrod/CifFileAuthenticate?type=CIF_ALL_FULL_DAILY&day=toc-full';

/** Reads the whole file through gunzip. A cut-off download fails here, at the end. */
export async function isCompleteGzip(path) {
  try {
    await pipeline(createReadStream(path), createGunzip(), new Writable({ write: (_c, _e, done) => done() }));
    return true;
  } catch {
    return false;
  }
}

/**
 * Today's full extract, downloaded once into `dir` and reused after that.
 *
 * Credentials are `NROD_USERNAME` and `NROD_PASSWORD`, the Network Rail Open Data
 * login. The file is about 150 MB and the connection has been seen to drop part way,
 * so a failed attempt resumes from the bytes already on disk rather than starting
 * again, and the result is only trusted once it gunzips to the end.
 */
export async function downloadExtract(dir, { log = console.log, attempts = 6, url = FULL_EXTRACT_URL } = {}) {
  const user = process.env.NROD_USERNAME;
  const pass = process.env.NROD_PASSWORD;
  if (!user || !pass) {
    throw new Error('NROD_USERNAME and NROD_PASSWORD are not set. Add your Network Rail Open Data login to .env.local.');
  }

  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());
  mkdirSync(dir, { recursive: true });
  const final = join(dir, `schedule-full-${today}.json.gz`);
  const part = `${final}.part`;

  if (existsSync(final) && (await isCompleteGzip(final))) {
    log(`  using today's download, ${final}`);
    return final;
  }

  const auth = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const have = existsSync(part) ? statSync(part).size : 0;
    try {
      // The redirect is followed by hand so the password goes to Network Rail and
      // nowhere else: the signed URL it points at needs no credentials, and S3
      // refuses a request that carries two kinds.
      const signed = await fetch(url, { headers: { Authorization: auth }, redirect: 'manual' });
      if (signed.status === 401 || signed.status === 403) {
        throw Object.assign(new Error(`HTTP ${signed.status}: check NROD_USERNAME and NROD_PASSWORD, and that the SCHEDULE feed is switched on for your account.`), { fatal: true });
      }
      const location = signed.headers.get('location');
      if (!location) throw new Error(`HTTP ${signed.status} with no redirect to the file`);
      const res = await fetch(new URL(location, url), { headers: have ? { Range: `bytes=${have}-` } : {} });
      // Asked for bytes past the end: what is on disk is already the whole file.
      if (res.status !== 416) {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        // 200 to a range request means the server sent the whole file again.
        const append = res.status === 206;
        const total = Number(res.headers.get('content-length') ?? 0) + (append ? have : 0);
        log(`  ${append ? `resuming at ${(have / 1e6).toFixed(0)} MB of` : 'downloading'} ${(total / 1e6).toFixed(0)} MB (attempt ${attempt})`);

        let written = append ? have : 0;
        let nextReport = written + 25e6;
        const progress = new Transform({
          transform(chunk, _enc, done) {
            written += chunk.length;
            if (written >= nextReport) {
              log(`    ${(written / 1e6).toFixed(0)} MB`);
              nextReport += 25e6;
            }
            done(null, chunk);
          },
        });
        // A dropped connection throws here, before the check below, so the bytes
        // already on disk are kept for the next attempt to resume from.
        await pipeline(Readable.fromWeb(res.body), progress, createWriteStream(part, { flags: append ? 'a' : 'w' }));
      }

      if (await isCompleteGzip(part)) {
        renameSync(part, final);
        log(`  saved ${final}`);
        return final;
      }
      // The transfer finished and the file is still bad, so resuming would only add
      // to the damage. Start the next attempt from nothing.
      unlinkSync(part);
      throw new Error('the file does not gunzip to the end');
    } catch (error) {
      if (error.fatal || attempt === attempts) throw error;
      log(`  attempt ${attempt} failed: ${error.message}. Trying again.`);
      await new Promise((resolve) => setTimeout(resolve, attempt * 3000));
    }
  }
  throw new Error('unreachable');
}

/** Passenger trains, and the buses and ships that stand in for them. Freight is not wanted. */
const PASSENGER_STATUS = new Set(['P', '1', 'B', '5', 'S', '4']);
const BUS_STATUS = new Set(['B', '5']);

/** Short-term records beat the permanent one; a cancellation beats everything. */
const STP_ORDER = ['C', 'N', 'O', 'P'];

/**
 * TIPLOC -> the station a passenger knows, as `{ crs, name }`.
 *
 * The extract puts a CRS on one TIPLOC per station and leaves the rest of a large
 * station without one. Clapham Junction is `CLPHMJN` (CLJ) plus `CLPHMJC`,
 * `CLPHMJM` and `CLPHMJW` (none), and trains are timed through all four. Some
 * platforms carry a secondary code instead: Upminster's platform 6, where the
 * Romford shuttle runs, is `UPMNSP6` with `XUP`. Reading the CRS field alone lost
 * every train at Clapham and the whole shuttle at Upminster.
 *
 * So, in order:
 *   0. Darwin's reference file, when given. It names the station for every TIPLOC
 *      a passenger can board at, platform groups included -- the Elizabeth line
 *      core, both levels at Willesden, Glasgow's low levels -- and it is what the
 *      live boards already use, so the two sources agree on where a train is.
 *   1. A TIPLOC whose CRS is a station the app knows keeps it.
 *   2. One with no usable CRS takes the station that shares its STANOX (the
 *      TOPS location number), if exactly one station does. Clapham.
 *   3. Failing that, the station whose own TIPLOC has the same TPS description,
 *      if exactly one does. Upminster platform 6 is "UPMINSTER", like `UPMNSTR`.
 *
 * Steps 2 and 3 refuse a tie rather than guess. With no `knownCrs`, any CRS is
 * accepted in steps 0 and 1. `darwin` is `parseReference`'s `locations` map.
 */
export function resolveStations(raw, knownCrs, darwin = null) {
  const known = (crs) => Boolean(crs) && (!knownCrs || knownCrs.has(crs));
  const clean = (t) => ({
    tiploc: t.tiploc_code,
    crs: t.crs_code?.trim() || null,
    stanox: t.stanox?.trim() || null,
    tps: t.tps_description?.trim() || null,
    name: (t.description || t.tps_description || t.tiploc_code).trim(),
  });
  const rows = raw.map(clean);

  const anchors = rows.filter((r) => known(r.crs));
  const unique = (key) => {
    const found = new Map();
    for (const a of anchors) {
      const k = a[key];
      if (!k) continue;
      const seen = found.get(k);
      found.set(k, seen === undefined || seen?.crs === a.crs ? a : null);
    }
    return found;
  };
  const byStanox = unique('stanox');
  const byTps = unique('tps');

  const map = new Map();
  for (const r of rows) {
    const fromDarwin = darwin?.get(r.tiploc);
    if (known(fromDarwin?.crs)) {
      map.set(r.tiploc, { crs: fromDarwin.crs, name: fromDarwin.name, via: 'darwin' });
      continue;
    }
    const anchor = known(r.crs) ? r : byStanox.get(r.stanox) || byTps.get(r.tps) || null;
    map.set(r.tiploc, {
      crs: anchor?.crs ?? null,
      name: anchor?.name ?? r.name,
      via: !anchor ? null : anchor === r ? 'crs' : byStanox.get(r.stanox) === anchor ? 'stanox' : 'name',
    });
  }
  return map;
}

const list = (map, key) => {
  let found = map.get(key);
  if (!found) map.set(key, (found = []));
  return found;
};

/**
 * Stream the file, keeping only schedules that call at one of `crsCodes`.
 *
 * The full extract is far larger than memory wants to hold as objects, and a
 * probe of three stations needs a few thousand of its schedules. TIPLOCs come
 * first in the file, so by the time a schedule arrives its stops can be named.
 */
export async function readSchedule(path, { crsCodes, knownCrs, darwin }) {
  const wanted = new Set(crsCodes);
  const raw = [];
  let tiplocs = null;
  const byUid = new Map();
  const stats = { lines: 0, tiplocs: 0, schedules: 0, kept: 0, header: null };

  const input = createReadStream(path);
  const stream = path.endsWith('.gz') ? input.pipe(createGunzip()) : input;
  const lines = createInterface({ input: stream, crlfDelay: Infinity });

  for await (const line of lines) {
    stats.lines += 1;
    if (!line) continue;
    const record = JSON.parse(line);

    if (record.JsonTimetableV1) {
      stats.header = record.JsonTimetableV1;
    } else if (record.TiplocV1) {
      stats.tiplocs += 1;
      raw.push(record.TiplocV1);
    } else if (record.JsonScheduleV1) {
      stats.schedules += 1;
      tiplocs ??= resolveStations(raw, knownCrs, darwin);
      const s = record.JsonScheduleV1;
      if (s.transaction_type && s.transaction_type !== 'Create') continue;

      // Any short-term record is kept, even one that never comes near the stations
      // asked for. An overlay for engineering works that reroutes a train away from
      // a station still replaces the permanent schedule that called there, and
      // dropping it brought the permanent one back: phantom late-night trains at
      // Manchester, Leeds and Reading. Kept as a stub, without its stops.
      const stops = s.schedule_segment?.schedule_location ?? [];
      const calls = stops.some((l) => wanted.has(tiplocs.get(l.tiploc_code)?.crs));
      if (!calls && s.CIF_stp_indicator === 'P') continue;
      if (!calls) {
        const { schedule_segment: _dropped, ...stub } = s;
        list(byUid, s.CIF_train_uid).push(stub);
        continue;
      }

      stats.kept += 1;
      list(byUid, s.CIF_train_uid).push(s);
    }
  }

  tiplocs ??= resolveStations(raw, knownCrs, darwin);

  // Drop UIDs where nothing calls at a wanted station: only stubs were kept for them.
  for (const [uid, schedules] of byUid) {
    if (!schedules.some((s) => s.schedule_segment)) byUid.delete(uid);
  }

  return { tiplocs, byUid, stats };
}

/** Whether a schedule's date range and day mask include `date`. */
export function runsOn(schedule, date) {
  if (date < schedule.schedule_start_date || date > schedule.schedule_end_date) return false;
  const [y, m, d] = date.split('-').map(Number);
  const monday0 = (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
  return schedule.schedule_days_runs?.[monday0] === '1';
}

/**
 * The schedule that actually runs for this UID on `date`, or null.
 *
 * `date` is the day the train leaves its origin, which is what the extract's dates
 * mean. A `C` that covers the date means the train does not run, whatever else
 * covers it.
 */
export function scheduleOn(list, date) {
  const valid = list.filter((s) => runsOn(s, date));
  for (const stp of STP_ORDER) {
    const hit = valid.find((s) => s.CIF_stp_indicator === stp);
    if (hit) return stp === 'C' ? null : hit;
  }
  return null;
}

/** "0612" -> 372. The `H` of a working half-minute never appears on a public time. */
const minutesOf = (hhmm) => (hhmm ? Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(2, 4)) : null);

/** Activity codes are two-character pairs. `D` is set-down only; nobody may board. */
const setDownOnly = (activity) => (activity ?? '').match(/.{1,2}/g)?.some((code) => code.trim() === 'D') ?? false;

/**
 * The public departures this schedule makes at `crs`, on the day it leaves its origin.
 *
 * Each comes back with minutes counted from midnight of `runDate`, running past 1440
 * for calls after midnight, so the caller can place it in a service day without
 * caring which calendar date it fell on.
 */
export function departuresAt(schedule, runDate, crs, tiplocs) {
  if (!PASSENGER_STATUS.has(schedule.train_status)) return [];
  const segment = schedule.schedule_segment ?? {};
  const stops = segment.schedule_location ?? [];
  const terminus = stops.at(-1);
  const out = [];

  let last = -1;
  let dayOffset = 0;
  for (let i = 0; i < stops.length; i += 1) {
    const stop = stops[i];
    // Every timed stop moves the clock, public or not, so a midnight crossed at a
    // passing point is still counted.
    const clock = minutesOf(stop.departure ?? stop.arrival ?? stop.pass);
    if (clock !== null) {
      if (clock < last) dayOffset += 1440;
      last = clock;
    }

    if (i === stops.length - 1) break; // the terminus is an arrival
    if (tiplocs.get(stop.tiploc_code)?.crs !== crs) continue;
    if (!stop.public_departure) continue;
    if (setDownOnly(stop.activity)) continue;

    // A public time just past midnight can sit on a stop whose working time is just
    // before it. Put the public one on whichever side of midnight is nearer the clock.
    const now = last + dayOffset;
    let dep = minutesOf(stop.public_departure) + dayOffset;
    if (dep < now - 720) dep += 1440;
    if (dep > now + 720) dep -= 1440;

    out.push({
      uid: schedule.CIF_train_uid,
      headcode: segment.signalling_id || null,
      toc: schedule.atoc_code || null,
      stp: schedule.CIF_stp_indicator,
      runDate,
      dep,
      platform: stop.platform || null,
      isBus: BUS_STATUS.has(schedule.train_status),
      destinationCrs: tiplocs.get(terminus?.tiploc_code)?.crs ?? null,
      destination: tiplocs.get(terminus?.tiploc_code)?.name ?? terminus?.tiploc_code ?? null,
    });
  }
  return out;
}

/** "2026-12-17", -1 -> "2026-12-16". */
export function addDays(date, n) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) + n * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Every departure from `crs` in the app's service day `serviceDate`, 03:00 to 02:59.
 *
 * A train in that window can have left its origin the day before (a sleeper), on the
 * day, or after midnight on the next, so all three run dates are asked. Minutes are
 * returned from midnight opening `serviceDate`, the same convention as the packed
 * Darwin boards in `scripts/lib/darwin-board.mjs`.
 */
export function boardFor({ byUid, tiplocs }, crs, serviceDate) {
  const board = [];
  for (const list of byUid.values()) {
    for (const offset of [-1, 0, 1]) {
      const runDate = addDays(serviceDate, offset);
      const schedule = scheduleOn(list, runDate);
      if (!schedule) continue;
      for (const dep of departuresAt(schedule, runDate, crs, tiplocs)) {
        const minutes = dep.dep + offset * 1440;
        if (minutes >= 180 && minutes < 180 + 1440) board.push({ ...dep, dep: minutes });
      }
    }
  }
  return board.sort((a, b) => a.dep - b.dep);
}

/* ------------------------------------------------------- the nightly build */

/**
 * Trains the app shows. Ships (`S`, `4`) are passenger services in the file, but the
 * Darwin build drops them too, so the two halves of a snapshot agree.
 */
const BOARD_STATUS = new Set(['P', '1', 'B', '5']);

/** The fields the nightly build reads from one stop. Everything else is dropped. */
const slimStop = (l) => ({
  tiploc_code: l.tiploc_code,
  public_arrival: l.public_arrival || null,
  public_departure: l.public_departure || null,
  platform: l.platform || null,
  activity: l.activity || null,
});

/**
 * Stream the whole file, keeping what could run between `from` and `to`.
 *
 * For every station, not a few, so memory is the constraint. Three things keep it
 * down: a schedule whose dates miss the window is dropped as it arrives; a
 * permanent schedule that is not a passenger train is dropped (short-term ones are
 * kept whatever they are, because a cancellation carries no status and still has
 * to beat the permanent train); and each kept schedule keeps only its public stops
 * and the handful of fields the build reads.
 *
 * `from` should be a day before the first service date wanted: a sleeper in the
 * small hours left its origin the evening before.
 */
export async function readWindow(path, { knownCrs, darwin, from, to }) {
  const raw = [];
  let tiplocs = null;
  const byUid = new Map();
  const stats = { lines: 0, tiplocs: 0, schedules: 0, kept: 0, header: null };

  const input = createReadStream(path);
  const stream = path.endsWith('.gz') ? input.pipe(createGunzip()) : input;
  const lines = createInterface({ input: stream, crlfDelay: Infinity });

  for await (const line of lines) {
    stats.lines += 1;
    if (!line) continue;
    // Most lines are schedules; peek before paying for a parse of an association.
    if (line.startsWith('{"JsonAssociationV1"')) continue;
    const record = JSON.parse(line);

    if (record.JsonTimetableV1) {
      stats.header = record.JsonTimetableV1;
    } else if (record.TiplocV1) {
      stats.tiplocs += 1;
      raw.push(record.TiplocV1);
    } else if (record.JsonScheduleV1) {
      stats.schedules += 1;
      const s = record.JsonScheduleV1;
      if (s.transaction_type && s.transaction_type !== 'Create') continue;
      if (s.schedule_end_date < from || s.schedule_start_date > to) continue;
      if (s.CIF_stp_indicator === 'P' && !BOARD_STATUS.has(s.train_status)) continue;

      const segment = s.schedule_segment;
      const stops = (segment?.schedule_location ?? [])
        .filter((l) => l.public_arrival || l.public_departure)
        .map(slimStop);
      stats.kept += 1;
      list(byUid, s.CIF_train_uid).push({
        CIF_train_uid: s.CIF_train_uid,
        CIF_stp_indicator: s.CIF_stp_indicator,
        schedule_start_date: s.schedule_start_date,
        schedule_end_date: s.schedule_end_date,
        schedule_days_runs: s.schedule_days_runs,
        train_status: s.train_status,
        atoc_code: s.atoc_code || null,
        ...(segment && {
          schedule_segment: {
            signalling_id: segment.signalling_id || null,
            CIF_operating_characteristics: segment.CIF_operating_characteristics || null,
            schedule_location: stops,
          },
        }),
      });
    }
  }

  tiplocs = resolveStations(raw, knownCrs, darwin);
  return { tiplocs, byUid, stats };
}

/** "0612" -> "06:12", the shape Darwin's times take. */
const clockText = (hhmm) => `${hhmm.slice(0, 2)}:${hhmm.slice(2, 4)}`;

/**
 * One schedule on one run date, as the journey `scripts/lib/darwin-board.mjs` builds
 * boards from. Null when it is not a train the app shows.
 *
 * Deliberately the same shape `parseTimetable` hands `onJourney`, so a SCHEDULE day
 * and a Darwin day go through one board builder and cannot be packed differently.
 * The rules are Darwin's too:
 *
 *   - Times are public times, rolled over midnight whenever one reads earlier than
 *     the one before it, as `resolveTimes` does.
 *   - A stop with no station the app knows is dropped. The journey ends at its last
 *     known station, which then names the destination.
 *   - Who may board and alight comes from the activity codes, through the same
 *     `passengerUse`.
 *   - The service day is the one the first departure falls in, 03:00 to 02:59.
 *
 * `nameOf(crs, tiploc)` names a stop; Darwin's reference names are the ones to use,
 * so a destination reads the same on day 1 and day 2.
 *
 * `rid` is the run date and the UID, `20261217C01065`. A Darwin rid is fifteen
 * digits; a UID starts with a letter, so the two can never collide.
 */
export function journeyOf(schedule, runDate, tiplocs, nameOf = null) {
  if (!BOARD_STATUS.has(schedule.train_status)) return null;
  const segment = schedule.schedule_segment;
  if (!segment) return null;

  const calls = [];
  let previous = null;
  let dayOffset = 0;
  const stamp = (hhmm) => {
    if (!hhmm) return null;
    const minute = minutesOf(hhmm);
    if (previous !== null && minute < previous) dayOffset += 1;
    previous = minute;
    return `${addDays(runDate, dayOffset)}T${clockText(hhmm)}:00`;
  };

  for (const stop of segment.schedule_location) {
    // Stamped before the station check, so a midnight crossed at a stop the app
    // does not know is still counted.
    const arrivalInstant = stamp(stop.public_arrival);
    const departureInstant = stamp(stop.public_departure);
    const station = tiplocs.get(stop.tiploc_code);
    if (!station?.crs) continue;
    const use = darwinParse.passengerUse(stop.activity);
    calls.push({
      crs: station.crs,
      tiploc: stop.tiploc_code,
      name: nameOf?.(station.crs, stop.tiploc_code) ?? station.name,
      pta: stop.public_arrival ? clockText(stop.public_arrival) : null,
      ptd: stop.public_departure ? clockText(stop.public_departure) : null,
      arrivalInstant,
      departureInstant,
      platform: stop.platform,
      canBoard: use.canBoard,
      canAlight: use.canAlight,
    });
  }
  if (calls.length < 2) return null;

  // The terminus is an arrival, whatever the file says it does there.
  const last = calls.at(-1);
  last.ptd = null;
  last.departureInstant = null;

  const first = calls[0].departureInstant ?? calls[0].arrivalInstant;
  const serviceDate = Number(first.slice(11, 13)) < 3 ? addDays(first.slice(0, 10), -1) : first.slice(0, 10);

  return {
    rid: `${runDate.replaceAll('-', '')}${schedule.CIF_train_uid}`,
    uid: schedule.CIF_train_uid,
    trainId: segment.signalling_id,
    toc: schedule.atoc_code,
    isBus: BUS_STATUS.has(schedule.train_status),
    // `Q` in the operating characteristics: runs as required. Darwin's `qtrain`.
    isConditional: (segment.CIF_operating_characteristics ?? '').includes('Q'),
    originName: calls[0].name,
    destinationName: last.name,
    serviceDate,
    calls,
  };
}

/**
 * Every journey whose service day is one of `serviceDates`, handed to `onJourney`.
 *
 * Each UID is asked about every run date from the day before the first service date
 * to the last one: a train leaving its origin late the evening before can still
 * reach a station inside the first day's 03:00.
 */
export function scheduleJourneys({ byUid, tiplocs }, serviceDates, onJourney, { nameOf } = {}) {
  const wanted = new Set(serviceDates);
  const sorted = [...wanted].sort();
  const runDates = [];
  for (let d = addDays(sorted[0], -1); d <= sorted.at(-1); d = addDays(d, 1)) runDates.push(d);

  const stats = { journeys: 0, cancelled: 0 };
  for (const schedules of byUid.values()) {
    for (const runDate of runDates) {
      const schedule = scheduleOn(schedules, runDate);
      if (!schedule) continue;
      const journey = journeyOf(schedule, runDate, tiplocs, nameOf);
      if (!journey || !wanted.has(journey.serviceDate)) continue;
      stats.journeys += 1;
      onJourney(journey);
    }
  }
  return stats;
}

export const _internals = { minutesOf, setDownOnly, STP_ORDER, BOARD_STATUS };
