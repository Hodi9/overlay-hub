import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { MAX_HISTORY, MAX_PLAYERS, cleanPlan, cleanPlayer, parseAmount, restore, updatePlayer } from "./state.js";
import { imageFromDataUrl, packImages, sendImage, unpackImages } from "../_lib/images.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

// Casino standings: the overlay is /casino/ and the panel /casino/control.html.
// With a channel (?profile=<id>) each channel has its own list and uses the channel's keys.
export function createCasinoApp(context = {}) {
  const router = express.Router();
  const controlPassword = process.env.CASINO_CONTROL_PASSWORD || "";
  const stateId = context.stateId || "primary";
  const isChannel = Boolean(context.authorizeControl);
  let { plan, players, history } = restore({});
  let avatars = new Map();
  let db = context.pool || null;
  const listeners = new Set();

  const requireAuth = (req, res, next) => {
    const ok = isChannel ? context.authorizeControl(req) : !controlPassword || safeEqual(req.headers["x-casino-key"] || "", controlPassword);
    if (ok) return next();
    res.status(401).json({ error: "Forkert eller manglende adgangskode." });
  };

  const ready = (async () => {
    if (!db) return;
    await db.query(`CREATE TABLE IF NOT EXISTS casino_state (id TEXT PRIMARY KEY, data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    const { rows } = await db.query("SELECT data FROM casino_state WHERE id = $1", [stateId]);
    if (rows[0]) {
      ({ plan, players, history } = restore(rows[0].data));
      avatars = unpackImages(rows[0].data?.avatars);
    }
  })().catch((error) => {
    console.error("casino: database unavailable; using in-memory state.", error);
    db = null;
  });
  router.ready = ready;

  const payload = () => ({ plan, players, canUndo: history.length > 0, passwordRequired: !isChannel && Boolean(controlPassword) });

  function commit() {
    db?.query(
      `INSERT INTO casino_state (id, data, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [stateId, JSON.stringify({ plan, players, history, avatars: packImages(avatars) })]
    ).catch((error) => console.error("casino: could not save state.", error));
    const message = `data: ${JSON.stringify(payload())}\n\n`;
    for (const response of listeners) response.write(message);
    return payload();
  }

  // Remembers a player's numbers before a change, so "Fortryd" can put them back.
  function remember(player) {
    history = [...history, { id: player.id, balance: player.balance, start: player.start, at: Date.now() }].slice(-MAX_HISTORY);
  }

  router.use((req, res, next) => {
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    if (req.path.startsWith("/api/")) res.setHeader("Cache-Control", "no-store");
    ready.then(() => next(), next);
  });
  router.use(express.json({ limit: "600kb" })); // room for one avatar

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

  router.get("/api/avatar/:id", (req, res) => sendImage(avatars, req.params.id, res));

  router.post("/api/login", requireAuth, (_req, res) => res.json({ ok: true }));

  router.patch("/api/plan", requireAuth, (req, res) => {
    plan = cleanPlan(req.body, plan);
    res.json(commit());
  });

  router.post("/api/players", requireAuth, (req, res) => {
    if (players.length >= MAX_PLAYERS) return res.status(400).json({ error: `Højst ${MAX_PLAYERS} spillere.` });
    const start = req.body?.start;
    if (start !== undefined && String(start).trim() !== "" && parseAmount(start) === null) return res.status(400).json({ error: "Startbeløbet kunne ikke læses — skriv fx 250000 eller 250k." });
    const player = cleanPlayer({ name: req.body?.name, start });
    if (!player) return res.status(400).json({ error: "Skriv et navn." });
    players = [...players, player];
    res.json(commit());
  });

  // { name }, { start }, { balance } (the new amount) or { delta } (won/lost this much).
  router.patch("/api/players/:id", requireAuth, (req, res) => {
    const player = players.find((p) => p.id === req.params.id);
    if (!player) return res.status(404).json({ error: "Spilleren findes ikke." });
    const next = updatePlayer(player, req.body);
    if (!next) return res.status(400).json({ error: "Det kunne ikke læses — skriv et beløb, fx 330000 eller 330k." });
    if (next.balance !== player.balance || next.start !== player.start) remember(player);
    players = players.map((p) => (p.id === player.id ? next : p));
    res.json(commit());
  });

  router.put("/api/players/:id/avatar", requireAuth, (req, res) => {
    const id = req.params.id;
    if (!players.some((p) => p.id === id)) return res.status(404).json({ error: "Spilleren findes ikke." });
    const image = req.body?.dataUrl ? imageFromDataUrl(req.body.dataUrl) : null;
    if (req.body?.dataUrl && !image) return res.status(400).json({ error: "Billedet kunne ikke bruges. Vælg en PNG, JPG eller WebP." });
    if (image) avatars.set(id, image); else avatars.delete(id);
    players = players.map((p) => (p.id === id ? { ...p, avatar: image ? image.version : "" } : p));
    res.json(commit());
  });

  router.delete("/api/players/:id", requireAuth, (req, res) => {
    players = players.filter((p) => p.id !== req.params.id);
    history = history.filter((h) => h.id !== req.params.id);
    avatars.delete(req.params.id);
    res.json(commit());
  });

  // The order used when "sort by balance" is off.
  router.put("/api/order", requireAuth, (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const byId = new Map(players.map((p) => [p.id, p]));
    const ordered = ids.map((id) => byId.get(id)).filter(Boolean);
    players = [...ordered, ...players.filter((p) => !ordered.includes(p))];
    res.json(commit());
  });

  router.post("/api/undo", requireAuth, (_req, res) => {
    const last = history[history.length - 1];
    if (last) {
      history = history.slice(0, -1);
      players = players.map((p) => (p.id === last.id ? { ...p, balance: last.balance, start: last.start } : p));
    }
    res.json(commit());
  });

  // A new session: everybody back to even (balance = start). Names, pictures and starting amounts stay.
  router.post("/api/reset-all", requireAuth, (_req, res) => {
    players = players.map((p) => ({ ...p, balance: p.start }));
    history = [];
    res.json(commit());
  });

  router.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    console.error("casino:", error);
    res.status(error.status || 500).json({ error: "Casino-overlayet kunne ikke gemme ændringen." });
  });

  router.use(express.static(path.join(__dirname, "public"), { extensions: ["html"] }));

  if (!isChannel && !controlPassword) console.log("ADVARSEL: CASINO_CONTROL_PASSWORD er ikke sat — casino-panelet er ubeskyttet for alle med linket.");

  return router;
}
