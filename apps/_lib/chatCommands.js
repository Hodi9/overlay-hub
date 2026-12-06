import crypto from "node:crypto";
import express from "express";
import tmi from "tmi.js";

// One shared, read-only Twitch chat connection for every channel that proved its Twitch account by logging in
// (twitchAuth.js). Mods and the broadcaster change overlays with "!dg <command> ...". Apps register their own
// commands with hub.register(verb, handler). There is no bot account and no OAuth here: the connection is
// anonymous, so the bot never writes in chat — it stays silent, and the overlay itself is the confirmation.

export const PREFIX = "!dg";

// "!dg deaths fortnite 12" -> { verb: "deaths", args: ["fortnite", "12"] }. "!dgfoo" and other text are not commands.
export function parseCommand(message) {
  const [head, verb = "", ...args] = String(message || "").trim().split(/\s+/);
  if (String(head).toLowerCase() !== PREFIX) return null;
  return { verb: verb.toLowerCase(), args };
}

export const isModOrBroadcaster = (tags) =>
  tags.badges?.broadcaster === "1" || Boolean(tags.mod) || String(tags["user-type"] || "").toLowerCase() === "mod";

// In Twitch shared chat every message is delivered to the chat of each streamer taking part. The copy a
// channel receives from someone else's chat carries that other channel's id in source-room-id. Only the
// channel where a message was really typed may act on it, otherwise one command would change both overlays.
export function isFromThisRoom(tags) {
  const source = tags["source-room-id"];
  return source === undefined || source === null || String(source) === String(tags["room-id"]);
}

const defaultClient = () => new tmi.Client({ connection: { reconnect: true, secure: true } });

/**
 * `registry` is the channel registry (apps/_lib/channels.js). `store` is optional ({ load, save }) and keeps the
 * on/off switch across restarts, so a bot that was switched off stays off after Render restarts the service.
 */
export function createChatHub({ registry, createClient = defaultClient, store = null, log = console, now = () => Date.now(), healMs = 5 * 60 * 1000 }) {
  const handlers = new Map();
  const joined = new Set();
  const stats = { startedAt: new Date(now()).toISOString(), commands: 0, lastCommandAt: null, lastError: null };
  let client = null;
  let connecting = null;
  let paused = false;
  let queue = Promise.resolve();

  function ensureClient() {
    if (client) return client;
    client = createClient();
    client.on("message", (channelWithHash, tags, message, self) => {
      if (self || paused) return;
      const command = parseCommand(message);
      if (!command || !command.verb) return;
      if (!isModOrBroadcaster(tags) || !isFromThisRoom(tags)) return;
      const name = channelWithHash.replace(/^#/, "").toLowerCase();
      const channelId = registry.verifiedChats().get(name);
      const handler = handlers.get(command.verb);
      if (!channelId || !handler) return;
      const sender = tags["display-name"] || tags.username || "ukendt";
      Promise.resolve()
        .then(() => handler({ channelId, channel: name, args: command.args, sender }))
        .then(() => { stats.commands += 1; stats.lastCommandAt = new Date(now()).toISOString(); })
        .catch((error) => { stats.lastError = String(error?.message || error); log.error(`chat: !dg ${command.verb} failed in #${name}.`, error); });
    });
    return client;
  }

  function connect() {
    if (!connecting) {
      connecting = ensureClient().connect().catch((error) => {
        connecting = null;
        throw error;
      });
    }
    return connecting;
  }

  async function reconcile() {
    const wanted = paused ? new Set() : new Set(registry.verifiedChats().keys());
    for (const name of [...joined]) {
      if (wanted.has(name)) continue;
      await client?.part(name).catch(() => {});
      joined.delete(name);
    }
    const toJoin = [...wanted].filter((name) => !joined.has(name));
    if (toJoin.length) {
      try {
        await connect();
      } catch (error) {
        stats.lastError = String(error?.message || error);
        log.error("chat: could not connect to Twitch chat.", error);
        return;
      }
      for (const name of toJoin) {
        try {
          await client.join(name);
          joined.add(name);
        } catch (error) {
          stats.lastError = String(error?.message || error);
          log.error(`chat: could not join #${name}.`, error);
        }
      }
    }
    if (paused && client && connecting) {
      await client.disconnect().catch(() => {});
      connecting = null;
    }
  }

  // Changes are applied one after the other, so a quick pause/resume cannot interleave joins and parts.
  const sync = () => (queue = queue.then(reconcile, reconcile));

  async function start() {
    await registry.ready;
    try {
      paused = Boolean(await store?.load());
    } catch (error) {
      log.error("chat: could not read the on/off switch; starting switched on.", error);
    }
    registry.onChange(() => { sync(); });
    // Channels whose join failed (Twitch hiccup) are tried again now and then.
    if (healMs) setInterval(() => { sync(); }, healMs).unref?.();
    await sync();
  }

  async function setPaused(value) {
    paused = Boolean(value);
    try {
      await store?.save(paused);
    } catch (error) {
      log.error("chat: could not save the on/off switch.", error);
    }
    await sync();
  }

  function status() {
    let connected = false;
    try { connected = client ? client.readyState() === "OPEN" : false; } catch { /* not connected */ }
    return {
      state: paused ? "paused" : "running",
      connected,
      channels: [...joined].sort(),
      verifiedChannels: registry.verifiedChats().size,
      commandsHandled: stats.commands,
      lastCommandAt: stats.lastCommandAt,
      lastError: stats.lastError,
      startedAt: stats.startedAt
    };
  }

  return {
    register(verb, handler) { handlers.set(String(verb).toLowerCase(), handler); },
    start,
    sync,
    pause: () => setPaused(true),
    resume: () => setPaused(false),
    isPaused: () => paused,
    status
  };
}

// Keeps the on/off switch in the hub database (a tiny table), so it survives restarts.
export function createChatSettingsStore(pool) {
  let ready = null;
  const init = () => (ready ||= pool.query(`CREATE TABLE IF NOT EXISTS hub_settings (key TEXT PRIMARY KEY, data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`));
  return {
    async load() {
      await init();
      const { rows } = await pool.query("SELECT data FROM hub_settings WHERE key = 'chat'");
      return Boolean(rows[0]?.data?.paused);
    },
    async save(paused) {
      await init();
      await pool.query(
        `INSERT INTO hub_settings (key, data, updated_at) VALUES ('chat', $1::jsonb, NOW()) ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
        [JSON.stringify({ paused: Boolean(paused) })]
      );
    }
  };
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

/**
 * Host-only controls, behind the same HUB_ADMIN_KEY as the other host tools (x-admin-key header):
 *   GET  /status  is the bot on, is it connected to Twitch, which chats it follows
 *   POST /pause   leave every chat and ignore all !dg commands (kept across restarts)
 *   POST /resume  switch it back on
 */
export function createChatAdminRouter({ hub, registry, adminKey = process.env.HUB_ADMIN_KEY || "" }) {
  const router = express.Router();

  function admin(request, response, next) {
    if (!adminKey) return response.status(403).json({ error: "HUB_ADMIN_KEY er ikke sat på serveren." });
    if (registry.isLockedOut(request, "admin")) return response.status(429).json({ error: "For mange forkerte forsøg. Prøv igen om lidt." });
    if (safeEqual(request.headers["x-admin-key"] || "", adminKey)) return next();
    registry.recordFailure(request, "admin");
    return response.status(403).json({ error: "Kun serverens ejer kan det." });
  }

  router.use((_request, response, next) => { response.set("Cache-Control", "no-store"); next(); });
  router.get("/status", admin, (_request, response) => response.json(hub.status()));
  router.post("/pause", admin, async (_request, response) => { await hub.pause(); response.json(hub.status()); });
  router.post("/resume", admin, async (_request, response) => { await hub.resume(); response.json(hub.status()); });
  return router;
}
