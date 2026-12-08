// Planning + formatting. Imports only the pure geo/sgtime helpers and takes
// the OneMap client as a parameter, so it runs under plain Node in tests.

import { haversineM, orderByCoords, orderByCost } from './geo.js';
import { sgParts } from './sgtime.js';

export const PT_MODES = ['transit', 'bus', 'rail'];
export const ALL_MODES = [...PT_MODES, 'drive', 'walk', 'cycle'];

// Geocode every stop that has no coordinates yet. Returns
// { resolved: [{...stop, lat, lon, label}], failed: [label, ...] }.
export async function geocodeAll(client, token, stops) {
  const resolved = [];
  const failed = [];
  for (const s of stops) {
    if (typeof s.lat === 'number' && typeof s.lon === 'number') {
      resolved.push(s);
      continue;
    }
    const hits = await client.search(token, s.label);
    if (!hits.length || !Number.isFinite(hits[0].lat) || !Number.isFinite(hits[0].lon)) {
      failed.push(s.label);
      continue;
    }
    resolved.push({ ...s, lat: hits[0].lat, lon: hits[0].lon, label: hits[0].name || s.label });
  }
  return { resolved, failed };
}

// Directed N x (N-1) travel-time matrix in seconds. Pairs with no route fall
// back to a straight-line estimate and are reported in `missing`.
export async function buildTimeMatrix(client, token, points, routeParams) {
  const n = points.length;
  const matrix = Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (_, j) => (i === j ? 0 : Infinity))
  );
  const missing = [];
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const r = await client.route(token, { start: points[i], end: points[j], ...routeParams });
      if (r) {
        matrix[i][j] = r.durationSec;
      } else {
        // No route: fall back to a ~25 km/h straight-line estimate.
        matrix[i][j] = haversineM(points[i].lat, points[i].lon, points[j].lat, points[j].lon) / 6.94;
        missing.push([i, j]);
      }
    }
  }
  return { matrix, missing };
}

// Full plan: geocode -> order -> per-leg routes -> formatted text.
// stops: [{ label, lat?, lon? }] in the user's original order; the first stop
// stays the start.
export async function plan({
  client,
  token,
  stops,
  mode = 'transit',
  roundtrip = false,
  optimize = false,
  nowMs = Date.now(),
}) {
  const routeType = PT_MODES.includes(mode) ? 'pt' : mode;
  const { resolved, failed } = await geocodeAll(client, token, stops);
  if (resolved.length < 2) return { ok: false, reason: 'geocode', failed };

  const { date, time } = sgParts(nowMs);
  const routeParams = {
    routeType,
    mode: routeType === 'pt' ? mode.toUpperCase() : undefined,
    date,
    time,
  };

  let order;
  let optimized = false;
  let matrixMissing = 0;
  if (optimize && resolved.length >= 3) {
    const { matrix, missing } = await buildTimeMatrix(client, token, resolved, routeParams);
    matrixMissing = missing.length;
    order = orderByCost(matrix, { roundtrip });
    optimized = true;
  } else {
    ({ order } = orderByCoords(resolved, { roundtrip }));
  }
  const ordered = order.map((i) => resolved[i]);

  const legs = [];
  const legCount = roundtrip ? ordered.length : ordered.length - 1;
  for (let k = 0; k < legCount; k++) {
    const a = ordered[k];
    const b = ordered[(k + 1) % ordered.length];
    legs.push(await client.route(token, { start: a, end: b, ...routeParams }));
  }

  const text = formatPlan({ ordered, legs, roundtrip, mode, optimized, failed, matrixMissing });
  return { ok: true, text, failed, ordered, legs };
}

// ---- formatting ----

function titleCase(name) {
  if (!name || name !== name.toUpperCase()) return name;
  return name
    .toLowerCase()
    .split(/\s+/)
    .map((w) => (/\d/.test(w) ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1)))
    .join(' ');
}

export function fmtDur(sec) {
  const mins = Math.round(sec / 60);
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

function fmtDist(m) {
  if (m < 1000) return `${Math.round(m)} m`;
  return `${(m / 1000).toFixed(1)} km`;
}

function legLine(l) {
  const dur = fmtDur(l.durationSec);
  if (l.mode === 'WALK') {
    return `🚶 Walk ${fmtDist(l.distanceM)} (${dur}) → ${titleCase(l.toName)}`;
  }
  if (l.mode === 'SUBWAY' || l.mode === 'RAIL' || l.mode === 'TRAM') {
    const stops = l.stops ? `, ${l.stops} stops` : '';
    return `🚇 MRT ${l.route} ${l.fromCode || titleCase(l.fromName)} → ${l.toCode || titleCase(l.toName)} (${dur}${stops})`;
  }
  if (l.mode === 'BUS') {
    const stops = l.stops ? `, ${l.stops} stops` : '';
    return `🚌 Bus ${l.route} ${titleCase(l.fromName)} → ${titleCase(l.toName)} (${dur}${stops})`;
  }
  if (l.mode === 'CAR') return `🚗 Drive ${fmtDist(l.distanceM)} (${dur})`;
  if (l.mode === 'BICYCLE') return `🚲 Cycle ${fmtDist(l.distanceM)} (${dur})`;
  return `${l.mode} ${fmtDist(l.distanceM)} (${dur}) → ${titleCase(l.toName)}`;
}

export function formatPlan({ ordered, legs, roundtrip, mode, optimized, failed = [], matrixMissing = 0 }) {
  const modeLabel =
    {
      transit: 'MRT + bus',
      bus: 'bus only',
      rail: 'MRT only',
      drive: 'driving',
      walk: 'walking',
      cycle: 'cycling',
    }[mode] || mode;
  const L = [];
  L.push(
    `Route for ${ordered.length} stops (${modeLabel}${roundtrip ? ', round trip' : ''}${
      optimized ? ', ordered by real travel time' : ''
    }):`
  );
  let totalSec = 0;
  let fareSum = 0;
  let fareCount = 0;
  let noRoute = 0;

  L.push(`1. ${titleCase(ordered[0].label)}`);
  for (let k = 0; k < legs.length; k++) {
    const it = legs[k];
    if (!it) {
      noRoute++;
      L.push('   ⚠ no route found for this leg');
    } else {
      totalSec += it.durationSec;
      if (it.fare) {
        fareSum += Number(it.fare) || 0;
        fareCount++;
      }
      for (const leg of it.legs) L.push('   ' + legLine(leg));
      L.push(`   = ${fmtDur(it.durationSec)}${it.fare ? `, fare $${it.fare}` : ''}`);
    }
    if (k + 1 < ordered.length) L.push(`${k + 2}. ${titleCase(ordered[k + 1].label)}`);
    else if (roundtrip) L.push(`Back to 1. ${titleCase(ordered[0].label)}`);
  }

  const totals = [`Total: ${fmtDur(totalSec)}`];
  if (fareCount) totals.push(`~$${fareSum.toFixed(2)} fares (each leg is a separate journey)`);
  L.push('');
  L.push(totals.join(' · '));
  if (failed.length) L.push(`Could not find: ${failed.join(', ')} - rephrase and /go again.`);
  if (noRoute) L.push(`${noRoute} leg(s) had no route - try /mode drive for those.`);
  if (matrixMissing) L.push(`${matrixMissing} pair(s) used a straight-line estimate in the ordering.`);
  L.push('Data: OneMap (SLA). Times are schedule-based estimates.');
  return L.join('\n');
}
