import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { createCounter } from "../_lib/channels.js";
import { MAX_IDEAS, MAX_SEGMENTS, cleanAnswer, cleanIdea, cleanPlan, cleanSegment, cleanVerdict, dropInto, emptyState, guestCanSee, has, importInto, reorder, viewFor } from "./state.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const digest = (value) => crypto.createHash("sha256").update(String(value)).digest();
const problem = (status, message) => Object.assign(new Error(message), { status, shown: true });

// The database is read for every request and changed inside a transaction, so nothing is lost when two people
// save at once or when an old and a new instance overlap during a deploy. Without a database it lives in memory.
function createStore(pool) {
  if (!pool) {
    let state = emptyState();
    return {
      read: async () => state,
      change: async (fn) => { const next = structuredClone(state); const result = fn(next); state = next; return { state, result }; }
    };
  }
  let ready = null;
  const setup = () => (ready ||= (async () => {
    await pool.query(`CREATE TABLE IF NOT EXISTS idetavle_state (id TEXT PRIMARY KEY, data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await pool.query(`INSERT INTO idetavle_state (id, data) VALUES ('primary', $1::jsonb) ON CONFLICT (id) DO NOTHING`, [JSON.stringify(emptyState())]);
  })().catch((error) => { ready = null; throw error; }));
  return {
    async read() {
      await setup();
      return (await pool.query("SELECT data FROM idetavle_state WHERE id = 'primary'")).rows[0].data;
    },
    async change(fn) {
      await setup();
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const state = (await client.query("SELECT data FROM idetavle_state WHERE id = 'primary' FOR UPDATE")).rows[0].data;
        const result = fn(state);
        await client.query("UPDATE idetavle_state SET data = $1::jsonb, updated_at = NOW() WHERE id = 'primary'", [JSON.stringify(state)]);
        await client.query("COMMIT");
        return { state, result };
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    }
  };
}

// The idea board and run of show. Hidden: only mounted at the secret address in IDETAVLE_PATH (see server.js).
// Everyone with the address is the guest: sees the ideas that are shown to them, answers, and edits the run of show.
// The host logs in with IDETAVLE_PASSWORD. Without that variable nobody can be the host.
export function createIdeaBoardApp({ pool = null, password = process.env.IDETAVLE_PASSWORD || "" } = {}) {
  const router = express.Router();
  const store = createStore(pool);
  const listeners = new Set();
  const failures = createCounter({ windowMs: 10 * 60 * 1000, max: 10 });

  router.use((_req, res, next) => {
    res.set({ "X-Robots-Tag": "noindex, nofollow", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" }); // no-referrer: links out must not give the address away
    next();
  });

  // No key = the guest. A key has to be right; a wrong one is an error and not "guest", so the page can say so.
  router.use("/api", (req, _res, next) => {
    const key = req.headers["x-idetavle-key"];
    req.isHost = false;
    if (!key) return next();
    if (!password) return next(problem(503, "IDETAVLE_PASSWORD er ikke sat på serveren, så man kan ikke logge ind."));
    if (failures.blocked(req.ip)) return next(problem(429, "For mange forkerte forsøg. Vent ti minutter."));
    let given = "";
    try { given = decodeURIComponent(key); } catch { /* stays empty and is refused below */ }
    if (!crypto.timingSafeEqual(digest(given), digest(password))) {
      failures.hit(req.ip);
      return next(problem(401, "Forkert adgangskode."));
    }
    req.isHost = true;
    next();
  });
  const hostOnly = (req, _res, next) => next(req.isHost ? undefined : problem(401, "Log ind først."));
  const small = express.json({ limit: "64kb" });

  const view = (state, req) => ({ ...viewFor(state, req.isHost), ...(req.isHost ? { gemmes: Boolean(pool) } : {}) });
  // Saves, tells every open page that there is something new, and answers with what this visitor may see.
  const change = (fn) => async (req, res) => {
    const { state, result } = await store.change((draft) => fn(draft, req));
    for (const listener of listeners) listener.write("data: ny\n\n");
    res.json({ ...view(state, req), ...(result ? { resultat: result } : {}) });
  };

  router.get("/api/state", async (req, res) => res.json(view(await store.read(), req)));

  // Only says that something changed, never what: EventSource cannot send the password.
  router.get("/api/events", (req, res) => {
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" });
    res.flushHeaders();
    listeners.add(res);
    const keepAlive = setInterval(() => res.write(": keep-alive\n\n"), 20000);
    req.on("close", () => { clearInterval(keepAlive); listeners.delete(res); });
  });

  // The guest's answer to one idea.
  router.put("/api/svar/:id", small, change((state, req) => {
    const { id } = req.params;
    if (req.isHost) throw problem(403, "Kun Aggo kan svare her.");
    if (!guestCanSee(state, id)) throw problem(404, "Idéen findes ikke længere.");
    state.svar[id] = cleanAnswer({ svar: req.body?.svar, kommentar: req.body?.kommentar }, state.svar[id], state.ideer[id].titel);
  }));

  router.put("/api/holdninger/:id", hostOnly, small, change((state, req) => {
    const { id } = req.params;
    if (!has(state.ideer, id)) throw problem(404, "Idéen findes ikke længere.");
    state.holdninger[id] = cleanVerdict({ dom: req.body?.dom, note: req.body?.note }, state.holdninger[id], state.ideer[id].titel);
  }));

  router.post("/api/ideer", hostOnly, small, change((state, req) => {
    if (Object.keys(state.ideer).length >= MAX_IDEAS) throw problem(400, "Tavlen er fuld.");
    const idea = cleanIdea(req.body);
    if (!idea) throw problem(400, "Skriv en titel.");
    const id = crypto.randomUUID();
    state.ideer[id] = idea;
    return { id };
  }));

  router.patch("/api/ideer/:id", hostOnly, small, change((state, req) => {
    const { id } = req.params;
    if (!has(state.ideer, id)) throw problem(404, "Idéen findes ikke længere.");
    state.ideer[id] = cleanIdea(req.body, state.ideer[id]) || state.ideer[id];
  }));

  // The verdict and the answer stay, so they can still be learned from (and come back if the idea does).
  router.delete("/api/ideer/:id", hostOnly, change((state, req) => {
    if (has(state.ideer, req.params.id)) delete state.ideer[req.params.id];
  }));

  // The inbox (see dropInto): lets a script or an assistant hand in ideas without the host's password.
  router.post("/api/indbakke", small, change((state, req) => {
    const modtaget = dropInto(state, req.body);
    if (modtaget === null) throw problem(429, "Indbakken er fuld. Bedøm eller slet nogle af de nye idéer først.");
    if (!modtaget) throw problem(400, "Hver idé skal have en titel og et hvad.");
    return { modtaget };
  }));

  router.post("/api/import", hostOnly, express.json({ limit: "3mb" }), change((state, req) => importInto(state, req.body)));

  // The run of show: both the host and the guest can change it.
  const findSegment = (state, id) => {
    const at = state.plan.segmenter.findIndex((segment) => segment.id === id);
    if (at < 0) throw problem(404, "Segmentet findes ikke længere.");
    return at;
  };
  router.patch("/api/plan", small, change((state, req) => { state.plan = cleanPlan(req.body, state.plan); }));
  router.put("/api/plan/orden", small, change((state, req) => { state.plan.segmenter = reorder(state.plan.segmenter, req.body?.ids); }));
  router.post("/api/plan/segmenter", small, change((state, req) => {
    if (state.plan.segmenter.length >= MAX_SEGMENTS) throw problem(400, `Køreplanen er fuld (${MAX_SEGMENTS} segmenter).`);
    const segment = cleanSegment(req.body);
    if (!segment) throw problem(400, "Skriv, hvad segmentet hedder.");
    if (!guestCanSee(state, segment.ide)) segment.ide = "";
    const at = Number.isInteger(req.body?.plads) ? Math.max(0, req.body.plads) : state.plan.segmenter.length; // plads: used to undo a removal
    state.plan.segmenter.splice(at, 0, segment);
    return { id: segment.id };
  }));
  router.patch("/api/plan/segmenter/:id", small, change((state, req) => {
    const at = findSegment(state, req.params.id), old = state.plan.segmenter[at];
    state.plan.segmenter[at] = cleanSegment({ ...req.body, ide: undefined }, old) || old;
  }));
  router.delete("/api/plan/segmenter/:id", change((state, req) => { state.plan.segmenter.splice(findSegment(state, req.params.id), 1); }));

  router.use("/api", (_req, _res, next) => next(problem(404, "Findes ikke.")));
  router.get("/", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html"), { cacheControl: false }));

  router.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    if (!error.shown) console.error("idetavle:", error.message);
    res.status(error.status || 500).json({ error: error.shown ? error.message : "Tavlen kunne ikke gemme eller hente. Prøv igen om lidt." });
  });

  if (!password) console.warn("idetavle: IDETAVLE_PASSWORD is not set, so nobody can log in as the host.");
  return router;
}
