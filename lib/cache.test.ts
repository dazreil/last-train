import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  callsKey,
  getCachedCalls,
  getCachedLineUp,
  getCachedLocations,
  setCachedCalls,
  setCachedLineUp,
  setCachedLocations,
} from './cache.ts';

/**
 * The two per-service caches must not be able to see each other.
 *
 * `/api/trains` stores raw RTT `locations`; `/api/v2/service` stores a rendered
 * `ServiceCalls`. Both key on the same `gb-nr:…` identity, and the accessor used to be
 * generic over an unconstrained `T` — so whichever route wrote first handed its shape to
 * the other, typed as the shape it expected. Nothing checked the cast.
 *
 * It surfaced as the app reporting "the server sent something this version cannot read",
 * intermittently, depending on which route had run in that process first. Both orders
 * are exercised here because only one was ever observed, and the reverse corrupts route
 * labelling silently rather than loudly.
 */

const locations = [{ location: { description: 'Upminster' } }];
const calls = { serviceId: 'x', headcode: '2W33', calls: [] };

test('locations written first are not served as calls', async () => {
  const id = 'gb-nr:Y65292:2026-08-09';
  await setCachedLocations(id, locations, 60);

  assert.equal(await getCachedCalls(id), null, 'a calls lookup must not see the locations entry');
  assert.deepEqual((await getCachedLocations<typeof locations>(id))?.value, locations);
});

test('calls written first are not served as locations', async () => {
  const id = 'gb-nr:AAAAA:2026-08-09';
  await setCachedCalls(id, calls, 60);

  assert.equal(await getCachedLocations(id), null, 'a locations lookup must not see the calls entry');
  assert.deepEqual((await getCachedCalls<typeof calls>(id))?.value, calls);
});

/** Both routes may legitimately have cached the same train. Neither should evict the other. */
test('both shapes coexist for one service', async () => {
  const id = 'gb-nr:BBBBB:2026-08-09';
  await setCachedLocations(id, locations, 60);
  await setCachedCalls(id, calls, 60);

  assert.deepEqual((await getCachedLocations<typeof locations>(id))?.value, locations);
  assert.deepEqual((await getCachedCalls<typeof calls>(id))?.value, calls);
});

test('a Darwin stop list is kept per boarding station, so one station cannot overwrite another', () => {
  assert.equal(callsKey('ab12cd'), 'calls:ab12cd');
  assert.equal(callsKey('ab12cd', 'upm'), 'calls:ab12cd@UPM');
  assert.notEqual(callsKey('ab12cd', 'UPM'), callsKey('ab12cd', 'BSO'));
  assert.equal(callsKey('ab12cd', null), 'calls:ab12cd');
});

/**
 * Saving a key that is already in a full store must not push a different key out.
 *
 * The write used to make room before it checked: with the store full, it threw out the
 * oldest entry and then overwrote the existing key in place. One entry was lost for
 * nothing, and the store shrank by one each time. The line-up store holds eight.
 */
test('saving an existing key in a full store keeps every other key', async () => {
  const keys = Array.from({ length: 8 }, (_, i) => `overwrite-${i}`);
  for (const key of keys) await setCachedLineUp(key, key, 60);

  await setCachedLineUp('overwrite-3', 'again', 60);

  for (const key of keys) {
    assert.notEqual(await getCachedLineUp(key), null, `${key} must still be cached`);
  }
  assert.equal((await getCachedLineUp<string>('overwrite-3'))?.value, 'again');
});

/** A saved key counts as just used, so new keys push out older ones first. */
test('saving an existing key makes it the most recently used', async () => {
  const keys = Array.from({ length: 8 }, (_, i) => `recency-${i}`);
  for (const key of keys) await setCachedLineUp(key, key, 60);

  await setCachedLineUp('recency-1', 'again', 60);
  await setCachedLineUp('recency-new-a', 'new', 60);
  await setCachedLineUp('recency-new-b', 'new', 60);

  assert.notEqual(await getCachedLineUp('recency-1'), null, 'the key just saved must stay');
  assert.equal(await getCachedLineUp('recency-0'), null, 'the oldest key goes first');
  assert.equal(await getCachedLineUp('recency-2'), null, 'then the next oldest');
});
