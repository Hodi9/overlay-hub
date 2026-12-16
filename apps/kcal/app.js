import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { DEFAULT_TIMER, MAX_ENTRIES, cleanChannel, cleanEntry, cleanPlan, parseChat, restore, timerAction, total } from "./state.js";
import { createChatListener } from "../_lib/modChat.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

// Kcal challenge: the overlay is /kcal/ and the panel /kcal/control.html.
// With a channel (?profile=<id>) each channel has its own challenge and uses the channel's keys.
// The broadcaster and mods can also use commands in the Twitch chat set in the panel (see parseChat in state.js).
// Tests pass chat: null (no Twitch) and call router.onChat themselves.
// Two mods typing the same "!kcal 500" for the same food within this window count once.
const CHAT_REPEAT_MS = 5000;

export function createKcalApp(context = {}) {
  const router = express.Router();
  const controlPassword = process.env.KCAL_CONTROL_PASSWORD || "";
  const stateId = context.stateId || "primary";
  const isChannel = Boolean(context.authorizeControl);
  let { plan, timer, entries } = restore({});
  let db = context.pool || null;
  const listeners = new Set();
  const chat = context.chat === undefined ? createChatListener({ name: "kcal", onMessage: (message, username) => onChat(message, username) }) : context.chat;
  let lastChatAdd = { key: "", at: 0 };

  const requireAuth = (req, res, next) => {
    const ok = isChannel ? context.authorizeControl(req) : !controlPassword || safeEqual(req.headers["x-kcal-key"] || "", controlPassword);
    if (ok) return next();
    res.status(401).json({ error: "Forkert eller manglende adgangskode." });
  };

  const ready = (async () => {
    if (!db) return;
    await db.query(`CREATE TABLE IF NOT EXISTS kcal_state (id TEXT PRIMARY KEY, data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    const { rows } = await db.query("SELECT data FROM kcal_state WHERE id = $1", [stateId]);
    if (rows[0]) ({ plan, timer, entries } = restore(rows[0].data));
  })().catch((error) => {
    console.error("kcal: database unavailable; using in-memory state.", error);
    db = null;
  }).then(() => { if (plan.chatChannel) chat?.follow(plan.chatChannel); });
  router.ready = ready;

  // serverNow lets the overlay correct for a clock on the streaming PC that is a little off.
  const payload = () => ({ plan, timer, entries, total: total(entries), serverNow: Date.now(), chatListening: chat ? chat.channel() : "", passwordRequired: !isChannel && Boolean(controlPassword) });

  function commit() {
    db?.query(
      `INSERT INTO kcal_state (id, data, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [stateId, JSON.stringify({ plan, timer, entries })]
    ).catch((error) => console.error("kcal: could not save state.", error));
    const message = `data: ${JSON.stringify(payload())}\n\n`;
    for (const response of listeners) response.write(message);
    return payload();
  }

  // The changes the panel and the chat share. Each returns false when there was nothing to do.
  function addEntry(input) {
    const entry = cleanEntry(input);
    if (!entry) return false;
    entries = [...entries, entry].slice(-MAX_ENTRIES);
    return true;
  }
  function setTotal(wanted, by) {
    const entry = cleanEntry({ kcal: Math.round(wanted) - total(entries), food: "Rettet", by });
    if (entry) entries = [...entries, entry].slice(-MAX_ENTRIES);
    return true;
  }

  function onChat(message, username) {
    const action = parseChat(message, plan);
    if (!action) return;
    if (action.type === "add") {
      const key = `${action.kcal}|${action.food.toLowerCase()}`;
      const now = Date.now();
      if (key === lastChatAdd.key && now - lastChatAdd.at < CHAT_REPEAT_MS) return;
      lastChatAdd = { key, at: now };
      if (addEntry({ kcal: action.kcal, food: action.food, by: username })) commit();
    } else if (action.type === "set") {
      if (action.total !== total(entries)) { setTotal(action.total, username); commit(); }
    } else if (action.type === "undo") {
      if (entries.length) { entries = entries.slice(0, -1); commit(); }
    } else if (action.type === "timer") {
      const next = timerAction(timer, plan, action.body);
      if (next) { timer = next; commit(); }
    }
  }
  router.onChat = onChat; // for tests

  router.use((req, res, next) => {
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    if (req.path.startsWith("/api/")) res.setHeader("Cache-Control", "no-store");
    ready.then(() => next(), next);
  });
  router.use(express.json({ limit: "16kb" }));

  router.get("/api/state", (_req, res) => res.json(payload()));

  router.get("/api/events", (req, res) => {
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" });
    res.flushHeaders();
    listeners.add(res);
    res.write(`data: ${JSON.stringify(payload())}\n\n`);
    const keepAlive = setInterval(() => res.write(": keep-alive\n\n"), 20000);
    req.on("close", () => {
      clearInterval(keepAlive);
      listeners.delete(res);
    });
  });

  router.post("/api/login", requireAuth, (_req, res) => res.json({ ok: true }));

  router.patch("/api/plan", requireAuth, async (req, res) => {
    if (typeof req.body?.chatChannel === "string" && cleanChannel(req.body.chatChannel) === null) {
      return res.status(400).json({ error: "Det ligner ikke et Twitch-navn." });
    }
    const before = plan.chatChannel;
    plan = cleanPlan(req.body, plan);
    if (plan.chatChannel !== before) {
      commit();
      await chat?.follow(plan.chatChannel);
    }
    res.json(commit());
  });

  // Something eaten: { kcal, food }.
  router.post("/api/add", requireAuth, (req, res) => {
    if (!addEntry({ kcal: req.body?.kcal, food: req.body?.food })) return res.status(400).json({ error: "Skriv et antal kcal." });
    res.json(commit());
  });

  // Sets the total to a number by adding one correction line with the difference.
  router.post("/api/set-total", requireAuth, (req, res) => {
    const wanted = Number(req.body?.total);
    if (!Number.isFinite(wanted) || wanted < 0) return res.status(400).json({ error: "Skriv det rigtige antal kcal." });
    setTotal(wanted);
    res.json(commit());
  });

  router.post("/api/undo", requireAuth, (_req, res) => {
    entries = entries.slice(0, -1);
    res.json(commit());
  });

  router.delete("/api/entries/:id", requireAuth, (req, res) => {
    entries = entries.filter((entry) => entry.id !== req.params.id);
    res.json(commit());
  });

  router.post("/api/timer", requireAuth, (req, res) => {
    const next = timerAction(timer, plan, req.body);
    if (!next) return res.status(400).json({ error: "Skriv tiden som t:mm:ss, fx 13:42:08." });
    timer = next;
    res.json(commit());
  });

  // Starts over: no kcal, timer back to the full length. The plan (texts, goal, colours) stays.
  router.post("/api/reset-all", requireAuth, (_req, res) => {
    entries = [];
    timer = { ...DEFAULT_TIMER };
    res.json(commit());
  });

  router.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    console.error("kcal:", error);
    res.status(error.status || 500).json({ error: "Kcal-overlayet kunne ikke gemme ændringen." });
  });

  router.use(express.static(path.join(__dirname, "public"), { extensions: ["html"] }));

  if (!isChannel && !controlPassword) console.log("ADVARSEL: KCAL_CONTROL_PASSWORD er ikke sat — kcal-panelet er ubeskyttet for alle med linket.");

  return router;
}
