// OneMap (Singapore Land Authority) REST client. No platform imports: the
// fetch implementation is injected (sdk fetch in production, a stub in
// tests), so this file also runs under plain Node.
//
// Grounding:
// - Auth: POST /api/auth/post/getToken with the account email + password
//   returns a JWT valid ~3 days, sent as the Authorization header verbatim
//   (https://www.onemap.gov.sg/apidocs/authentication, also as implemented in
//   github.com/azjhf-dev/sg-gov-mcp src/onemap.js).
// - Search: GET /api/common/elastic/search
//   (https://www.onemap.gov.sg/apidocs/search).
// - Routing: GET /api/public/routingsvc/route, routeType pt/drive/walk/cycle,
//   pt needs mode (TRANSIT|BUS|RAIL), date and time
//   (https://www.onemap.gov.sg/apidocs/routing).
// - Quota: the signup email states 300 calls/minute for regular APIs; we pace
//   well under that (default 300 ms between calls) and retry a 429 at most
//   once, honoring Retry-After (capped). Same house rules as sg-gov-mcp.

const BASE = 'https://www.onemap.gov.sg';

export class OneMapError extends Error {
  constructor(message, { status, code } = {}) {
    super(message);
    this.name = 'OneMapError';
    this.status = status;
    this.code = code; // 'TOKEN' when OneMap rejected the credentials
  }
}

export function createClient({
  fetchFn,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  paceMs = 300,
} = {}) {
  let lastCall = 0;

  async function pace() {
    const wait = lastCall + paceMs - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
  }

  async function request(path, { method = 'GET', token, body } = {}) {
    const headers = {};
    if (token) headers['Authorization'] = token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const init = { method, headers };
    if (body !== undefined) init.body = JSON.stringify(body);

    await pace();
    let res = await fetchFn(BASE + path, init);
    if (res.status === 429) {
      // One paced retry only. Honor Retry-After, capped at 30 s.
      const ra = Number(res.headers && res.headers.get ? res.headers.get('retry-after') : NaN);
      await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 30) * 1000 : 2000);
      await pace();
      res = await fetchFn(BASE + path, init);
    }
    return res;
  }

  async function readJson(res, what) {
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (data === null) throw new OneMapError(`${what}: unreadable response (${res.status})`, { status: res.status });
    return data;
  }

  function throwIfToken(res) {
    if (res.status === 401 || res.status === 403) {
      throw new OneMapError(`OneMap rejected the credentials (${res.status})`, {
        status: res.status,
        code: 'TOKEN',
      });
    }
  }

  return {
    // email + password -> { token, expiryTimestamp } (expiry in unix seconds).
    async login(email, password) {
      const res = await request('/api/auth/post/getToken', {
        method: 'POST',
        body: { email, password },
      });
      const data = await readJson(res, 'OneMap login');
      if (!res.ok || !data.access_token) {
        throw new OneMapError('OneMap login failed - check the email and password', { status: res.status });
      }
      return { token: data.access_token, expiryTimestamp: Number(data.expiry_timestamp) || 0 };
    },

    // Free-text geocode -> [{ name, address, building, road, postal, lat, lon }]
    async search(token, query) {
      const q = new URLSearchParams({
        searchVal: query,
        returnGeom: 'Y',
        getAddrDetails: 'Y',
        pageNum: '1',
      });
      const res = await request(`/api/common/elastic/search?${q}`, { token });
      throwIfToken(res);
      const data = await readJson(res, 'OneMap search');
      if (!res.ok || typeof data.found !== 'number' || !Array.isArray(data.results)) {
        throw new OneMapError(`OneMap search failed (${res.status})`, { status: res.status });
      }
      return data.results.map((r) => ({
        name: r.SEARCHVAL,
        address: r.ADDRESS,
        building: r.BUILDING,
        road: r.ROAD_NAME,
        postal: r.POSTAL,
        lat: Number(r.LATITUDE),
        lon: Number(r.LONGITUDE),
      }));
    },

    // Point-to-point route -> normalized itinerary, or null when OneMap
    // reports no route (404).
    // start/end: { lat, lon }. routeType: pt|drive|walk|cycle. For pt,
    // mode is TRANSIT|BUS|RAIL and date (MM-DD-YYYY) + time (HH:MM:SS) are
    // required Singapore local time.
    async route(token, { start, end, routeType, mode, date, time }) {
      const q = new URLSearchParams({
        start: `${start.lat},${start.lon}`,
        end: `${end.lat},${end.lon}`,
        routeType,
      });
      if (routeType === 'pt') {
        q.set('mode', mode);
        q.set('date', date);
        q.set('time', time);
        q.set('numItineraries', '1');
      }
      const res = await request(`/api/public/routingsvc/route?${q}`, { token });
      throwIfToken(res);
      if (res.status === 404) return null;
      const data = await readJson(res, 'OneMap routing');
      if (
        !res.ok ||
        !data.plan ||
        !Array.isArray(data.plan.itineraries) ||
        data.plan.itineraries.length === 0
      ) {
        throw new OneMapError(`OneMap routing failed (${res.status})`, { status: res.status });
      }
      return normalizeItinerary(data.plan.itineraries[0]);
    },
  };
}

function normalizeItinerary(it) {
  return {
    durationSec: it.duration,
    fare: it.fare ?? null,
    transfers: it.transfers ?? null,
    legs: (it.legs || []).map((l) => ({
      mode: l.mode,
      transit: !!l.transitLeg,
      route: l.routeShortName || l.route || '',
      routeLongName: l.routeLongName || '',
      agency: l.agencyName || '',
      fromName: (l.from && l.from.name) || '',
      fromCode: (l.from && l.from.stopCode) || '',
      toName: (l.to && l.to.name) || '',
      toCode: (l.to && l.to.stopCode) || '',
      distanceM: l.distance || 0,
      durationSec:
        l.duration ||
        (Number.isFinite(l.startTime) && Number.isFinite(l.endTime)
          ? Math.round((l.endTime - l.startTime) / 1000)
          : 0),
      stops: Array.isArray(l.intermediateStops) ? l.intermediateStops.length : 0,
    })),
  };
}
