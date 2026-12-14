import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { readSchedule, runsOn, scheduleOn, departuresAt, boardFor, resolveStations } from './nr-schedule.mjs';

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
