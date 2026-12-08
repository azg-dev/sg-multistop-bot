import { table, integer, text, boolean, real } from 'sdk/db';

// One row per chat: the planner settings.
export const chats = table('chats', {
  chatId: integer('chat_id').primaryKey(),
  // transit | bus | rail | drive | walk | cycle
  mode: text('mode').notNull().default('transit'),
  // Return to the first stop at the end (classic salesman loop).
  roundtrip: boolean('roundtrip').notNull().default(false),
  // Order stops by real travel time (slower: one routing call per pair)
  // instead of straight-line distance.
  optimize: boolean('optimize').notNull().default(false),
});

// The stop list per chat. lat/lon are null until geocoding resolves them.
export const stops = table('stops', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  chatId: integer('chat_id').notNull(),
  seq: integer('seq').notNull(),
  label: text('label').notNull(),
  lat: real('lat'),
  lon: real('lon'),
});

// Per-chat OneMap credentials/tokens. Keys: map_email:<chatId>,
// map_password:<chatId>, map_access:<chatId>, map_access_exp:<chatId>.
export const kv = table('kv', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});
