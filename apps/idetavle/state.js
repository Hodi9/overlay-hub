import crypto from "node:crypto";

// The idea board: ideas, the host's own verdicts, the streamer's answers, and runs of show (plans) made of segments that can be put on a date.
// Two kinds of visitors: the host (password) and the guest (only has the link). viewFor() decides what each one gets.
export const FIELDS = ["hvad", "hvorfor", "hvordan", "hvornaar"];
export const VERDICTS = ["koer", "ret", "drop"];
export const ANSWERS = ["godkendt", "afvist"];
export const MAX_IDEAS = 500;
export const MAX_SEGMENTS = 60; // per plan
export const MAX_PLANS = 300;
export const MAX_SHELF = 100;
export const LEVELS = ["easy", "medium", "hard"];
// The pipeline. "ide" is a draft; a plan that is hidden from the guest is always a draft, so nothing else can be hidden.
export const STATUSES = ["ide", "vurdering", "klar", "planlagt", "streamet"];
export const MAX_PER_DROP = 40; // ideas, and plans, in one call to the inbox
export const MAX_INBOX = 100; // ideas from the inbox that the host has not dealt with yet

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const level = (value, fallback = "") => (value === "" || LEVELS.includes(value) ? value : fallback);
export const isId = (value) => typeof value === "string" && ID_RE.test(value);
export const has = (object, id) => isId(id) && Object.hasOwn(object, id);
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const text = (value, max, fallback = "") => (typeof value === "string" ? value.replace(/\r\n?/g, "\n").trim().slice(0, max) : fallback);
const line = (value, max, fallback = "") => (typeof value === "string" ? text(value.replace(/\s+/g, " "), max) : fallback);

export const emptyState = () => ({ ideer: {}, holdninger: {}, svar: {}, regler: "", planer: {}, hylde: [], raad: {}, forbrug: {} });

// raad: Claude's answers by target ("plan_<id>" or "ide_<id>") and kind. forbrug: dollars spent this month. Both only for the host.

// A plan from before the pipeline: hidden is a draft, shown is up for judgement or, with a date, planned.
const firstStatus = ({ vis, dato }) => (!vis ? "ide" : dato ? "planlagt" : "vurdering");

// The first version had one plan without a date. It keeps a fixed id, so reading twice gives the same plan.
export function upgrade(state) {
  const { plan, ...rest } = state;
  if (rest.planer) return { ...rest, hylde: rest.hylde || [], raad: rest.raad || {}, forbrug: rest.forbrug || {}, planer: Object.fromEntries(Object.entries(rest.planer).map(([id, p]) => [id, p.status ? p : { ...p, status: firstStatus(p) }])) };
  const used = plan && (plan.titel || plan.start || plan.segmenter?.length);
  return { ...rest, hylde: [], raad: {}, forbrug: {}, planer: used ? { foerste: { ...cleanPlan(plan, { vis: true, nr: 0 }), segmenter: plan.segmenter } } : {} };
}

function cleanLinks(input) {
  return (Array.isArray(input) ? input : [])
    .filter((link) => /^https:\/\/\S+$/.test(link?.u || ""))
    .slice(0, 10)
    .map((link) => ({ t: line(link.t, 200) || link.u.slice(0, 200), u: link.u.slice(0, 1000) }));
}

// The wording the guest sees instead of the idea's own, when the host has written one. null = use the idea as it is.
function cleanGuestText(input) {
  if (!isObject(input) || !line(input.titel, 200)) return null;
  return { titel: line(input.titel, 200), hilsen: text(input.hilsen, 1000), ...Object.fromEntries(FIELDS.map((key) => [key, text(input[key], 6000)])) };
}

// Returns null when there is no title. Missing fields keep what the idea already had.
export function cleanIdea(input, existing = {}) {
  const titel = line(input?.titel, 200, existing.titel || "");
  if (!titel) return null;
  const idea = { titel };
  for (const key of FIELDS) idea[key] = text(input?.[key], 6000, existing[key] || "");
  idea.moenster = text(input?.moenster, 4000, existing.moenster || "");
  idea.links = input?.links === undefined ? existing.links || [] : cleanLinks(input.links);
  idea.kilde = ["dig", "claude"].includes(input?.kilde) ? input.kilde : existing.kilde || "dig";
  idea.forael = isId(input?.forael) ? input.forael : existing.forael || "";
  idea.nr = Number.isFinite(input?.nr) ? input.nr : existing.nr ?? Date.now();
  idea.niveau = level(input?.niveau, existing.niveau);
  if (existing.indbakke) idea.indbakke = true; // came in through the inbox
  idea.vis = typeof input?.vis === "boolean" ? input.vis : existing.vis ?? false;
  idea.gaest = input?.gaest === undefined ? existing.gaest || null : cleanGuestText(input.gaest);
  return idea;
}

export function cleanVerdict(input, existing = {}, titel = "") {
  return {
    dom: input?.dom === undefined ? existing.dom || null : VERDICTS.includes(input.dom) ? input.dom : null,
    note: text(input?.note, 4000, existing.note || ""),
    titel: line(input?.titel, 200, titel || existing.titel || "")
  };
}

export function cleanAnswer(input, existing = {}, titel = "") {
  return {
    svar: input?.svar === undefined ? existing.svar || null : ANSWERS.includes(input.svar) ? input.svar : null,
    kommentar: text(input?.kommentar, 4000, existing.kommentar || ""),
    titel: line(input?.titel, 200, titel || existing.titel || "")
  };
}

// The guest's likes, dislikes and comments on a plan: { _plan: { svar, kommentar }, <segment id>: { … } }. Kept beside the
// segments and not on them, so an edit by the host never touches them and an undone removal gets its answer back.
export const PLAN_KEY = "_plan"; // not a valid id, so it cannot be mistaken for a segment
export function cleanReaction(input, existing = {}) {
  const { svar, kommentar } = cleanAnswer(input, existing);
  return { svar, kommentar };
}
export function cleanReactions(input) {
  const entries = Object.entries(isObject(input) ? input : {}).filter(([key, value]) => (key === PLAN_KEY || isId(key)) && isObject(value));
  return Object.fromEntries(entries.slice(0, MAX_SEGMENTS * 5).map(([key, value]) => [key, cleanReaction(value)]));
}

export function cleanSegment(input, existing = {}) {
  const titel = line(input?.titel, 200, existing.titel || "");
  if (!titel) return null;
  const minutter = Number(input?.minutter ?? existing.minutter ?? 0);
  return {
    id: existing.id || crypto.randomUUID(),
    titel,
    minutter: Number.isFinite(minutter) ? Math.round(Math.min(1440, Math.max(0, minutter))) : existing.minutter || 0,
    note: text(input?.note, 4000, existing.note || ""),
    under: typeof input?.under === "boolean" ? input.under : existing.under || false, // a sub-point of the segment above (2.1)
    niveau: level(input?.niveau, existing.niveau),
    ide: input?.ide === undefined ? existing.ide || "" : isId(input.ide) ? input.ide : ""
  };
}

const isDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().startsWith(value);

// Everything about a plan except its segments. An empty date means it is not on the calendar.
export function cleanPlan(input, existing = {}) {
  const plan = {
    titel: line(input?.titel, 120, existing.titel || ""),
    note: text(input?.note, 4000, existing.note || ""),
    start: typeof input?.start === "string" && /^(([01]\d|2[0-3]):[0-5]\d)?$/.test(input.start) ? input.start : existing.start || "",
    dato: typeof input?.dato === "string" && (input.dato === "" || isDate(input.dato)) ? input.dato : existing.dato || "",
    niveau: level(input?.niveau, existing.niveau),
    nr: existing.nr ?? (Number.isFinite(input?.nr) ? input.nr : Date.now()),
    vis: typeof input?.vis === "boolean" ? input.vis : existing.vis ?? false,
    segmenter: existing.segmenter || [],
    reaktioner: existing.reaktioner || {}
  };
  plan.status = STATUSES.includes(input?.status) ? input.status : existing.status || firstStatus(plan);
  if (input?.status === undefined && existing.status) {
    if (plan.vis && !existing.vis && plan.status === "ide") plan.status = "vurdering"; // just shown to the guest
    else if (plan.dato && !existing.dato && plan.status !== "streamet") plan.status = "planlagt"; // just got a day
  }
  if (!plan.vis) plan.status = "ide";
  else if (plan.status === "planlagt" && !plan.dato) plan.status = "klar"; // planned needs a day
  if (existing.gaest || input?.gaest === true) plan.gaest = true; // made by the guest, who can see it as a draft too
  if (existing.indbakke) plan.indbakke = existing.indbakke;
  return plan;
}

export function cleanSegments(input) {
  const used = new Set();
  return (Array.isArray(input) ? input : []).slice(0, MAX_SEGMENTS).map((raw) => {
    const segment = cleanSegment(raw, isId(raw?.id) && !used.has(raw.id) ? { id: raw.id } : {});
    if (segment) used.add(segment.id);
    return segment;
  }).filter(Boolean);
}

// The shelf: segments taken out of a plan, ready to be put into another one. vis: the guest could see the plan it came from.
export const shelve = (segment, { vis, fra, svar }) => ({ ...segment, vis: vis === true, fra: line(fra, 120), svar: svar ? cleanReaction(svar) : null });
export const guestCanSeeShelved = (item) => item.vis === true;

// Puts the segments in the order of ids. Ones that are not mentioned (just added by someone else) stay, last.
export function reorder(segments, ids) {
  const byId = new Map(segments.map((segment) => [segment.id, segment]));
  const ordered = [...new Set(Array.isArray(ids) ? ids : [])].map((id) => byId.get(id)).filter(Boolean);
  return [...ordered, ...segments.filter((segment) => !ordered.includes(segment))];
}

// Adds what is not there yet. Nothing that is already on the board is changed, so the same file can be read in twice.
// Accepts an export, or just { ideer: [ { titel, hvad, … } ] }. { niveauer: { id: "easy" } } fills in levels that are missing,
// and { segmentniveauer: { "title": "easy" } } does it for segments that do not come from an idea.
export function importInto(state, input) {
  const count = { ideer: 0, holdninger: 0, svar: 0, planer: 0, niveauer: 0 };
  const ideas = Array.isArray(input?.ideer) ? input.ideer.map((idea) => [idea?.id, idea]) : Object.entries(isObject(input?.ideer) ? input.ideer : {});
  let nr = Date.now();
  for (const [rawId, raw] of ideas) {
    const id = isId(rawId) ? rawId : crypto.randomUUID();
    if (has(state.ideer, id) || Object.keys(state.ideer).length >= MAX_IDEAS) continue;
    const idea = cleanIdea({ nr: nr++, ...(isObject(raw) ? raw : {}) }, { kilde: "claude" });
    if (!idea) continue;
    state.ideer[id] = idea;
    count.ideer += 1;
  }
  for (const [key, clean] of [["holdninger", cleanVerdict], ["svar", cleanAnswer]]) {
    for (const [id, raw] of Object.entries(isObject(input?.[key]) ? input[key] : {})) {
      if (!isId(id) || has(state[key], id) || !isObject(raw)) continue;
      state[key][id] = clean(raw);
      count[key] += 1;
    }
  }
  for (const [id, value] of Object.entries(isObject(input?.niveauer) ? input.niveauer : {})) {
    if (!has(state.ideer, id) || state.ideer[id].niveau || !LEVELS.includes(value)) continue;
    state.ideer[id].niveau = value;
    count.niveauer += 1;
  }
  const levels = isObject(input?.segmentniveauer) ? input.segmentniveauer : {};
  for (const segment of Object.values(state.planer).flatMap((plan) => plan.segmenter)) {
    if (segment.niveau || segment.ide || !Object.hasOwn(levels, segment.titel) || !LEVELS.includes(levels[segment.titel])) continue;
    segment.niveau = levels[segment.titel];
    count.niveauer += 1;
  }
  if (!state.regler) state.regler = text(input?.regler, 20000);
  const plans = isObject(input?.planer) ? input.planer : isObject(input?.plan) ? upgrade({ plan: input.plan }).planer : {};
  for (const [id, raw] of Object.entries(plans)) {
    if (!isId(id) || has(state.planer, id) || !isObject(raw) || Object.keys(state.planer).length >= MAX_PLANS) continue;
    state.planer[id] = { ...cleanPlan(raw, typeof raw.indbakke === "string" ? { indbakke: raw.indbakke.slice(0, 200) } : {}), segmenter: cleanSegments(raw.segmenter), reaktioner: cleanReactions(raw.reaktioner) };
    count.planer += 1;
  }
  const shelved = new Set(state.hylde.map((item) => item.id));
  for (const raw of Array.isArray(input?.hylde) ? input.hylde : []) {
    const segment = isId(raw?.id) && !shelved.has(raw.id) && state.hylde.length < MAX_SHELF ? cleanSegment(raw, { id: raw.id }) : null;
    if (!segment) continue;
    shelved.add(segment.id);
    state.hylde.push(shelve(segment, raw));
  }
  return count;
}

const waiting = (state, id) => state.ideer[id].indbakke && !state.ideer[id].vis && !has(state.holdninger, id);

// The inbox: anyone with the address can hand in ideas and plans, but only the host sees them until they are shown to the
// guest. What is already there (an idea with the same title, a plan that was handed in with the same title and date) is
// left out, so a repeated call does no harm. Returns how much of the call was usable (not how much was new, which would
// tell what is on the board), or null when the inbox is full.
export function dropInto(state, input) {
  const list = (value) => (Array.isArray(value) ? value : []).slice(0, MAX_PER_DROP);
  const ideas = list(input?.ideer).map((raw) => {
    const { titel, hvad, hvorfor, hvordan, hvornaar, moenster, links, forael, niveau } = raw || {};
    return cleanIdea({ titel, hvad, hvorfor, hvordan, hvornaar, moenster, links, forael, niveau }, { kilde: "claude", vis: false, indbakke: true });
  }).filter((idea) => idea && idea.hvad);
  const plans = list(input?.planer).map((raw) => {
    const { titel, note, start, dato, niveau, segmenter } = raw || {};
    const plan = cleanPlan({ titel, note, start, dato, niveau });
    return { ...plan, indbakke: `${plan.titel}|${plan.dato}`.toLowerCase(), segmenter: (Array.isArray(segmenter) ? segmenter : []).slice(0, MAX_SEGMENTS).map((s) => ({ ...cleanSegment(s), ide: line(s?.ide, 200) })).filter((s) => s.titel) };
  }).filter((plan) => plan.titel && plan.segmenter.length);
  const ids = Object.keys(state.ideer), planIds = Object.keys(state.planer);
  const waitingPlans = planIds.filter((id) => state.planer[id].indbakke && !state.planer[id].vis).length;
  if (ids.length + ideas.length > MAX_IDEAS || ids.filter((id) => waiting(state, id)).length + ideas.length > MAX_INBOX) return null;
  if (planIds.length + plans.length > MAX_PLANS || waitingPlans + plans.length > MAX_INBOX) return null;

  const byTitle = new Map(Object.entries(state.ideer).map(([id, idea]) => [idea.titel.toLowerCase(), id]));
  let nr = Date.now();
  for (const idea of ideas) {
    if (byTitle.has(idea.titel.toLowerCase())) continue;
    const id = crypto.randomUUID();
    byTitle.set(idea.titel.toLowerCase(), id);
    state.ideer[id] = { ...idea, nr: nr++ };
  }
  const known = new Set(Object.values(state.planer).map((plan) => plan.indbakke));
  for (const plan of plans) {
    if (known.has(plan.indbakke)) continue;
    known.add(plan.indbakke);
    // A segment points at its idea by title (or id) in the call and by id on the board.
    const segmenter = plan.segmenter.map((s) => ({ ...s, ide: has(state.ideer, s.ide) ? s.ide : byTitle.get(s.ide.toLowerCase()) || "" }));
    state.planer[crypto.randomUUID()] = { ...plan, segmenter, nr: nr++ };
  }
  return ideas.length + plans.length;
}

const guestLink = (link) => { try { return !/(^|\.)notion\.(so|com|site)$/.test(new URL(link.u).hostname); } catch { return false; } };

export const guestCanSeePlan = (state, id) => has(state.planer, id) && state.planer[id].vis === true;
export const guestCanSee = (state, id) => has(state.ideer, id) && state.ideer[id].vis === true;

// What the guest's link gets. Built field by field, so something new on an idea stays private until it is added here.
function guestView(state) {
  const ideer = {}, svar = {};
  for (const id of Object.keys(state.ideer)) {
    if (!guestCanSee(state, id)) continue;
    const idea = state.ideer[id], shown = idea.gaest || idea;
    ideer[id] = { titel: shown.titel, hilsen: idea.gaest?.hilsen || "", ...Object.fromEntries(FIELDS.map((key) => [key, shown[key]])), links: idea.links.filter(guestLink), niveau: idea.niveau || "", nr: idea.nr };
    if (has(state.svar, id)) svar[id] = { svar: state.svar[id].svar, kommentar: state.svar[id].kommentar };
  }
  const planer = {};
  for (const id of Object.keys(state.planer)) {
    if (!guestCanSeePlan(state, id)) continue;
    const { titel, note, start, dato, niveau, nr, status, segmenter, reaktioner = {} } = state.planer[id];
    planer[id] = { titel, note, start, dato, niveau, nr, status, reaktioner, segmenter: segmenter.map((segment) => ({ ...segment, ide: has(ideer, segment.ide) ? segment.ide : "" })) };
  }
  const hylde = state.hylde.filter(guestCanSeeShelved).map(({ id, titel, minutter, note, under, niveau, ide, fra }) => ({ id, titel, minutter, note, under, niveau, fra, ide: has(ideer, ide) ? ide : "" }));
  return { rolle: "gaest", ideer, svar, planer, hylde };
}

export const viewFor = (state, isHost) => (isHost ? { rolle: "vaert", ...state } : guestView(state));
