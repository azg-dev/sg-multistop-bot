import { api, db, fetch as httpFetch } from 'sdk';
import { eq, asc } from 'sdk/db';
import { chats, stops, kv } from '../schema.js';
import { createClient, OneMapError } from '../lib/onemap.js';
import { plan, ALL_MODES } from '../lib/planner.js';

const client = createClient({ fetchFn: httpFetch });

const MAX_STOPS = 25;
// Travel-time ordering needs N x (N-1) routing calls, paced. 8 stops = 56
// calls, roughly a minute; that is the safe ceiling for one invocation.
const MAX_OPTIMIZE_STOPS = 8;

const HELP = `Send me your stops, one per line, and I'll order them into the shortest round and route each leg by MRT/bus with OneMap (SLA) data.

- Several lines in one message: plan right away
- One line, or a location pin: add a stop, then /go
- "1.3521,103.8198" works as a stop too

Commands:
/mode transit|bus|rail|drive|walk|cycle
/roundtrip - end back at the first stop
/optimize - order by real travel time instead of straight-line (slower, up to ${MAX_OPTIMIZE_STOPS} stops)
/list - show stops
/clear - wipe stops
/go - plan the route
/forgetmap - wipe stored OneMap credentials`;

const TOKEN_SETUP = `I need OneMap access first. Either:
- /maplogin you@email.com password - I mint and refresh tokens myself (free account: onemap.gov.sg/apidocs/register)
- /maptoken TOKEN - paste a ready OneMap API token (lasts ~3 days)

Stored only in this bot's own database. /forgetmap wipes them.`;

const COORDS_RE = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/;

const reply = (chatId, text) => api.sendMessage({ chat_id: chatId, text });

async function sendLong(chatId, text) {
  const chunks = [];
  let cur = '';
  for (const line of text.split('\n')) {
    if (cur.length + line.length + 1 > 3900) {
      chunks.push(cur);
      cur = '';
    }
    cur += (cur ? '\n' : '') + line;
  }
  if (cur) chunks.push(cur);
  for (const c of chunks) await reply(chatId, c);
}

// ---- db helpers ----

async function kvGet(key) {
  const row = await db.select().from(kv).where(eq(kv.key, key)).get();
  return row ? row.value : null;
}

async function kvSet(key, value) {
  await db.insert(kv).values({ key, value }).onConflictDoUpdate({ target: kv.key, set: { value } }).run();
}

async function ensureChat(chatId) {
  let row = await db.select().from(chats).where(eq(chats.chatId, chatId)).get();
  if (!row) {
    await db.insert(chats).values({ chatId }).run();
    row = { chatId, mode: 'transit', roundtrip: false, optimize: false };
  }
  return row;
}

const getStops = (chatId) =>
  db.select().from(stops).where(eq(stops.chatId, chatId)).orderBy(asc(stops.seq)).all();

async function setStops(chatId, items) {
  await db.delete(stops).where(eq(stops.chatId, chatId)).run();
  if (items.length) {
    await db
      .insert(stops)
      .values(items.map((s, i) => ({ chatId, seq: i + 1, label: s.label, lat: s.lat ?? null, lon: s.lon ?? null })))
      .run();
  }
}

// ---- OneMap token chain ----
// 1) cached access token with >60s left
// 2) re-login with stored email + password (getToken gives a fresh ~3-day JWT)
// 3) null -> the caller sends TOKEN_SETUP

// Chat-scoped credentials win; the 'global' scope is the deploy-time seed.
async function getMapToken(chatId) {
  for (const scope of [String(chatId), 'global']) {
    const access = await kvGet(`map_access:${scope}`);
    const exp = Number((await kvGet(`map_access_exp:${scope}`)) || 0);
    if (access && exp * 1000 > Date.now() + 60000) return access;

    const email = await kvGet(`map_email:${scope}`);
    const password = await kvGet(`map_password:${scope}`);
    if (!email || !password) continue;
    try {
      const { token, expiryTimestamp } = await client.login(email, password);
      // Fall back to "3 days from now" if the API omits the expiry.
      const expSec = expiryTimestamp || Math.floor(Date.now() / 1000) + 3 * 24 * 3600;
      await kvSet(`map_access:${scope}`, token);
      await kvSet(`map_access_exp:${scope}`, String(expSec));
      return token;
    } catch {
      // Bad scope credentials: fall through to the next scope / setup text.
    }
  }
  return null;
}

// ---- stops ----

function parseStopLine(line) {
  const m = COORDS_RE.exec(line);
  if (m) {
    const lat = Number(m[1]);
    const lon = Number(m[2]);
    return { label: `pin ${lat},${lon}`, lat, lon };
  }
  return { label: line, lat: null, lon: null };
}

async function showStops(chatId, prefix) {
  const items = await getStops(chatId);
  if (!items.length) return reply(chatId, 'No stops yet. Send them one per line.');
  const lines = items.map((s, i) => `${i + 1}. ${s.label}`);
  return reply(chatId, `${prefix ? prefix + '\n' : ''}${lines.join('\n')}\n\nSend more, or /go.`);
}

// ---- planning ----

async function runPlan(chatId) {
  const chat = await ensureChat(chatId);
  const items = await getStops(chatId);
  if (items.length < 2) return reply(chatId, 'Need at least 2 stops. Send them one per line.');
  if (chat.optimize && items.length > MAX_OPTIMIZE_STOPS) {
    return reply(
      chatId,
      `Travel-time ordering works up to ${MAX_OPTIMIZE_STOPS} stops (one routing call per pair). Send fewer stops or /optimize off.`
    );
  }

  let token;
  try {
    token = await getMapToken(chatId);
  } catch {
    return reply(chatId, 'OneMap login failed - check the email and password and send /maplogin again.');
  }
  if (!token) return reply(chatId, TOKEN_SETUP);

  if (chat.optimize) {
    const pairs = items.length * (items.length - 1);
    await reply(chatId, `Ordering ${items.length} stops by real travel time - ${pairs} routing calls, about a minute…`);
  }

  try {
    const result = await plan({
      client,
      token,
      stops: items,
      mode: chat.mode,
      roundtrip: chat.roundtrip,
      optimize: chat.optimize,
    });
    if (!result.ok) {
      return reply(
        chatId,
        `Could not find ${result.failed.length >= items.length ? 'any of those places' : 'enough places'} on OneMap:\n${result.failed.join('\n')}\nRephrase (a postal code or building name works best) and try again.`
      );
    }
    return sendLong(chatId, result.text);
  } catch (e) {
    if (e instanceof OneMapError && e.code === 'TOKEN') {
      return reply(chatId, 'OneMap rejected the stored token. Send /maplogin again or a fresh /maptoken.');
    }
    throw e;
  }
}

// ---- commands ----

async function handleCommand(message, text) {
  const chatId = message.chat.id;
  const [rawCmd, ...rest] = text.split(/\s+/);
  const cmd = rawCmd.toLowerCase().replace(/@[\w_]+$/, ''); // strip /cmd@BotName
  const arg = rest.join(' ').trim();

  switch (cmd) {
    case '/start':
    case '/help':
      return reply(chatId, HELP);

    case '/mode': {
      if (!arg) {
        const chat = await ensureChat(chatId);
        return reply(chatId, `Mode: ${chat.mode}. Change with /mode ${ALL_MODES.join('|')}`);
      }
      const mode = arg.toLowerCase();
      if (!ALL_MODES.includes(mode)) return reply(chatId, `Mode must be one of: ${ALL_MODES.join(', ')}`);
      await db.update(chats).set({ mode }).where(eq(chats.chatId, chatId)).run();
      return reply(chatId, `Mode set to ${mode}. /go when ready.`);
    }

    case '/roundtrip':
    case '/optimize': {
      const field = cmd.slice(1);
      const chat = await ensureChat(chatId);
      const next = arg ? /^(on|yes|true|1)$/.test(arg.toLowerCase()) : !chat[field];
      await db.update(chats).set({ [field]: next }).where(eq(chats.chatId, chatId)).run();
      return reply(chatId, `${field} ${next ? 'on' : 'off'}.`);
    }

    case '/maptoken': {
      if (!arg) return reply(chatId, 'Usage: /maptoken TOKEN');
      await kvSet(`map_access:${chatId}`, arg);
      // Classic OneMap tokens live ~3 days; keep a safety margin.
      await kvSet(`map_access_exp:${chatId}`, String(Math.floor(Date.now() / 1000) + 2.5 * 24 * 3600));
      return reply(chatId, 'Token saved. /go when ready.');
    }

    case '/maplogin': {
      const [email, password] = rest;
      if (!email || !password || !email.includes('@')) {
        return reply(chatId, 'Usage: /maplogin you@email.com password');
      }
      try {
        const { token, expiryTimestamp } = await client.login(email, password);
        await kvSet(`map_email:${chatId}`, email);
        await kvSet(`map_password:${chatId}`, password);
        await kvSet(`map_access:${chatId}`, token);
        await kvSet(
          `map_access_exp:${chatId}`,
          String(expiryTimestamp || Math.floor(Date.now() / 1000) + 3 * 24 * 3600)
        );
      } catch {
        return reply(chatId, 'OneMap rejected that login. Check the email and password and try again.');
      }
      return reply(
        chatId,
        'Logged in - I will mint fresh tokens myself from now on. Tip: delete your /maplogin message so the password does not stay in the chat history.'
      );
    }

    case '/forgetmap': {
      for (const k of ['map_email', 'map_password', 'map_access', 'map_access_exp']) {
        await db.delete(kv).where(eq(kv.key, `${k}:${chatId}`)).run();
      }
      return reply(chatId, 'OneMap credentials wiped.');
    }

    case '/list':
      return showStops(chatId, '');

    case '/clear':
      await setStops(chatId, []);
      return reply(chatId, 'Stops cleared.');

    case '/go':
    case '/plan':
      return runPlan(chatId);

    default:
      return reply(chatId, 'Unknown command. /help');
  }
}

// ---- entry point ----

export default async function (message) {
  const chatId = message.chat.id;
  await ensureChat(chatId);

  if (message.location) {
    const { latitude, longitude } = message.location;
    const items = await getStops(chatId);
    if (items.length >= MAX_STOPS) return reply(chatId, `List is full (${MAX_STOPS}). /clear or /go.`);
    await setStops(chatId, [
      ...items,
      { label: `pin ${latitude},${longitude}`, lat: latitude, lon: longitude },
    ]);
    return showStops(chatId, 'Added.');
  }

  const text = (message.text || '').trim();
  if (!text) return reply(chatId, 'Send stops as text (one per line) or a location pin. /help');

  if (text.startsWith('/')) return handleCommand(message, text);

  const lines = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (lines.length >= 2) {
    if (lines.length > MAX_STOPS) return reply(chatId, `That's ${lines.length} stops - keep it to ${MAX_STOPS}.`);
    await setStops(chatId, lines.map(parseStopLine));
    return runPlan(chatId);
  }

  const items = await getStops(chatId);
  if (items.length >= MAX_STOPS) return reply(chatId, `List is full (${MAX_STOPS}). /clear or /go.`);
  await setStops(chatId, [...items, parseStopLine(lines[0])]);
  return showStops(chatId, 'Added.');
}
