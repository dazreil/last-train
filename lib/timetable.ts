import 'server-only';

import { sharedRedis } from './cache.ts';
import { findStationByCrs } from './nationalStations.ts';
import {
  ageSecondsOf,
  boardKey,
  dayKey,
  decodeBoard,
  indexKey,
  judgeMissingBoard,
  META_KEY,
  type MissingBoard,
  toNormalizedService,
  unpackBoard,
  type TimetableMeta,
} from './timetablePacking.ts';
import type { NormalizedService } from './darwin.ts';

/**
 * Reading the ingested Darwin timetable.
 *
 * `DARWIN-INGEST.md` §3 stage 3. This module **reads**. It never fetches from
 * S3, never parses XML and never writes: the daily job writes, the app reads,
 * and keeping that one-way is what stops a request path acquiring credentials
 * that can rewrite every board the app serves.
 *
 * It returns `NormalizedService[]` — the same type `lib/darwin.ts` produces from
 * a live board — so a route can be handed a timetable board without learning a
 * second vocabulary. That is the whole point of the shape chosen in stage 2.
 *
 * **What it does not do is pretend.** A board that is missing, or a store that
 * was never configured, comes back said out loud rather than as an empty array.
 * The fault this ingest exists to remove was a silent one: a refused request
 * left Fast Train short with no message. Returning `[]` for "I do not know"
 * would rebuild that fault behind a new door.
 */

/**
 * When a snapshot stops being trustworthy.
 *
 * Darwin generates the file once a day, at about 02:05, and it covers that day and
 * the next. So a snapshot is good for 48 hours: past that it no longer holds today,
 * which means at least one publish was missed, or the delivery stopped — the
 * likeliest way this ingest dies, because a new version of the data product silently
 * unlinks the destination and nothing errors. Age is the signal that catches it; a job
 * exiting zero having found nothing new looks exactly like a healthy one.
 *
 * **Not thirty, which it was.** GitHub starts the nightly job four to seven hours
 * late, every day (measured 11–20 October 2026), so the file was always past thirty
 * hours for a while each morning. Fast Train then told people its times were a day
 * and a half old, and the health check failed, while the times were perfectly good.
 */
export const STALE_AFTER_SECONDS = 48 * 60 * 60;

export type TimetableResult =
  /** A board, with how old the snapshot behind it is. */
  | { status: 'ok'; services: NormalizedService[]; meta: TimetableMeta; ageSeconds: number }
  /** The snapshot is readable but older than `STALE_AFTER_SECONDS`. */
  | { status: 'stale'; services: NormalizedService[]; meta: TimetableMeta; ageSeconds: number }
  /** No shared store is configured. Local development, or a deployment without one. */
  | { status: 'unconfigured' }
  /**
   * The store answered, but holds no board for that station and day, and cannot prove
   * the station has no trains. `reason` says which: see `MissingBoard`. (`empty` is never
   * here — a proven empty day comes back `ok` with no services.) `meta` is null when no
   * snapshot has been published at all.
   */
  | { status: 'missing'; meta: TimetableMeta | null; reason: Exclude<MissingBoard, 'empty'> | 'unpublished' }
  /** The store failed. Distinct from empty, because the caller must not cache it. */
  | { status: 'error'; message: string };

/** True once per build, so a broken store is logged once rather than per request. */
let warned = false;
function note(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (!warned) {
    warned = true;
    console.warn(`Timetable store unavailable. ${message}`);
  }
  return message;
}

async function readMeta(): Promise<TimetableMeta | null> {
  const redis = sharedRedis();
  if (!redis) return null;
  return (await redis.get<TimetableMeta>(META_KEY)) ?? null;
}

/** A stop's name as the app knows it, falling back to the code for one it does not. */
const nameOf = (crs: string): string => findStationByCrs(crs)?.name ?? crs;

/**
 * Every departure from `crs` on `serviceDate`, in departure order.
 *
 * One read. The board already carries each train's onward calls, which is the
 * trade stage 2 measured and took: three times the bytes to avoid a request per
 * train.
 */
export async function timetableBoard(
  crs: string,
  serviceDate: string,
  now: Date = new Date()
): Promise<TimetableResult> {
  const redis = sharedRedis();
  if (!redis) return { status: 'unconfigured' };

  try {
    // Meta first, then the board it names. Read together, a publish landing between the
    // two reads could pair a board from one snapshot with the description of another.
    const meta = await readMeta();
    if (!meta) return { status: 'missing', meta: null, reason: 'unpublished' };

    const snapshotId = meta.keyed === 'snapshot' ? meta.timetableId : null;
    // Two layouts: one hash per day of gzipped boards, or, before that, one key per
    // board of packed text. Meta says which, so a snapshot of either reads correctly.
    const hashed = meta.layout === 'day-hash' && snapshotId;
    const packed = hashed
      ? await redis.hget<string>(dayKey(snapshotId, serviceDate), crs.toUpperCase())
      : await redis.get<string>(boardKey(crs, serviceDate, snapshotId));
    const ageSeconds = ageSecondsOf(meta, now);
    const status = ageSeconds > STALE_AFTER_SECONDS ? 'stale' : 'ok';

    if (!packed) {
      const index = snapshotId ? await redis.get<string>(indexKey(snapshotId, serviceDate)) : null;
      const verdict = judgeMissingBoard(meta, index, crs, serviceDate);
      // Proven: the day is covered and this station has no trains in it.
      if (verdict === 'empty') return { status, services: [], meta, ageSeconds };
      return { status: 'missing', meta, reason: verdict };
    }

    const services = (hashed ? decodeBoard(packed) : unpackBoard(packed)).map((departure) =>
      toNormalizedService(departure, crs.toUpperCase(), serviceDate, meta.operators ?? {}, nameOf)
    );
    return { status, services, meta, ageSeconds };
  } catch (error) {
    return { status: 'error', message: note(error) };
  }
}

/**
 * What the store holds, without reading a board.
 *
 * For the health check stage 7 leans on. It reports the snapshot's age rather
 * than whether the last job succeeded, for the reason given on
 * `STALE_AFTER_SECONDS`.
 */
export async function timetableStatus(now: Date = new Date()): Promise<
  | { configured: false }
  /** `error` when the store failed, rather than answered with nothing. */
  | { configured: true; meta: null; error?: boolean }
  | { configured: true; meta: TimetableMeta; ageSeconds: number; stale: boolean }
> {
  if (!sharedRedis()) return { configured: false };
  try {
    const meta = await readMeta();
    if (!meta) return { configured: true, meta: null };
    const ageSeconds = ageSecondsOf(meta, now);
    return { configured: true, meta, ageSeconds, stale: ageSeconds > STALE_AFTER_SECONDS };
  } catch (error) {
    note(error);
    return { configured: true, meta: null, error: true };
  }
}
