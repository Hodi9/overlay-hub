import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { createCounter } from "../_lib/channels.js";
import { MAX_IDEAS, MAX_PLANS, MAX_SEGMENTS, MAX_SHELF, PLAN_KEY, cleanAnswer, cleanIdea, cleanPlan, cleanReaction, cleanReactions, cleanSegment, cleanSegments, cleanVerdict, dropInto, emptyState, guestCanSee, guestCanSeePlan, guestCanSeeShelved, has, importInto, isId, reorder, shelve, upgrade, viewFor } from "./state.js";

import { KINDS, STALE, asText, createAdviser } from "./claude.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// The version of the page on the server. An open page that is older reloads itself after a deploy.
const PAGE = path.join(__dirname, "public", "index.html");
const BUILD = crypto.createHash("sha1").update(fs.readFileSync(PAGE)).digest("hex").slice(0, 12);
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
      return upgrade((await pool.query("SELECT data FROM idetavle_state WHERE id = 'primary'")).rows[0].data);
    },
    async change(fn) {
      await setup();
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const state = upgrade((await client.query("SELECT data FROM idetavle_state WHERE id = 'primary' FOR UPDATE")).rows[0].data);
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
// Everyone with the address is the guest: sees the ideas that are shown to them, answers, and edits the plans.
// The host logs in with IDETAVLE_PASSWORD. Without that variable nobody can be the host.
export function createIdeaBoardApp({ pool = null, password = process.env.IDETAVLE_PASSWORD || "", claude = { apiKey: process.env.ANTHROPIC_API_KEY, limit: Number(process.env.IDETAVLE_CLAUDE_LOFT) || 5 } } = {}) {
  const adviser = createAdviser(claude);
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

  const view = (state, req) => ({ ...viewFor(state, req.isHost), build: BUILD, ...(req.isHost ? { gemmes: Boolean(pool), claude: { klar: adviser.enabled, loft: adviser.limit, brugt: spent(state) } } : {}) });
  const month = () => new Date().toISOString().slice(0, 7);
  const spent = (state) => (state.forbrug.maaned === month() ? state.forbrug.brugt : 0);
  const ping = () => { for (const listener of listeners) listener.write("data: ny\n\n"); };
  // Saves, tells every open page that there is something new, and answers with what this visitor may see.
  const change = (fn) => async (req, res) => {
    const { state, result } = await store.change((draft) => fn(draft, req));
    ping();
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

  // The inbox (see dropInto): lets a script or an assistant hand in ideas and plans without the host's password.
  router.post("/api/indbakke", express.json({ limit: "512kb" }), change((state, req) => {
    const modtaget = dropInto(state, req.body);
    if (modtaget === null) throw problem(429, "Indbakken er fuld. Tag stilling til nogle af de nye idéer og køreplaner først.");
    if (!modtaget) throw problem(400, "Hver idé skal have en titel og et hvad, og hver køreplan en titel og segmenter.");
    return { modtaget };
  }));

  router.post("/api/import", hostOnly, express.json({ limit: "3mb" }), change((state, req) => importInto(state, req.body)));

  // The plans: both the host and the guest can make, change, move and remove them. A plan is a list of segments, and its
  // date puts it on the calendar. A plan the host has not shown yet does not exist for the guest.
  const findPlan = (state, req) => {
    const { id } = req.params;
    if (!(req.isHost ? has(state.planer, id) : guestCanSeePlan(state, id))) throw problem(404, "Køreplanen findes ikke længere.");
    return state.planer[id];
  };
  const findSegment = (plan, id) => {
    const at = plan.segmenter.findIndex((segment) => segment.id === id);
    if (at < 0) throw problem(404, "Segmentet findes ikke længere.");
    return at;
  };
  const findShelved = (state, req, id) => {
    const at = state.hylde.findIndex((item) => item.id === id && (req.isHost || guestCanSeeShelved(item)));
    if (at < 0) throw problem(404, "Segmentet ligger der ikke længere.");
    return at;
  };
  const checkIdea = (state, req, segment) => ({ ...segment, ide: (req.isHost ? has(state.ideer, segment.ide) : guestCanSee(state, segment.ide)) ? segment.ide : "" });

  // The host's move in the pipeline decides who can see the plan: a draft is hidden, unless the guest made it.
  const visibleAs = (status, own, otherwise) => (status === undefined ? otherwise : status !== "ide" || !!own);
  router.post("/api/planer", small, change((state, req) => {
    if (Object.keys(state.planer).length >= MAX_PLANS) throw problem(400, "Der er ikke plads til flere køreplaner. Slet en gammel først.");
    const id = crypto.randomUUID();
    const { status, vis, gaest } = req.body || {}, own = !req.isHost || gaest === true;
    const plan = cleanPlan({ ...req.body, gaest: own, status: status || (req.isHost ? undefined : req.body?.dato ? "planlagt" : "ide"), vis: !req.isHost || visibleAs(status, own, vis === true) }); // a new plan of the host starts as a hidden draft
    state.planer[id] = { ...plan, segmenter: cleanSegments(req.body?.segmenter).map((segment) => checkIdea(state, req, segment)), reaktioner: cleanReactions(req.body?.reaktioner) }; // reaktioner: used to undo a removal
    return { id };
  }));
  router.patch("/api/planer/:id", small, change((state, req) => {
    const plan = findPlan(state, req), { status, dato = plan.dato } = req.body || {};
    if (status === "planlagt" && !dato) throw problem(400, "Vælg en dag først.");
    state.planer[req.params.id] = cleanPlan({ ...req.body, gaest: undefined, vis: req.isHost ? visibleAs(status, plan.gaest, req.body?.vis) : undefined }, plan);
  }));
  router.delete("/api/planer/:id", change((state, req) => { findPlan(state, req); delete state.planer[req.params.id]; }));
  router.put("/api/planer/:id/orden", small, change((state, req) => { const plan = findPlan(state, req); plan.segmenter = reorder(plan.segmenter, req.body?.ids); }));
  router.post("/api/planer/:id/segmenter", small, change((state, req) => {
    const plan = findPlan(state, req);
    if (plan.segmenter.length >= MAX_SEGMENTS) throw problem(400, `Køreplanen er fuld (${MAX_SEGMENTS} segmenter).`);
    const at = Number.isInteger(req.body?.plads) ? Math.max(0, req.body.plads) : plan.segmenter.length; // plads: where it was dropped
    const free = (id) => isId(id) && !plan.segmenter.some((other) => other.id === id);
    if (req.body?.hylde) { // from the shelf, with the guest's answer if it had one
      const from = findShelved(state, req, req.body.hylde), item = state.hylde[from];
      const segment = cleanSegment(item, free(item.id) ? { id: item.id } : {});
      state.hylde.splice(from, 1);
      plan.segmenter.splice(at, 0, segment);
      if (item.svar) plan.reaktioner = { ...plan.reaktioner, [segment.id]: item.svar };
      return;
    }
    const { id } = req.body || {}; // sent when a removal is undone, so the guest's answer still belongs to it
    const segment = cleanSegment(req.body, free(id) ? { id } : {});
    if (!segment) throw problem(400, "Skriv, hvad segmentet hedder.");
    plan.segmenter.splice(at, 0, checkIdea(state, req, segment));
  }));
  router.patch("/api/planer/:id/segmenter/:segment", small, change((state, req) => {
    const plan = findPlan(state, req), at = findSegment(plan, req.params.segment), old = plan.segmenter[at];
    plan.segmenter[at] = cleanSegment({ ...req.body, ide: undefined }, old) || old;
  }));
  router.delete("/api/planer/:id/segmenter/:segment", change((state, req) => { const plan = findPlan(state, req); plan.segmenter.splice(findSegment(plan, req.params.segment), 1); }));
  // Takes a segment out of the plan. gem: put it on the shelf (not needed when it is just an idea that is on the board).
  router.post("/api/planer/:id/segmenter/:segment/ud", small, change((state, req) => {
    const plan = findPlan(state, req), at = findSegment(plan, req.params.segment);
    if (req.body?.gem && state.hylde.length >= MAX_SHELF) throw problem(400, "Der er ikke plads til flere løse segmenter. Slet nogle først.");
    const [segment] = plan.segmenter.splice(at, 1);
    if (!req.body?.gem) return;
    state.hylde = [shelve(segment, { vis: plan.vis, fra: plan.titel, svar: plan.reaktioner?.[segment.id] }), ...state.hylde.filter((item) => item.id !== segment.id)];
  }));
  router.delete("/api/hylde/:id", change((state, req) => { state.hylde.splice(findShelved(state, req, req.params.id), 1); }));
  // The guest's like or dislike and comment, on the plan itself (PLAN_KEY) or on one of its segments.
  router.put("/api/planer/:id/svar/:target", small, change((state, req) => {
    if (req.isHost) throw problem(403, "Kun Aggo kan svare her.");
    const plan = findPlan(state, req), { target } = req.params;
    if (target !== PLAN_KEY) findSegment(plan, target);
    plan.reaktioner = { ...plan.reaktioner, [target]: cleanReaction({ svar: req.body?.svar, kommentar: req.body?.kommentar }, plan.reaktioner?.[target]) };
  }));
  // Shows everything that waits in the inbox in one go.
  router.post("/api/planer-vis", hostOnly, change((state) => { for (const [id, plan] of Object.entries(state.planer)) state.planer[id] = cleanPlan({ vis: true }, plan); }));

  // Claude's advice on a plan or an idea (see claude.js). The answer is kept in the state, so it is there after a reload.
  const target = (state, { type, id, slags }) => {
    if (!KINDS.includes(slags) || !has({ plan: state.planer, ide: state.ideer }[type] || {}, id)) throw problem(404, "Den findes ikke længere.");
    return `${type}_${id}`;
  };
  const settle = (state, reserved, price) => { if (state.forbrug.maaned === month()) state.forbrug.brugt = Math.max(0, state.forbrug.brugt - reserved + price); };
  router.get("/api/raad/:type/:id/:slags", hostOnly, async (req, res) => {
    const state = await store.read(), { type, id, slags } = req.params;
    target(state, req.params);
    res.json({ tekst: asText(state, type, id, slags) });
  });
  router.delete("/api/raad/:type/:id/:slags", hostOnly, change((state, req) => { delete state.raad[target(state, req.params)]?.[req.params.slags]; }));
  router.post("/api/raad/:type/:id/:slags", hostOnly, async (req, res) => {
    if (!adviser.enabled) throw problem(503, "ANTHROPIC_API_KEY er ikke sat på serveren.");
    const { type, id, slags } = req.params, nr = crypto.randomUUID();
    const { state, result: reserved } = await store.change((draft) => {
      const key = target(draft, req.params), old = draft.raad[key]?.[slags];
      if (old?.venter && Date.now() - old.tid < STALE) throw problem(409, "Claude er allerede i gang.");
      const price = adviser.reserve(draft, type, id, slags);
      if (spent(draft) + price > adviser.limit) throw problem(402, "Månedens loft for Claude er nået.");
      draft.forbrug = { maaned: month(), brugt: spent(draft) + price };
      for (const other of Object.keys(draft.raad)) { const [, kind, rest] = other.match(/^(plan|ide)_(.*)$/) || []; if (!has(kind === "plan" ? draft.planer : draft.ideer, rest)) delete draft.raad[other]; }
      draft.raad[key] = { ...draft.raad[key], [slags]: { nr, tid: Date.now(), venter: true, svar: old?.svar || null } };
      return price;
    });
    ping();
    res.json(view(state, req));
    // The page is told through the ping when the answer is here, so no request has to wait for it.
    const outcome = await adviser.ask(state, type, id, slags).then(({ svar, pris }) => ({ svar, pris }), (error) => ({ fejl: error.shown ? error.message : "Noget gik galt. Prøv igen.", pris: error.pris ?? (error.gratis ? 0 : reserved) }));
    await store.change((draft) => {
      settle(draft, reserved, outcome.pris);
      const entry = draft.raad[`${type}_${id}`]?.[slags];
      if (entry?.nr !== nr) return; // removed or asked again meanwhile
      draft.raad[`${type}_${id}`][slags] = { nr, tid: Date.now(), svar: outcome.svar || entry.svar, ...(outcome.fejl ? { fejl: outcome.fejl } : {}) };
    }).catch((error) => console.error("idetavle, Claude:", error.message));
    ping();
  });

  router.use("/api", (_req, _res, next) => next(problem(404, "Findes ikke.")));
  router.get("/", (_req, res) => res.sendFile(PAGE, { cacheControl: false }));

  router.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    if (!error.shown) console.error("idetavle:", error.message);
    res.status(error.status || 500).json({ error: error.shown ? error.message : "Tavlen kunne ikke gemme eller hente. Prøv igen om lidt." });
  });

  if (!password) console.warn("idetavle: IDETAVLE_PASSWORD is not set, so nobody can log in as the host.");
  return router;
}
