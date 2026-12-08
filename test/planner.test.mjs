import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '../tgcloud/lib/onemap.js';
import { plan, formatPlan } from '../tgcloud/lib/planner.js';

function res(status, body) {
  return { status, ok: status >= 200 && status < 300, headers: { get: () => null }, json: async () => body };
}

const PLACES = {
  alpha: { name: 'ALPHA PLACE', lat: 1.3081, lon: 103.8551 },
  bravo: { name: 'BRAVO HUB', lat: 1.3, lon: 103.8 },
  charlie: { name: 'CHARLIE POINT', lat: 1.274, lon: 103.8013 },
};

function searchBody(q) {
  const p = PLACES[q.toLowerCase()];
  if (!p) return { found: 0, totalNumPages: 0, pageNum: 1, results: [] };
  return {
    found: 1,
    totalNumPages: 1,
    pageNum: 1,
    results: [
      {
        SEARCHVAL: p.name,
        ADDRESS: '1 TEST ROAD SINGAPORE 123456',
        BUILDING: p.name,
        ROAD_NAME: 'TEST ROAD',
        POSTAL: '123456',
        LATITUDE: String(p.lat),
        LONGITUDE: String(p.lon),
      },
    ],
  };
}

function routeBody(durationSec) {
  return {
    plan: {
      itineraries: [
        {
          duration: durationSec,
          fare: '1.50',
          transfers: 0,
          legs: [
            {
              mode: 'WALK',
              transitLeg: false,
              distance: 300,
              duration: 240,
              from: { name: 'Origin' },
              to: { name: 'X MRT STATION', stopCode: 'NE8' },
            },
            {
              mode: 'SUBWAY',
              transitLeg: true,
              route: 'NE',
              routeShortName: 'NE',
              routeLongName: 'NORTH EAST LINE',
              agencyName: 'SBS Transit',
              distance: 5000,
              duration: 700,
              from: { name: 'X MRT STATION', stopCode: 'NE8' },
              to: { name: 'Y MRT STATION', stopCode: 'NE1' },
              intermediateStops: [{}, {}, {}],
            },
          ],
        },
      ],
    },
  };
}

// Scripted OneMap: search resolves PLACES; route durations come from a
// caller-supplied matrix keyed on "latA,lonA>latB,lonB".
function scriptedFetch(durations) {
  const calls = { search: 0, route: 0 };
  const fetchFn = async (url) => {
    if (url.includes('elastic/search')) {
      calls.search++;
      const q = new URL(url).searchParams.get('searchVal');
      return res(200, searchBody(q));
    }
    if (url.includes('routingsvc/route')) {
      calls.route++;
      const u = new URL(url).searchParams;
      const key = `${u.get('start')}>${u.get('end')}`;
      const d = durations[key] ?? 900;
      return res(200, routeBody(d));
    }
    throw new Error('unexpected URL ' + url);
  };
  return { fetchFn, calls };
}

test('plan: geocodes, orders, routes and formats', async () => {
  const { fetchFn } = scriptedFetch({});
  const client = createClient({ fetchFn, paceMs: 0 });
  const out = await plan({
    client,
    token: 'tok',
    stops: [{ label: 'alpha' }, { label: 'bravo' }, { label: 'charlie' }],
    mode: 'transit',
    nowMs: Date.UTC(2026, 11, 8, 2, 0, 0),
  });
  assert.equal(out.ok, true);
  assert.equal(out.ordered.length, 3);
  assert.equal(out.ordered[0].label, 'ALPHA PLACE'); // first stop stays first
  assert.match(out.text, /Route for 3 stops \(MRT \+ bus\)/);
  assert.match(out.text, /🚇 MRT NE NE8 → NE1 \(12 min, 3 stops\)/);
  assert.match(out.text, /Total: 30 min/); // 2 legs x 900 s
  assert.match(out.text, /~\$3\.00 fares/);
});

test('plan: pins skip geocoding; unresolvable stops are reported', async () => {
  const { fetchFn, calls } = scriptedFetch({});
  const client = createClient({ fetchFn, paceMs: 0 });
  const out = await plan({
    client,
    token: 'tok',
    stops: [
      { label: 'pin 1.30,103.80', lat: 1.3, lon: 103.8 },
      { label: 'nowhereville' },
      { label: 'alpha' },
    ],
    mode: 'transit',
  });
  assert.equal(out.ok, true); // 2 resolved is enough
  assert.deepEqual(out.failed, ['nowhereville']);
  assert.equal(calls.search, 2); // pin skipped, 2 labels searched
  assert.match(out.text, /Could not find: nowhereville/);
});

test('plan: fails cleanly when fewer than 2 stops resolve', async () => {
  const { fetchFn } = scriptedFetch({});
  const client = createClient({ fetchFn, paceMs: 0 });
  const out = await plan({
    client,
    token: 'tok',
    stops: [{ label: 'nowhereville' }, { label: 'alsonowhere' }],
    mode: 'transit',
  });
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'geocode');
  assert.equal(out.failed.length, 2);
});

test('plan: optimize orders by travel time, not distance', async () => {
  // Pins: A(1.30,103.80), B(1.31,103.80) 1.1 km north, C(1.30,103.81) 1.1 km
  // east. Geographically A-B-C and A-C-B are equal, but the scripted matrix
  // makes A-C-B much faster.
  const A = '1.3,103.8';
  const B = '1.31,103.8';
  const C = '1.3,103.81';
  const durations = {
    [`${A}>${B}`]: 5000,
    [`${B}>${A}`]: 5000,
    [`${A}>${C}`]: 600,
    [`${C}>${A}`]: 600,
    [`${B}>${C}`]: 5000,
    [`${C}>${B}`]: 600,
  };
  const { fetchFn, calls } = scriptedFetch(durations);
  const client = createClient({ fetchFn, paceMs: 0 });
  const out = await plan({
    client,
    token: 'tok',
    stops: [
      { label: 'A', lat: 1.3, lon: 103.8 },
      { label: 'B', lat: 1.31, lon: 103.8 },
      { label: 'C', lat: 1.3, lon: 103.81 },
    ],
    mode: 'transit',
    optimize: true,
  });
  assert.equal(out.ok, true);
  assert.deepEqual(out.ordered.map((s) => s.label), ['A', 'C', 'B']);
  assert.match(out.text, /ordered by real travel time/);
  // 3 stops: 6 matrix calls + 2 leg calls.
  assert.equal(calls.route, 8);
});

test('plan: roundtrip adds the leg back to the start', async () => {
  const { fetchFn } = scriptedFetch({});
  const client = createClient({ fetchFn, paceMs: 0 });
  const out = await plan({
    client,
    token: 'tok',
    stops: [
      { label: 'A', lat: 1.3, lon: 103.8 },
      { label: 'B', lat: 1.31, lon: 103.8 },
      { label: 'C', lat: 1.3, lon: 103.81 },
    ],
    mode: 'transit',
    roundtrip: true,
  });
  assert.equal(out.legs.length, 3); // 3 stops, loop
  assert.match(out.text, /Back to 1\. A/);
  assert.match(out.text, /round trip/);
});

test('plan: a pair with no route is marked, not fatal', async () => {
  const fetchFn = async (url) => {
    if (url.includes('elastic/search')) return res(200, searchBody('alpha'));
    return res(404, { error: 'No route found between the specified locations' });
  };
  const client = createClient({ fetchFn, paceMs: 0 });
  const out = await plan({
    client,
    token: 'tok',
    stops: [{ label: 'alpha' }, { label: 'alpha' }],
    mode: 'walk',
  });
  assert.equal(out.ok, true);
  assert.match(out.text, /no route found for this leg/);
  assert.match(out.text, /try \/mode drive/);
});

test('formatPlan: title-cases OneMap SHOUTING and renders drive legs', () => {
  const text = formatPlan({
    ordered: [{ label: 'FARRER PARK MRT STATION' }, { label: 'HARBOURFRONT' }],
    legs: [
      {
        durationSec: 600,
        fare: null,
        legs: [
          {
            mode: 'CAR',
            transit: false,
            route: '',
            fromName: 'Origin',
            toName: 'Destination',
            distanceM: 8200,
            durationSec: 600,
            stops: 0,
          },
        ],
      },
    ],
    roundtrip: false,
    mode: 'drive',
    optimized: false,
  });
  assert.match(text, /1\. Farrer Park Mrt Station/);
  assert.match(text, /🚗 Drive 8\.2 km \(10 min\)/);
  assert.match(text, /\(driving\)/);
});
