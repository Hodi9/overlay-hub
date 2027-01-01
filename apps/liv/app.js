import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { changeLives, cleanPlan, rename, resetLives, restore, undo } from "./state.js";
import { imageFromDataUrl, packImages, sendImage, unpackImages } from "../_lib/images.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

// Lives for "Try Not To Laugh": the overlay is /liv/ and the panel /liv/control.html.
// With a channel (?profile=<id>) each channel has its own players and uses the channel's keys.
export function createLivApp(context = {}) {
  const router = express.Router();
  const controlPassword = process.env.LIV_CONTROL_PASSWORD || "";
  const stateId = context.stateId || "primary";
  const isChannel = Boolean(context.authorizeControl);
  const names = isChannel ? ["Spiller 1", "Spiller 2", "Spiller 3"] : undefined;
  let state = restore({}, names);
  let avatars = new Map();
  let db = context.pool || null;
  const listeners = new Set();

  const requireAuth = (req, res, next) => {
    const ok = isChannel ? context.authorizeControl(req) : !controlPassword || safeEqual(req.headers["x-liv-key"] || "", controlPassword);
    if (ok) return next();
    res.status(401).json({ error: "Forkert eller manglende adgangskode." });
  };

  const ready = (async () => {
    if (!db) return;
    await db.query(`CREATE TABLE IF NOT EXISTS liv_state (id TEXT PRIMARY KEY, data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    const { rows } = await db.query("SELECT data FROM liv_state WHERE id = $1", [stateId]);
    if (rows[0]) {
      state = restore(rows[0].data, names);
      avatars = unpackImages(rows[0].data?.avatars);
    }
  })().catch((error) => {
    console.error("liv: database unavailable; using in-memory state.", error);
    db = null;
  });
  router.ready = ready;

  const payload = () => ({ plan: state.plan, players: state.players, canUndo: state.history.length > 0, passwordRequired: !isChannel && Boolean(controlPassword) });

  function commit(next) {
    state = next;
    db?.query(
      `INSERT INTO liv_state (id, data, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [stateId, JSON.stringify({ ...state, avatars: packImages(avatars) })]
    ).catch((error) => console.error("liv: could not save state.", error));
    const message = `data: ${JSON.stringify(payload())}\n\n`;
    for (const response of listeners) response.write(message);
    return payload();
  }
  const answer = (res, next) => (next ? res.json(commit(next)) : res.status(404).json({ error: "Spilleren findes ikke." }));

  router.use((req, res, next) => {
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    if (req.path.startsWith("/api/")) res.setHeader("Cache-Control", "no-store");
    ready.then(() => next(), next);
  });
  router.use(express.json({ limit: "600kb" })); // room for one picture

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
  router.patch("/api/plan", requireAuth, (req, res) => answer(res, { ...state, plan: cleanPlan(req.body, state.plan) }));
  router.post("/api/players/:id/lose", requireAuth, (req, res) => answer(res, changeLives(state, req.params.id, -1)));
  router.post("/api/players/:id/gain", requireAuth, (req, res) => answer(res, changeLives(state, req.params.id, 1)));
  router.patch("/api/players/:id", requireAuth, (req, res) => answer(res, rename(state, req.params.id, req.body?.name)));
  router.post("/api/undo", requireAuth, (_req, res) => answer(res, undo(state)));
  router.post("/api/reset", requireAuth, (_req, res) => answer(res, resetLives(state)));

  router.put("/api/players/:id/avatar", requireAuth, (req, res) => {
    const id = req.params.id;
    if (!state.players.some((p) => p.id === id)) return answer(res, null);
    const image = req.body?.dataUrl ? imageFromDataUrl(req.body.dataUrl) : null;
    if (req.body?.dataUrl && !image) return res.status(400).json({ error: "Billedet kunne ikke bruges. Vælg en PNG, JPG eller WebP." });
    if (image) avatars.set(id, image); else avatars.delete(id);
    answer(res, { ...state, players: state.players.map((p) => (p.id === id ? { ...p, avatar: image ? image.version : "" } : p)) });
  });

  router.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    console.error("liv:", error);
    res.status(error.status || 500).json({ error: "Liv-overlayet kunne ikke gemme ændringen." });
  });

  router.use(express.static(path.join(__dirname, "public"), { extensions: ["html"] }));

  if (!isChannel && !controlPassword) console.log("ADVARSEL: LIV_CONTROL_PASSWORD er ikke sat — liv-panelet er ubeskyttet for alle med linket.");

  return router;
}
