import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { readSchedule, readWindow, runsOn, scheduleOn, departuresAt, boardFor, resolveStations, journeyOf, scheduleJourneys } from './nr-schedule.mjs';
import { buildBoards } from './darwin-board.mjs';

const tiplocs = new Map([
  ['SOTEND', { crs: 'SOC', name: 'Southend Central' }],
  ['LEIGHOS', { crs: 'LES', name: 'Leigh-on-Sea' }],
  ['BARKING', { crs: 'BKG', name: 'Barking' }],
  ['FENCHRS', { crs: 'FST', name: 'London Fenchurch Street' }],
]);

/** A c2c-shaped train, Southend to Fenchurch Street. */
function train({ uid = 'C12345', stp = 'P', from = '2026-12-01', to = '2026-12-31', days = '1111111', status = 'P', dep = '2330', activity = 'TB', stops } = {}) {
  return {
    CIF_train_uid: uid,
    CIF_stp_indicator: stp,
    schedule_start_date: from,
    schedule_end_date: to,
    schedule_days_runs: days,
    train_status: status,
    atoc_code: 'CC',
    transaction_type: 'Create',
    schedule_segment: stp === 'C' ? {} : {
      signalling_id: '1A99',
      schedule_location: stops ?? [
        { location_type: 'LO', tiploc_code: 'SOTEND', departure: dep, public_departure: dep, platform: '2', activity },
        { location_type: 'LI', tiploc_code: 'LEIGHOS', arrival: '2340', departure: '2341', public_arrival: '2340', public_departure: '2341', activity: 'T ' },
        { location_type: 'LI', tiploc_code: 'BARKING', arrival: '0010', departure: '0011', public_arrival: '0010', public_departure: '0011', activity: 'T ' },
        { location_type: 'LT', tiploc_code: 'FENCHRS', arrival: '0025', public_arrival: '0025', activity: 'TF' },
      ],
    },
  };
}

test('the day mask counts from Monday', () => {
  // 2026-12-14 is a Monday, 2026-12-20 a Sunday.
  assert.equal(runsOn(train({ days: '1000000' }), '2026-12-14'), true);
  assert.equal(runsOn(train({ days: '1000000' }), '2026-12-15'), false);
  assert.equal(runsOn(train({ days: '0000001' }), '2026-12-20'), true);
  assert.equal(runsOn(train({ from: '2026-12-15' }), '2026-12-14'), false);
});

test('an overlay beats the permanent schedule and a cancellation beats both', () => {
  const permanent = train();
  const overlay = train({ stp: 'O', from: '2026-12-16', to: '2026-12-16', dep: '2335' });
  const cancel = train({ stp: 'C', from: '2026-12-17', to: '2026-12-17' });
  const list = [permanent, overlay, cancel];

  assert.equal(scheduleOn(list, '2026-12-15'), permanent);
  assert.equal(scheduleOn(list, '2026-12-16'), overlay);
  assert.equal(scheduleOn(list, '2026-12-17'), null);
});

test('times after midnight keep counting up', () => {
  const [barking] = departuresAt(train(), '2026-12-15', 'BKG', tiplocs);
  assert.equal(barking.dep, 1440 + 11);
  assert.equal(barking.destinationCrs, 'FST');
  assert.equal(barking.headcode, '1A99');
});

test('the terminus, a set-down-only stop and freight are not departures', () => {
  assert.deepEqual(departuresAt(train(), '2026-12-15', 'FST', tiplocs), []);
  assert.deepEqual(departuresAt(train({ activity: 'D ' }), '2026-12-15', 'SOC', tiplocs), []);
  assert.deepEqual(departuresAt(train({ status: 'F' }), '2026-12-15', 'SOC', tiplocs), []);
});

test('a train after midnight belongs to the service day before', () => {
  const late = train({ uid: 'C00001' });
  const early = train({ uid: 'C00002', dep: '0130', stops: [
    { location_type: 'LO', tiploc_code: 'SOTEND', departure: '0130', public_departure: '0130', activity: 'TB' },
    { location_type: 'LT', tiploc_code: 'FENCHRS', arrival: '0230', public_arrival: '0230', activity: 'TF' },
  ] });
  const byUid = new Map([[late.CIF_train_uid, [late]], [early.CIF_train_uid, [early]]]);

  // The 01:30 that leaves on the 16th is the last of the 15th's service day.
  const board = boardFor({ byUid, tiplocs }, 'SOC', '2026-12-15');
  assert.deepEqual(board.map((d) => [d.uid, d.runDate, d.dep]), [
    ['C00001', '2026-12-15', 23 * 60 + 30],
    ['C00002', '2026-12-16', 1440 + 90],
  ]);
});

test('the reader keeps only schedules at the wanted stations', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nr-schedule-'));
  const file = join(dir, 'extract.json.gz');
  const lines = [
    { JsonTimetableV1: { classification: 'public', timestamp: 1765670400 } },
    ...[...tiplocs].map(([code, t]) => ({ TiplocV1: { tiploc_code: code, crs_code: t.crs, tps_description: t.name } })),
    { JsonScheduleV1: train({ uid: 'C11111' }) },
    { JsonScheduleV1: train({ uid: 'C11111', stp: 'C', from: '2026-12-17', to: '2026-12-17' }) },
    { JsonScheduleV1: train({ uid: 'C22222', stp: 'C', from: '2026-12-17', to: '2026-12-17' }) },
    // Engineering works: on the 18th the train runs from Leigh and never calls at Southend.
    { JsonScheduleV1: train({ uid: 'C11111', stp: 'O', from: '2026-12-18', to: '2026-12-18', stops: [
      { location_type: 'LO', tiploc_code: 'LEIGHOS', departure: '2341', public_departure: '2341' },
      { location_type: 'LT', tiploc_code: 'FENCHRS', arrival: '0025', public_arrival: '0025' },
    ] }) },
    { JsonScheduleV1: train({ uid: 'C33333', stops: [
      { location_type: 'LO', tiploc_code: 'BARKING', departure: '1000', public_departure: '1000' },
      { location_type: 'LT', tiploc_code: 'FENCHRS', arrival: '1015', public_arrival: '1015' },
    ] }) },
    { EOF: true },
  ];
  writeFileSync(file, gzipSync(lines.map((l) => JSON.stringify(l)).join('\n')));

  const extract = await readSchedule(file, { crsCodes: ['SOC'] });
  assert.deepEqual([...extract.byUid.keys()], ['C11111']);
  assert.equal(extract.byUid.get('C11111').length, 3);
  assert.equal(extract.stats.tiplocs, 4);

  // The overlay that avoids Southend was kept, so it still takes the train off the board.
  assert.equal(boardFor(extract, 'SOC', '2026-12-16').length, 1);
  assert.equal(boardFor(extract, 'SOC', '2026-12-17').length, 0);
  assert.equal(boardFor(extract, 'SOC', '2026-12-18').length, 0);
});

test('every TIPLOC of a large station resolves to it, and a tie is refused', () => {
  const t = (tiploc_code, crs_code, stanox, tps_description) => ({ tiploc_code, crs_code, stanox, tps_description });
  const map = resolveStations([
    t('CLPHMJN', 'CLJ', '87219', 'CLAPHAM JUNCTION'),
    t('CLPHMJC', null, '87219', 'CLAPHAM JUNCTION'),
    t('CLPHMJW', null, '87219', 'CLAPHAM JUNCTION'),
    t('UPMNSTR', 'UPM', '51351', 'UPMINSTER'),
    t('UPMNSP6', 'XUP', '50392', 'UPMINSTER'),
    t('UPMNLT', 'ZUM', '51353', 'UPMINSTER L.T.'),
    t('NEWPORT', 'NWP', '11111', 'NEWPORT'),
    t('NEWPTEX', 'NWE', '22222', 'NEWPORT'),
    t('NEWPSDG', null, '33333', 'NEWPORT'),
  ], new Set(['CLJ', 'UPM', 'NWP', 'NWE']));

  assert.deepEqual(['CLPHMJN', 'CLPHMJC', 'CLPHMJW'].map((k) => map.get(k).crs), ['CLJ', 'CLJ', 'CLJ']);
  assert.equal(map.get('CLPHMJC').via, 'stanox');
  assert.equal(map.get('UPMNSP6').crs, 'UPM');
  assert.equal(map.get('UPMNSP6').via, 'name');
  // The Underground platforms are not a National Rail station.
  assert.equal(map.get('UPMNLT').crs, null);
  // Two stations share the description: no guess.
  assert.equal(map.get('NEWPSDG').crs, null);
});

test("Darwin's reference names a platform group the extract leaves bare", () => {
  const darwin = new Map([['LIVSTLL', { crs: 'LST', name: 'London Liverpool Street' }], ['ZZZZZ', { crs: 'ZZZ', name: 'Nowhere' }]]);
  const map = resolveStations([
    { tiploc_code: 'LIVST', crs_code: 'LST', stanox: '52748', tps_description: 'LONDON LIVERPOOL STREET' },
    { tiploc_code: 'LIVSTLL', crs_code: 'LSX', stanox: '52745', tps_description: 'LIVERPOOL ST CROSSRAIL' },
    { tiploc_code: 'ZZZZZ', crs_code: null, stanox: null, tps_description: 'NOWHERE' },
  ], new Set(['LST']), darwin);

  assert.deepEqual(map.get('LIVSTLL'), { crs: 'LST', name: 'London Liverpool Street', via: 'darwin' });
  // A Darwin CRS the app does not know is not used.
  assert.equal(map.get('ZZZZZ').crs, null);
});

/* ------------------------------------------------------- the nightly build */

test('a journey has the shape the Darwin board builder reads', () => {
  const j = journeyOf(train(), '2026-12-15', tiplocs, (crs) => `name of ${crs}`);
  assert.equal(j.rid, '20261215C12345');
  assert.equal(j.serviceDate, '2026-12-15');
  assert.equal(j.toc, 'CC');
  assert.equal(j.destinationName, 'name of FST');
  assert.deepEqual(j.calls.map((c) => c.crs), ['SOC', 'LES', 'BKG', 'FST']);
  // Rolled over midnight between Leigh and Barking.
  assert.equal(j.calls[2].departureInstant, '2026-12-16T00:11:00');
  assert.equal(j.calls.at(-1).departureInstant, null);
});

test('a train leaving before 03:00 belongs to the service day before', () => {
  const j = journeyOf(train({ dep: '0130', stops: [
    { tiploc_code: 'SOTEND', public_departure: '0130', activity: 'TB' },
    { tiploc_code: 'FENCHRS', public_arrival: '0230', activity: 'TF' },
  ] }), '2026-12-16', tiplocs);
  assert.equal(j.serviceDate, '2026-12-15');
});

test('a station the app does not know is dropped, but its midnight still counts', () => {
  const j = journeyOf(train({ stops: [
    { tiploc_code: 'SOTEND', public_departure: '2350', activity: 'TB' },
    { tiploc_code: 'NOWHERE', public_arrival: '0005', public_departure: '0006', activity: 'T ' },
    { tiploc_code: 'BARKING', public_arrival: '0010', public_departure: '0011', activity: 'T ' },
    { tiploc_code: 'MYSTERY', public_arrival: '0030', activity: 'TF' },
  ] }), '2026-12-15', tiplocs);
  assert.deepEqual(j.calls.map((c) => c.crs), ['SOC', 'BKG']);
  assert.equal(j.calls[1].arrivalInstant, '2026-12-16T00:10:00');
  assert.equal(j.destinationName, 'Barking');
});

test('runs-as-required, buses and ships', () => {
  const q = train();
  q.schedule_segment.CIF_operating_characteristics = 'DQ';
  assert.equal(journeyOf(q, '2026-12-15', tiplocs).isConditional, true);
  assert.equal(journeyOf(train(), '2026-12-15', tiplocs).isConditional, false);
  assert.equal(journeyOf(train({ status: 'B' }), '2026-12-15', tiplocs).isBus, true);
  assert.equal(journeyOf(train({ status: 'S' }), '2026-12-15', tiplocs), null);
  assert.equal(journeyOf(train({ status: 'F' }), '2026-12-15', tiplocs), null);
});

test('boards from the extract: overlays, cancellations, set-down stops', () => {
  const byUid = new Map([
    ['C12345', [train(), train({ stp: 'C', from: '2026-12-17', to: '2026-12-17' })]],
    ['C99999', [train({ uid: 'C99999', dep: '2200', stops: [
      { tiploc_code: 'SOTEND', public_departure: '2200', activity: 'TB' },
      { tiploc_code: 'LEIGHOS', public_arrival: '2205', public_departure: '2206', activity: 'D ' },
      { tiploc_code: 'FENCHRS', public_arrival: '2300', activity: 'TF' },
    ] })]],
  ]);
  const builder = buildBoards();
  const stats = scheduleJourneys({ byUid, tiplocs }, ['2026-12-16', '2026-12-17'], (j) => builder.add(j));
  const boards = builder.finish();

  assert.equal(stats.journeys, 3); // C12345 on the 16th, C99999 on both days
  assert.deepEqual(boards.get('SOC|2026-12-16').departures.map((d) => d.dep), [1320, 1410]);
  assert.deepEqual(boards.get('SOC|2026-12-17').departures.map((d) => d.rid), ['20261217C99999']);
  // Set down only at Leigh: not on Leigh's board.
  assert.deepEqual(boards.get('LES|2026-12-16').departures.map((d) => d.rid), ['20261216C12345']);
  // The 23:30 reaches Barking at 00:11 the next morning, on the 16th's board.
  assert.equal(boards.get('BKG|2026-12-16').departures[0].dep, 1440 + 11);
});

test('the window reader drops what cannot run and keeps cancellations', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nr-window-'));
  const path = join(dir, 'w.json.gz');
  const rows = [
    { JsonTimetableV1: { timestamp: 1 } },
    { TiplocV1: { tiploc_code: 'SOTEND', crs_code: 'SOC', description: 'Southend Central' } },
    { TiplocV1: { tiploc_code: 'FENCHRS', crs_code: 'FST', description: 'London Fenchurch Street' } },
    { JsonAssociationV1: { main_train_uid: 'C1', assoc_train_uid: 'C2' } },
    { JsonScheduleV1: train({ uid: 'C1' }) },
    { JsonScheduleV1: train({ uid: 'C2', from: '2026-11-01', to: '2026-11-30' }) },
    { JsonScheduleV1: train({ uid: 'C3', status: 'F' }) },
    { JsonScheduleV1: { ...train({ uid: 'C1', stp: 'C', from: '2026-12-17', to: '2026-12-17' }), train_status: ' ' } },
    { EOF: true },
  ];
  writeFileSync(path, gzipSync(rows.map((r) => JSON.stringify(r)).join('\n')));
  const ex = await readWindow(path, { from: '2026-12-15', to: '2026-12-18' });
  assert.deepEqual([...ex.byUid.keys()], ['C1']);
  assert.equal(ex.byUid.get('C1').length, 2);
  assert.equal(scheduleOn(ex.byUid.get('C1'), '2026-12-17'), null);
  // Public stops only, slimmed.
  assert.deepEqual(Object.keys(ex.byUid.get('C1')[0].schedule_segment.schedule_location[0]).sort(),
    ['activity', 'platform', 'public_arrival', 'public_departure', 'tiploc_code']);
});
