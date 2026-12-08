// Deploy-time helper, run with `npx tgcloud run lib/seed '<payload>'`.
// Verifies a OneMap login and stores it under a scope ('global' by default)
// so the bot can mint its own tokens. Not reachable from Telegram (only
// handlers/endpoints are); run only via the CLI.
//
// Payload: { "email": "...", "password": "...", "scope": "global" }

import { db, fetch as httpFetch } from 'sdk';
import { kv } from '../schema.js';
import { createClient } from './onemap.js';

async function kvSet(key, value) {
  await db.insert(kv).values({ key, value }).onConflictDoUpdate({ target: kv.key, set: { value } }).run();
}

export default async function (input) {
  const { email, password, scope = 'global' } = input || {};
  if (!email || !password) throw new Error('need email and password');
  const client = createClient({ fetchFn: httpFetch });
  const { token, expiryTimestamp } = await client.login(email, password);
  await kvSet(`map_email:${scope}`, email);
  await kvSet(`map_password:${scope}`, password);
  await kvSet(`map_access:${scope}`, token);
  await kvSet(
    `map_access_exp:${scope}`,
    String(expiryTimestamp || Math.floor(Date.now() / 1000) + 3 * 24 * 3600)
  );
  return { ok: true, scope, expiryTimestamp };
}
