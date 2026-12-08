// Deploy-time smoke test, run with `npx tgcloud run lib/smoke '<payload>'`.
// Plans a real route on the platform using the seeded global OneMap login and
// returns the formatted text, without touching the Bot API. Not reachable
// from Telegram; run only via the CLI.
//
// Payload: { "stops": ["Harbourfront", "Farrer Park MRT", "218703"],
//            "mode": "transit", "roundtrip": false, "optimize": false }

import { db, fetch as httpFetch } from 'sdk';
import { eq } from 'sdk/db';
import { kv } from '../schema.js';
import { createClient } from './onemap.js';
import { plan } from './planner.js';

async function kvGet(key) {
  const row = await db.select().from(kv).where(eq(kv.key, key)).get();
  return row ? row.value : null;
}

export default async function (input) {
  const { stops, mode = 'transit', roundtrip = false, optimize = false } = input || {};
  if (!Array.isArray(stops) || stops.length < 2) throw new Error('need >=2 stops');

  const client = createClient({ fetchFn: httpFetch });
  const email = await kvGet('map_email:global');
  const password = await kvGet('map_password:global');
  if (!email || !password) throw new Error('no global OneMap login - run lib/seed first');
  const { token } = await client.login(email, password);

  return plan({
    client,
    token,
    stops: stops.map((label) => ({ label })),
    mode,
    roundtrip,
    optimize,
  });
}
