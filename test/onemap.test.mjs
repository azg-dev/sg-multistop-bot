import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient, OneMapError } from '../tgcloud/lib/onemap.js';

function res(status, body, headers = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    json: async () => body,
  };
}

const SEARCH_BODY = {
  found: 1,
  totalNumPages: 1,
  pageNum: 1,
  results: [
    {
      SEARCHVAL: 'FARRER PARK MRT STATION',
      ADDRESS: '250 RACE COURSE ROAD SINGAPORE 218703',
      BUILDING: 'FARRER PARK MRT STATION',
      ROAD_NAME: 'RACE COURSE ROAD',
      POSTAL: '218703',
      LATITUDE: '1.312543',
      LONGITUDE: '103.854213',
      X: '29931.3',
      Y: '32011.5',
    },
  ],
};

// Shape mirrors the documented sample response on
// https://www.onemap.gov.sg/apidocs/routing (read 2026-12-08), trimmed.
const ROUTE_BODY = {
  plan: {
    itineraries: [
      {
        duration: 2238,
        walkTime: 1129,
        transitTime: 925,
        waitingTime: 184,
        transfers: 1,
        fare: '1.77',
        legs: [
          {
            mode: 'WALK',
            transitLeg: false,
            distance: 669.63,
            duration: 629,
            from: { name: 'Origin', lon: 103.855, lat: 1.308 },
            to: { name: 'FARRER PARK MRT STATION', stopCode: 'NE8', lon: 103.854, lat: 1.3126 },
          },
          {
            mode: 'SUBWAY',
            transitLeg: true,
            route: 'NE',
            routeShortName: 'NE',
            routeLongName: 'NORTH EAST LINE',
            agencyName: 'SBS Transit',
            distance: 7115.75,
            duration: 714,
            from: { name: 'FARRER PARK MRT STATION', stopCode: 'NE8' },
            to: { name: 'HARBOURFRONT MRT STATION', stopCode: 'NE1' },
            intermediateStops: [{ name: 'LITTLE INDIA MRT STATION' }, { name: 'DHOBY GHAUT MRT STATION' }],
          },
        ],
      },
    ],
  },
};

test('login returns token and expiry', async () => {
  const client = createClient({
    fetchFn: async () => res(200, { access_token: 'jwt-abc', expiry_timestamp: 1781000000 }),
    paceMs: 0,
  });
  const out = await client.login('a@b.c', 'pw');
  assert.equal(out.token, 'jwt-abc');
  assert.equal(out.expiryTimestamp, 1781000000);
});

test('login throws on bad credentials', async () => {
  const client = createClient({ fetchFn: async () => res(200, {}), paceMs: 0 });
  await assert.rejects(() => client.login('a@b.c', 'wrong'), /login failed/);
});

test('search maps the OneMap fields', async () => {
  let seenUrl = '';
  const client = createClient({
    fetchFn: async (url) => {
      seenUrl = url;
      return res(200, SEARCH_BODY);
    },
    paceMs: 0,
  });
  const hits = await client.search('tok', 'farrer park mrt');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].name, 'FARRER PARK MRT STATION');
  assert.equal(hits[0].postal, '218703');
  assert.ok(Math.abs(hits[0].lat - 1.312543) < 1e-9);
  assert.ok(seenUrl.includes('searchVal=farrer+park+mrt'));
  assert.ok(seenUrl.includes('returnGeom=Y'));
});

test('route normalizes itinerary legs', async () => {
  const client = createClient({ fetchFn: async () => res(200, ROUTE_BODY), paceMs: 0 });
  const it = await client.route('tok', {
    start: { lat: 1.3081, lon: 103.8551 },
    end: { lat: 1.274, lon: 103.8013 },
    routeType: 'pt',
    mode: 'TRANSIT',
    date: '12-08-2026',
    time: '10:00:00',
  });
  assert.equal(it.durationSec, 2238);
  assert.equal(it.fare, '1.77');
  assert.equal(it.legs.length, 2);
  assert.equal(it.legs[0].mode, 'WALK');
  assert.equal(it.legs[1].route, 'NE');
  assert.equal(it.legs[1].fromCode, 'NE8');
  assert.equal(it.legs[1].toCode, 'NE1');
  assert.equal(it.legs[1].stops, 2);
});

test('route: pt requests carry mode/date/time; drive requests do not', async () => {
  const urls = [];
  const client = createClient({
    fetchFn: async (url) => {
      urls.push(url);
      return res(200, ROUTE_BODY);
    },
    paceMs: 0,
  });
  const pts = { start: { lat: 1.3, lon: 103.8 }, end: { lat: 1.31, lon: 103.81 } };
  await client.route('tok', { ...pts, routeType: 'pt', mode: 'BUS', date: '12-08-2026', time: '09:00:00' });
  assert.ok(urls[0].includes('mode=BUS'));
  assert.ok(urls[0].includes('date=12-08-2026'));
  assert.ok(urls[0].includes('routeType=pt'));

  await client.route('tok', { ...pts, routeType: 'drive' });
  assert.ok(urls[1].includes('routeType=drive'));
  assert.ok(!urls[1].includes('mode='));
  assert.ok(!urls[1].includes('date='));
});

test('route returns null on 404 (no route)', async () => {
  const client = createClient({ fetchFn: async () => res(404, { error: 'No route found' }), paceMs: 0 });
  const out = await client.route('tok', {
    start: { lat: 1.3, lon: 103.8 },
    end: { lat: 1.31, lon: 103.81 },
    routeType: 'walk',
  });
  assert.equal(out, null);
});

test('401/403 raise a TOKEN error', async () => {
  const client = createClient({ fetchFn: async () => res(401, {}), paceMs: 0 });
  await assert.rejects(
    () => client.search('bad', 'x'),
    (e) => e instanceof OneMapError && e.code === 'TOKEN'
  );
});

test('429 is retried once, honoring Retry-After, then given up', async () => {
  const calls = [];
  const sleeps = [];
  const client = createClient({
    fetchFn: async (url) => {
      calls.push(url);
      return res(429, {}, { 'retry-after': '2' });
    },
    sleep: async (ms) => sleeps.push(ms),
    paceMs: 0,
  });
  await assert.rejects(() => client.search('tok', 'x'), OneMapError);
  assert.equal(calls.length, 2); // exactly one retry
  assert.deepEqual(sleeps, [2000]); // Retry-After: 2
});

test('pacing spaces out calls', async () => {
  const sleeps = [];
  const client = createClient({
    fetchFn: async () => res(200, SEARCH_BODY),
    sleep: async (ms) => sleeps.push(ms),
    paceMs: 100,
  });
  await client.search('t', 'a');
  await client.search('t', 'b');
  await client.search('t', 'c');
  assert.equal(sleeps.length, 2); // first call unpaced
  for (const s of sleeps) assert.ok(s > 0 && s <= 100, `pace ${s}`);
});
