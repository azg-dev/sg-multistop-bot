// Chat state store. In-memory always; when REDIS_URL is set (Render Key
// Value, Redis-compatible), state is also written through and reloaded on
// cold start, so stop lists survive web-service spin-downs. Free KV loses
// data on Render maintenance restarts, so this is best-effort persistence,
// fine for a prototype.

export async function createStore({ redisUrl, prefix = 'sgr:' } = {}) {
  const memChats = new Map(); // chatId -> { mode, roundtrip, optimize }
  const memStops = new Map(); // chatId -> [{ label, lat, lon }]
  const memKv = new Map(); // key -> value

  let redis = null;
  if (redisUrl) {
    try {
      const { default: Redis } = await import('ioredis');
      const r = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1 });
      await r.connect();
      redis = r;
      console.log('store: redis connected');
    } catch (e) {
      console.error('store: redis unavailable, memory-only:', e.message);
      redis = null;
    }
  }

  const DEFAULT_CHAT = { mode: 'transit', roundtrip: false, optimize: false };

  async function rget(key) {
    if (!redis) return null;
    try {
      return await redis.get(prefix + key);
    } catch {
      return null;
    }
  }

  async function rset(key, value) {
    if (!redis) return;
    try {
      await redis.set(prefix + key, value);
    } catch {
      /* best effort */
    }
  }

  return {
    async getChat(chatId) {
      const id = String(chatId);
      if (memChats.has(id)) return { ...memChats.get(id) };
      const raw = await rget(`chat:${id}`);
      const chat = raw ? { ...DEFAULT_CHAT, ...JSON.parse(raw) } : { ...DEFAULT_CHAT };
      memChats.set(id, chat);
      return { ...chat };
    },

    async patchChat(chatId, patch) {
      const id = String(chatId);
      const next = { ...(await this.getChat(id)), ...patch };
      memChats.set(id, next);
      await rset(`chat:${id}`, JSON.stringify(next));
      return next;
    },

    async getStops(chatId) {
      const id = String(chatId);
      if (memStops.has(id)) return memStops.get(id).map((s) => ({ ...s }));
      const raw = await rget(`stops:${id}`);
      const items = raw ? JSON.parse(raw) : [];
      memStops.set(id, items);
      return items.map((s) => ({ ...s }));
    },

    async setStops(chatId, items) {
      const id = String(chatId);
      memStops.set(id, items.map((s) => ({ ...s })));
      await rset(`stops:${id}`, JSON.stringify(items));
    },

    async kvGet(key) {
      if (memKv.has(key)) return memKv.get(key);
      const v = await rget(`kv:${key}`);
      if (v !== null) memKv.set(key, v);
      return v;
    },

    async kvSet(key, value) {
      memKv.set(key, value);
      await rset(`kv:${key}`, value);
    },

    async kvDel(key) {
      memKv.delete(key);
      if (redis) {
        try {
          await redis.del(prefix + `kv:${key}`);
        } catch {
          /* best effort */
        }
      }
    },
  };
}
