// HTTP entry point for the Render deploy.
//   POST /telegram/<WEBHOOK_SECRET>  Telegram webhook: ack 200 immediately,
//                                    process async (Render keeps running
//                                    after the response), dedupe update_id
//                                    so Telegram retries don't double-plan.
//   GET  /health                     liveness, also usable by an external
//                                    warm-ping later (hourly, not faster).
//   GET  /smoke/<WEBHOOK_SECRET>     live OneMap check: login + plan a fixed
//                                    2-stop route, returns JSON. For deploy
//                                    verification only.

import http from 'node:http';
import { createBot } from './bot.js';
import { createStore } from './store.js';
import { createTelegram } from './telegram.js';
import { createClient } from './tgcloud/lib/onemap.js';
import { plan } from './tgcloud/lib/planner.js';

const {
  TELEGRAM_BOT_TOKEN,
  WEBHOOK_SECRET,
  ONEMAP_EMAIL,
  ONEMAP_PASSWORD,
  REDIS_URL,
  PORT = 3000,
} = process.env;

if (!TELEGRAM_BOT_TOKEN || !WEBHOOK_SECRET) {
  console.error('TELEGRAM_BOT_TOKEN and WEBHOOK_SECRET env vars are required');
  process.exit(1);
}

const store = await createStore({ redisUrl: REDIS_URL });
const tg = createTelegram({ token: TELEGRAM_BOT_TOKEN });
const client = createClient({ fetchFn: fetch });
const bot = createBot({
  store,
  client,
  send: (chatId, text) => tg.sendMessage(chatId, text),
  globalCreds: ONEMAP_EMAIL && ONEMAP_PASSWORD ? { email: ONEMAP_EMAIL, password: ONEMAP_PASSWORD } : null,
});

// update_id dedupe: Telegram retries a webhook that timed out (cold start),
// and the original still processes after spin-up, so the same update can
// arrive twice within minutes. 10-minute window covers the retry schedule.
const seen = new Map();
const DEDUPE_TTL_MS = 10 * 60 * 1000;
function isDupe(updateId) {
  const now = Date.now();
  for (const [id, ts] of seen) {
    if (now - ts > DEDUPE_TTL_MS) seen.delete(id);
  }
  if (seen.has(updateId)) return true;
  seen.set(updateId, now);
  if (seen.size > 10000) {
    const oldest = seen.keys().next().value;
    seen.delete(oldest);
  }
  return false;
}

function readBody(req, limit = 1e6) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > limit) {
        reject(new Error('body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
    return;
  }

  if (req.method === 'GET' && url.pathname === `/smoke/${WEBHOOK_SECRET}`) {
    try {
      if (!ONEMAP_EMAIL || !ONEMAP_PASSWORD) throw new Error('no ONEMAP_EMAIL/ONEMAP_PASSWORD env');
      const { token } = await client.login(ONEMAP_EMAIL, ONEMAP_PASSWORD);
      const result = await plan({
        client,
        token,
        stops: [{ label: 'Harbourfront' }, { label: 'Farrer Park MRT' }],
        mode: 'transit',
        roundtrip: false,
        optimize: false,
      });
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result, null, 2));
    } catch (e) {
      res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: String(e) }));
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === `/telegram/${WEBHOOK_SECRET}`) {
    let body;
    try {
      body = await readBody(req);
    } catch {
      res.writeHead(413).end('too large');
      return;
    }
    // Ack first, then process: Telegram never waits on OneMap.
    res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');

    let update;
    try {
      update = JSON.parse(body);
    } catch {
      return;
    }
    if (update.update_id == null || isDupe(update.update_id)) return;
    const message = update.message;
    if (!message || !message.chat || message.chat.id == null) return;
    bot(message).catch((e) => console.error('handler error:', e));
    return;
  }

  res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
});

server.listen(PORT, () => console.log(`sgmultistopbot listening on :${PORT}`));
