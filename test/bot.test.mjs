// Bot handler tests with an in-memory store and a stub OneMap client.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBot } from '../bot.js';
import { createStore } from '../store.js';

function stubClient() {
  return {
    async login() {
      return { token: 'tok', expiryTimestamp: Math.floor(Date.now() / 1000) + 3600 };
    },
    async search(token, q) {
      return [{ name: `${q} (resolved)`, lat: 1.3, lon: 103.8 }];
    },
    async route() {
      return {
        durationSec: 1200,
        fare: '1.50',
        transfers: 1,
        legs: [
          { mode: 'WALK', transit: false, route: '', fromName: 'A', toName: 'B', distanceM: 300, durationSec: 240 },
          { mode: 'BUS', transit: true, route: '61', fromName: 'A', toName: 'B', distanceM: 3000, durationSec: 900, stops: 5 },
        ],
      };
    },
  };
}

function makeBot(overrides = {}) {
  const sent = [];
  return {
    sent,
    bot: createBot({
      store: overrides.store,
      client: overrides.client || stubClient(),
      send: (chatId, text) => sent.push({ chatId, text }),
      globalCreds: { email: 'a@b.c', password: 'pw' },
    }),
  };
}

const msg = (text) => ({ chat: { id: 42 }, text });

test('/help replies with usage', async () => {
  const store = await createStore();
  const { bot, sent } = makeBot({ store });
  await bot(msg('/help'));
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Send me your stops/);
});

test('one line adds a stop, /go plans it', async () => {
  const store = await createStore();
  const { bot, sent } = makeBot({ store });
  await bot(msg('Harbourfront'));
  assert.match(sent.at(-1).text, /1\. Harbourfront/);
  await bot(msg('Farrer Park MRT'));
  assert.match(sent.at(-1).text, /2\. Farrer Park MRT/);
  await bot(msg('/go'));
  const planText = sent.at(-1).text;
  assert.match(planText, /Harbourfront \(resolved\)/);
  assert.match(planText, /20 min/);
});

test('multi-line message plans immediately', async () => {
  const store = await createStore();
  const { bot, sent } = makeBot({ store });
  await bot(msg('Harbourfront\nFarrer Park MRT'));
  assert.match(sent.at(-1).text, /20 min/);
});

test('/mode validates and stores', async () => {
  const store = await createStore();
  const { bot, sent } = makeBot({ store });
  await bot(msg('/mode hovercraft'));
  assert.match(sent.at(-1).text, /Mode must be one of/);
  await bot(msg('/mode drive'));
  assert.match(sent.at(-1).text, /Mode set to drive/);
  assert.equal((await store.getChat(42)).mode, 'drive');
});

test('/roundtrip and /optimize toggle', async () => {
  const store = await createStore();
  const { bot, sent } = makeBot({ store });
  await bot(msg('/roundtrip'));
  assert.match(sent.at(-1).text, /roundtrip on/);
  await bot(msg('/optimize'));
  assert.match(sent.at(-1).text, /optimize on/);
  await bot(msg('/optimize'));
  assert.match(sent.at(-1).text, /optimize off/);
});

test('/clear wipes stops', async () => {
  const store = await createStore();
  const { bot, sent } = makeBot({ store });
  await bot(msg('Harbourfront'));
  await bot(msg('/clear'));
  assert.match(sent.at(-1).text, /Stops cleared/);
  assert.deepEqual(await store.getStops(42), []);
});

test('coords line becomes a pin stop', async () => {
  const store = await createStore();
  const { bot, sent } = makeBot({ store });
  await bot(msg('1.3521,103.8198'));
  assert.match(sent.at(-1).text, /pin 1.3521,103.8198/);
});

test('location message adds a pin', async () => {
  const store = await createStore();
  const { bot, sent } = makeBot({ store });
  await bot({ chat: { id: 42 }, location: { latitude: 1.3, longitude: 103.8 } });
  assert.match(sent.at(-1).text, /pin 1.3,103.8/);
});

test('unknown command', async () => {
  const store = await createStore();
  const { bot, sent } = makeBot({ store });
  await bot(msg('/frobnicate'));
  assert.match(sent.at(-1).text, /Unknown command/);
});
