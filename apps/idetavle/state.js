import crypto from "node:crypto";

// The idea board: ideas, the host's own verdicts, the streamer's answers, and a run of show made of segments.
// Two kinds of visitors: the host (password) and the guest (only has the link). viewFor() decides what each one gets.
export const FIELDS = ["hvad", "hvorfor", "hvordan", "hvornaar"];
export const VERDICTS = ["koer", "ret", "drop"];
export const ANSWERS = ["godkendt", "afvist"];
export const MAX_IDEAS = 500;
export const MAX_SEGMENTS = 60;
export const MAX_PER_DROP = 10; // ideas in one call to the inbox
export const MAX_INBOX = 100; // ideas from the inbox that the host has not dealt with yet

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const isId = (value) => typeof value === "string" && ID_RE.test(value);
export const has = (object, id) => isId(id) && Object.hasOwn(object, id);
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const text = (value, max, fallback = "") => (typeof value === "string" ? value.replace(/\r\n?/g, "\n").trim().slice(0, max) : fallback);
const line = (value, max, fallback = "") => (typeof value === "string" ? text(value.replace(/\s+/g, " "), max) : fallback);

export const emptyState = () => ({ ideer: {}, holdninger: {}, svar: {}, regler: "", plan: { titel: "", start: "", segmenter: [] } });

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

export function cleanSegment(input, existing = {}) {
  const titel = line(input?.titel, 200, existing.titel || "");
  if (!titel) return null;
  const minutter = Number(input?.minutter ?? existing.minutter ?? 0);
  return {
    id: existing.id || crypto.randomUUID(),
    titel,
    minutter: Number.isFinite(minutter) ? Math.round(Math.min(1440, Math.max(0, minutter))) : existing.minutter || 0,
    note: text(input?.note, 2000, existing.note || ""),
    ide: input?.ide === undefined ? existing.ide || "" : isId(input.ide) ? input.ide : ""
  };
}

export function cleanPlan(input, existing) {
  return {
    ...existing,
    titel: line(input?.titel, 120, existing.titel),
    start: typeof input?.start === "string" && /^(([01]\d|2[0-3]):[0-5]\d)?$/.test(input.start) ? input.start : existing.start
  };
}

// Puts the segments in the order of ids. Ones that are not mentioned (just added by someone else) stay, last.
export function reorder(segments, ids) {
  const byId = new Map(segments.map((segment) => [segment.id, segment]));
  const ordered = [...new Set(Array.isArray(ids) ? ids : [])].map((id) => byId.get(id)).filter(Boolean);
  return [...ordered, ...segments.filter((segment) => !ordered.includes(segment))];
}

// Adds what is not there yet. Nothing that is already on the board is changed, so the same file can be read in twice.
// Accepts an export, or just { ideer: [ { titel, hvad, … } ] }.
export function importInto(state, input) {
  const count = { ideer: 0, holdninger: 0, svar: 0 };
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
  if (!state.regler) state.regler = text(input?.regler, 20000);
  if (!state.plan.segmenter.length && isObject(input?.plan)) {
    const segmenter = (Array.isArray(input.plan.segmenter) ? input.plan.segmenter : []).slice(0, MAX_SEGMENTS).map((raw) => cleanSegment(raw)).filter(Boolean);
    state.plan = { ...cleanPlan(input.plan, state.plan), segmenter };
  }
  return count;
}

const waiting = (state, id) => state.ideer[id].indbakke && !state.ideer[id].vis && !has(state.holdninger, id);

// The inbox: anyone with the address can hand in ideas, but only the host sees them until they are shown to the guest.
// An idea with a title that is already on the board is left out, so a repeated call does no harm. Returns how many usable
// ideas were in the call (not how many were new, which would tell what is on the board), or null when the inbox is full.
export function dropInto(state, input) {
  const ideas = (Array.isArray(input?.ideer) ? input.ideer : []).slice(0, MAX_PER_DROP).map((raw) => {
    const { titel, hvad, hvorfor, hvordan, hvornaar, moenster, links, forael } = raw || {};
    return cleanIdea({ titel, hvad, hvorfor, hvordan, hvornaar, moenster, links, forael }, { kilde: "claude", vis: false, indbakke: true });
  }).filter((idea) => idea && idea.hvad);
  const ids = Object.keys(state.ideer);
  if (ids.length + ideas.length > MAX_IDEAS || ids.filter((id) => waiting(state, id)).length + ideas.length > MAX_INBOX) return null;
  const key = (idea) => idea.titel.toLowerCase();
  const titles = new Set(Object.values(state.ideer).map(key));
  let nr = Date.now();
  for (const idea of ideas) {
    if (titles.has(key(idea))) continue;
    titles.add(key(idea));
    state.ideer[crypto.randomUUID()] = { ...idea, nr: nr++ };
  }
  return ideas.length;
}

const guestLink = (link) => { try { return !/(^|\.)notion\.(so|com|site)$/.test(new URL(link.u).hostname); } catch { return false; } };

export const guestCanSee = (state, id) => has(state.ideer, id) && state.ideer[id].vis === true;

// What the guest's link gets. Built field by field, so something new on an idea stays private until it is added here.
function guestView(state) {
  const ideer = {}, svar = {};
  for (const id of Object.keys(state.ideer)) {
    if (!guestCanSee(state, id)) continue;
    const idea = state.ideer[id], shown = idea.gaest || idea;
    ideer[id] = { titel: shown.titel, hilsen: idea.gaest?.hilsen || "", ...Object.fromEntries(FIELDS.map((key) => [key, shown[key]])), links: idea.links.filter(guestLink), nr: idea.nr };
    if (has(state.svar, id)) svar[id] = { svar: state.svar[id].svar, kommentar: state.svar[id].kommentar };
  }
  const segmenter = state.plan.segmenter.map((segment) => ({ ...segment, ide: has(ideer, segment.ide) ? segment.ide : "" }));
  return { rolle: "gaest", ideer, svar, plan: { ...state.plan, segmenter } };
}

export const viewFor = (state, isHost) => (isHost ? { rolle: "vaert", ...state } : guestView(state));
