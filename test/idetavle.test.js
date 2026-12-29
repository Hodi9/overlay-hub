import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createIdeaBoardApp } from "../apps/idetavle/app.js";
import { emptyState, importInto, reorder, upgrade, viewFor } from "../apps/idetavle/state.js";

const BOARD = {
  ideer: {
    vist: { titel: "Vist idé", hvad: "Hvad", hvorfor: "HEMMELIG begrundelse", moenster: "HEMMELIG tal", kilde: "claude", vis: true, links: [{ t: "Kilde", u: "https://example.com/a" }, { t: "HEMMELIG side", u: "https://app.notion.com/p/1" }], gaest: { titel: "Titel til gæsten", hvad: "Hvad", hilsen: "Hej" } },
    skjult: { titel: "HEMMELIG idé", hvad: "x" }
  },
  holdninger: { vist: { dom: "drop", note: "HEMMELIG note" }, skjult: { dom: "koer", note: "" } },
  regler: "HEMMELIG regel",
  planer: { kladde: { titel: "HEMMELIG plan", segmenter: [{ titel: "x" }] } }
};

async function withApp(options, fn) {
  const app = express();
  app.use("/hemmelig-sti", createIdeaBoardApp(options));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/hemmelig-sti`;
  const call = async (method, path, body, key) => {
    const response = await fetch(`${base}/api/${path}`, { method, headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(key ? { "x-idetavle-key": encodeURIComponent(key) } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, text, json: JSON.parse(text) };
  };
  try { await fn(call, base); } finally { server.closeAllConnections(); server.close(); }
}
const KEY = "blåbærgrød";

test("the guest never gets private fields, in any answer", async () => {
  await withApp({ password: KEY }, async (call, base) => {
    assert.equal((await call("POST", "import", BOARD, KEY)).status, 200);
    const seen = [
      await call("GET", "state"),
      await call("PUT", "svar/vist", { svar: "godkendt", kommentar: "Ja!" }),
      await call("POST", "planer", { titel: "Lørdag", start: "12:00", segmenter: [{ titel: "Intro", minutter: 15, ide: "skjult" }] }),
      await call("GET", "state"),
      await call("PUT", "svar/skjult", { svar: "godkendt" })
    ];
    for (const answer of seen) assert.doesNotMatch(answer.text, /HEMMELIG|holdninger|regler|moenster|kilde|skjult/);
    assert.deepEqual(seen.map((answer) => answer.status), [200, 200, 200, 200, 404]);
    assert.deepEqual(seen[0].json.ideer.vist.titel, "Titel til gæsten");
    assert.deepEqual(seen[0].json.ideer.vist.links, [{ t: "Kilde", u: "https://example.com/a" }]);
    const host = (await call("GET", "state", undefined, KEY)).json;
    assert.deepEqual([host.rolle, host.svar.vist.svar, host.svar.vist.kommentar, host.holdninger.vist.note], ["vaert", "godkendt", "Ja!", "HEMMELIG note"]);
    const page = await fetch(base);
    assert.equal(page.headers.get("referrer-policy"), "no-referrer");
    assert.match(page.headers.get("x-robots-tag"), /noindex/);
  });
});

test("only the host can change ideas and verdicts, and only the guest can answer", async () => {
  await withApp({ password: KEY }, async (call) => {
    await call("POST", "import", BOARD, KEY);
    for (const [method, path] of [["PUT", "holdninger/vist"], ["POST", "ideer"], ["PATCH", "ideer/vist"], ["DELETE", "ideer/vist"], ["POST", "import"]]) {
      assert.equal((await call(method, path, { titel: "x" })).status, 401, `${method} ${path}`);
    }
    assert.equal((await call("PUT", "svar/vist", { svar: "godkendt" }, KEY)).status, 403);
    assert.equal((await call("PUT", "svar/__proto__", { svar: "godkendt" })).status, 404);
    assert.equal((await call("GET", "state", undefined, "forkert")).status, 401);
    for (let i = 0; i < 9; i++) await call("GET", "state", undefined, "forkert");
    assert.equal((await call("GET", "state", undefined, KEY)).status, 429, "guessing is stopped");
    assert.equal((await call("GET", "state")).status, 200, "the guest is not affected");
  });
  await withApp({ password: "" }, async (call) => assert.equal((await call("GET", "state", undefined, "x")).status, 503));
});

test("both can make a plan, order its segments, put it on a day and undo", async () => {
  await withApp({ password: KEY }, async (call) => {
    const id = (await call("POST", "planer", { titel: "Lørdag" })).json.resultat.id;
    let state;
    for (const titel of ["A", "B", "C"]) state = (await call("POST", `planer/${id}/segmenter`, { titel, minutter: 30 }, titel === "B" ? KEY : undefined)).json;
    const ids = state.planer[id].segmenter.map((segment) => segment.id);
    const titles = (answer) => answer.json.planer[id].segmenter.map((segment) => segment.titel).join("");
    assert.equal(titles(await call("PUT", `planer/${id}/orden`, { ids: [ids[2], ids[0], ids[1]] })), "CAB");
    const edited = await call("PATCH", `planer/${id}/segmenter/${ids[0]}`, { titel: "D", minutter: 5000, under: true });
    assert.equal(titles(edited), "CDB");
    assert.deepEqual([edited.json.planer[id].segmenter[1].minutter, edited.json.planer[id].segmenter[1].under], [1440, true]);
    assert.equal(titles(await call("DELETE", `planer/${id}/segmenter/${ids[0]}`)), "CB");
    assert.equal(titles(await call("POST", `planer/${id}/segmenter`, { titel: "D", plads: 1 })), "CDB");
    assert.equal((await call("PATCH", `planer/${id}/segmenter/${ids[0]}`, { titel: "x" })).status, 404);
    const date = async (dato, key) => (await call("PATCH", `planer/${id}`, { dato }, key)).json.planer[id].dato;
    assert.deepEqual([await date("2027-01-09"), await date("2027-02-31"), await date("i morgen"), await date("", KEY)], ["2027-01-09", "2027-01-09", "2027-01-09", ""]);
    assert.equal((await call("PATCH", `planer/${id}`, { start: "25:00", vis: false })).json.planer[id].start, "14:30", "the guest cannot hide it either");
    assert.deepEqual((await call("DELETE", `planer/${id}`)).json.planer, {});
  });
});

test("a plan the host has not shown does not exist for the guest", async () => {
  await withApp({ password: KEY }, async (call) => {
    await call("POST", "import", BOARD, KEY);
    for (const [method, path] of [["PATCH", ""], ["DELETE", ""], ["PUT", "/orden"], ["POST", "/segmenter"]]) assert.equal((await call(method, `planer/kladde${path}`, { titel: "x" })).status, 404);
    assert.equal((await call("POST", "planer-vis")).status, 401);
    assert.equal((await call("POST", "planer-vis", {}, KEY)).status, 200);
    assert.deepEqual(Object.keys((await call("GET", "state")).json.planer), ["kladde"]);
  });
});

test("the single plan of the first version becomes the first plan", () => {
  const old = { ideer: {}, holdninger: {}, svar: {}, regler: "", plan: { titel: "Gammel", start: "18:00", segmenter: [{ id: "a", titel: "A", minutter: 5, note: "", ide: "" }] } };
  const state = upgrade(old);
  assert.deepEqual([state.plan, state.planer.foerste.titel, state.planer.foerste.vis, state.planer.foerste.segmenter.length], [undefined, "Gammel", true, 1]);
  assert.deepEqual(upgrade({ ...old, plan: { titel: "", start: "", segmenter: [] } }).planer, {});
  assert.deepEqual(upgrade(state), state);
});

test("importing twice changes nothing that is already there, and new ideas start hidden", () => {
  const state = emptyState();
  assert.deepEqual(importInto(state, BOARD), { ideer: 2, holdninger: 2, svar: 0, planer: 1, niveauer: 0 });
  state.holdninger.vist.note = "rettet";
  assert.deepEqual(importInto(state, BOARD), { ideer: 0, holdninger: 0, svar: 0, planer: 0, niveauer: 0 });
  assert.equal(state.holdninger.vist.note, "rettet");
  assert.equal(importInto(state, { ideer: [{ titel: "Ny" }, { hvad: "uden titel" }, null] }).ideer, 1);
  assert.equal(Object.keys(viewFor(state, false).ideer).join(), "vist");
  const copy = emptyState();
  importInto(copy, JSON.parse(JSON.stringify(state)));
  assert.deepEqual(copy, state, "an export can be read back in");
});

test("reorder keeps segments the caller did not know about", () => {
  assert.deepEqual(reorder([{ id: "a" }, { id: "b" }, { id: "c" }], ["c", "a", "zz", "c"]).map((s) => s.id), ["c", "a", "b"]);
});

test("the inbox takes ideas without a password, but only the host sees them", async () => {
  await withApp({ password: KEY }, async (call) => {
    await call("POST", "import", BOARD, KEY);
    const idea = { titel: "Fra indbakken", hvad: "HEMMELIG ny", hvorfor: "y", vis: true, kilde: "dig", gaest: { titel: "z" }, id: "vist", nr: 1 };
    const answer = await call("POST", "indbakke", { ideer: [idea, idea, { titel: "Vist idé", hvad: "x" }, { titel: "Uden hvad" }, null] });
    assert.deepEqual([answer.status, answer.json.resultat], [200, { modtaget: 3 }]);
    assert.doesNotMatch(answer.text, /HEMMELIG|indbakken/);
    assert.equal((await call("POST", "indbakke", { ideer: [{ titel: "Uden hvad" }] })).status, 400);
    const { ideer } = (await call("GET", "state", undefined, KEY)).json;
    const added = Object.entries(ideer).filter(([, value]) => value.indbakke);
    assert.equal(added.length, 1, "titles already on the board are skipped");
    assert.deepEqual([added[0][1].vis, added[0][1].kilde, added[0][1].gaest, ideer.vist.titel], [false, "claude", null, "Vist idé"]);
    const shown = (await call("PATCH", `ideer/${added[0][0]}`, { vis: true }, KEY)).json.ideer[added[0][0]];
    assert.deepEqual([shown.vis, shown.indbakke], [true, true]);
    const many = (from) => Array.from({ length: 25 }, (_, i) => ({ titel: `Nr ${from + i}`, hvad: "x" }));
    for (let i = 0; i < 4; i++) assert.equal((await call("POST", "indbakke", { ideer: many(i * 25) })).status, 200);
    assert.equal((await call("POST", "indbakke", { ideer: many(100) })).status, 429, "a full inbox takes no more");
  });
});

test("the inbox takes plans, links segments to ideas by title, and a repeated call adds nothing", async () => {
  await withApp({ password: KEY }, async (call) => {
    await call("POST", "import", { ideer: BOARD.ideer }, KEY);
    const body = { ideer: [{ titel: "Ny idé", hvad: "x" }], planer: [{ titel: "Januar", note: "HEMMELIG kladde", dato: "2027-01-09", start: "18:00", niveau: "easy", vis: true, segmenter: [{ titel: "A", ide: "vist idé" }, { titel: "B", ide: "Ny idé", under: true }, { titel: "C", ide: "findes ikke" }, { note: "uden titel" }] }, { titel: "Uden segmenter" }] };
    const first = await call("POST", "indbakke", body);
    assert.deepEqual([first.json.resultat, first.json.planer], [{ modtaget: 2 }, {}]);
    const plans = async () => Object.entries((await call("GET", "state", undefined, KEY)).json.planer);
    const [[id, plan]] = await plans();
    assert.deepEqual([plan.vis, plan.niveau, plan.segmenter.length, plan.segmenter[0].ide, plan.segmenter[1].under, plan.segmenter[2].ide], [false, "easy", 3, "vist", true, ""]);
    assert.equal(plan.segmenter[1].ide.length, 36);
    await call("PATCH", `planer/${id}`, { dato: "2027-01-12", vis: true }, KEY);
    await call("POST", "indbakke", body);
    assert.equal((await plans()).length, 1, "also after it was moved to another day");
  });
});

test("levels: filled in where missing, changed by the host, seen by both", async () => {
  await withApp({ password: KEY }, async (call) => {
    await call("POST", "import", BOARD, KEY);
    await call("PATCH", "ideer/skjult", { niveau: "hard" }, KEY);
    const filled = await call("POST", "import", { niveauer: { vist: "easy", skjult: "easy", findes_ikke: "easy", __proto__: "easy" } }, KEY);
    assert.deepEqual([filled.json.resultat.niveauer, filled.json.ideer.vist.niveau, filled.json.ideer.skjult.niveau], [1, "easy", "hard"]);
    assert.equal((await call("PATCH", "ideer/vist", { niveau: "medium" })).status, 401);
    const change = async (niveau) => (await call("PATCH", "ideer/vist", { niveau }, KEY)).json.ideer.vist.niveau;
    assert.deepEqual([await change("medium"), await change("x"), await change(undefined)], ["medium", "medium", "medium"]);
    assert.equal((await call("GET", "state")).json.ideer.vist.niveau, "medium");
    assert.equal(await change(""), "");
    const id = (await call("POST", "planer", { titel: "Plan", niveau: "hard", segmenter: [{ titel: "Løs" }, { titel: "Sat", niveau: "hard" }, { titel: "Idé", ide: "vist" }] })).json.resultat.id;
    const levels = (await call("POST", "import", { segmentniveauer: { "Løs": "easy", Sat: "easy", "Idé": "easy" } }, KEY)).json.planer[id].segmenter.map((segment) => segment.niveau);
    assert.deepEqual(levels, ["easy", "hard", ""], "segments: only the ones without a level or an idea");
    assert.equal((await call("PATCH", `planer/${id}`, { niveau: "" })).json.planer[id].niveau, "");
  });
});

test("the guest likes and comments on a plan and its segments, and the answer follows the segment", async () => {
  await withApp({ password: KEY }, async (call) => {
    const made = await call("POST", "planer", { titel: "Plan", segmenter: [{ titel: "A" }, { titel: "B" }] });
    const id = made.json.resultat.id, [a, b] = made.json.planer[id].segmenter;
    assert.equal((await call("PUT", `planer/${id}/svar/_plan`, { svar: "godkendt" }, KEY)).status, 403, "the host cannot answer for the guest");
    await call("PUT", `planer/${id}/svar/_plan`, { svar: "godkendt" });
    await call("PUT", `planer/${id}/svar/_plan`, { kommentar: "Fed" });
    await call("PUT", `planer/${id}/svar/${b.id}`, { svar: "afvist", kommentar: "For lang" });
    assert.equal((await call("PUT", `planer/${id}/svar/findes-ikke`, { svar: "godkendt" })).status, 404);
    const expected = { _plan: { svar: "godkendt", kommentar: "Fed" }, [b.id]: { svar: "afvist", kommentar: "For lang" } };
    await call("PUT", `planer/${id}/orden`, { ids: [b.id, a.id] }, KEY);
    await call("PATCH", `planer/${id}/segmenter/${b.id}`, { titel: "B2" }, KEY);
    await call("PATCH", `planer/${id}`, { titel: "Ny titel", reaktioner: {} }, KEY);
    await call("DELETE", `planer/${id}/segmenter/${b.id}`, undefined, KEY);
    const undone = (await call("POST", `planer/${id}/segmenter`, { ...b, plads: 0 }, KEY)).json.planer[id];
    assert.deepEqual([undone.segmenter[0].id, undone.reaktioner], [b.id, expected]);
    assert.notEqual((await call("POST", `planer/${id}/segmenter`, b)).json.planer[id].segmenter[2].id, b.id, "an id in use is not used twice");
    await call("DELETE", `planer/${id}`, undefined, KEY);
    const back = await call("POST", "planer", undone, KEY);
    assert.deepEqual(back.json.planer[back.json.resultat.id].reaktioner, expected, "undoing the removal of a plan keeps the answers");
    await call("POST", "indbakke", { planer: [{ titel: "Falsk", segmenter: [{ titel: "x" }], reaktioner: { _plan: { svar: "godkendt" } } }] });
    assert.deepEqual(Object.values((await call("GET", "state", undefined, KEY)).json.planer).find((plan) => plan.titel === "Falsk").reaktioner, {});
    await call("POST", "import", BOARD, KEY);
    assert.equal((await call("PUT", "planer/kladde/svar/_plan", { svar: "godkendt" })).status, 404, "a hidden plan cannot be answered");
  });
});

test("a segment can be taken out and put into another plan, with its answer, and hidden ones stay hidden", async () => {
  await withApp({ password: KEY }, async (call) => {
    const make = async (titel, vis) => { const r = (await call("POST", "planer", { titel, vis, segmenter: [{ titel: `${titel} 1`, minutter: 20, note: "Tekst" }, { titel: `${titel} 2` }] }, KEY)).json; return [r.resultat.id, r.planer[r.resultat.id].segmenter]; };
    const [open, [a]] = await make("Åben", true), [secret, [h]] = await make("HEMMELIG", false);
    await call("PUT", `planer/${open}/svar/${a.id}`, { svar: "godkendt" });
    let state = (await call("POST", `planer/${open}/segmenter/${a.id}/ud`, { gem: true })).json;
    assert.deepEqual([state.planer[open].segmenter.length, state.hylde], [1, [{ ...a, fra: "Åben" }]]);
    await call("POST", `planer/${secret}/segmenter/${h.id}/ud`, { gem: true }, KEY);
    const guest = await call("GET", "state");
    assert.doesNotMatch(guest.text, /HEMMELIG/);
    assert.equal(guest.json.hylde.length, 1);
    assert.equal((await call("POST", `planer/${open}/segmenter`, { hylde: h.id })).status, 404);
    assert.equal((await call("DELETE", `hylde/${h.id}`)).status, 404);
    const copy = emptyState();
    importInto(copy, (await call("GET", "state", undefined, KEY)).json);
    assert.equal(copy.hylde.length, 2, "a copy of the board has the shelf too");
    state = (await call("POST", `planer/${secret}/segmenter`, { hylde: a.id, plads: 0 }, KEY)).json;
    assert.deepEqual([state.planer[secret].segmenter[0], state.planer[secret].reaktioner[a.id].svar, state.hylde.length], [a, "godkendt", 1]);
    state = (await call("POST", `planer/${secret}/segmenter/${a.id}/ud`, {}, KEY)).json;
    assert.equal(state.hylde.length, 1, "without gem it is just removed");
    assert.deepEqual((await call("DELETE", `hylde/${h.id}`, undefined, KEY)).json.hylde, []);
  });
});

test("the pipeline: a draft is hidden, moving on shows it, and the date and the status agree", async () => {
  await withApp({ password: KEY }, async (call) => {
    const id = (await call("POST", "planer", { titel: "Ny", segmenter: [{ titel: "A" }] }, KEY)).json.resultat.id;
    const patch = async (body, key = KEY) => { const r = await call("PATCH", `planer/${id}`, body, key); const p = r.json.planer?.[id]; return r.status === 200 ? [p.status, p.vis, p.dato] : r.status; };
    assert.deepEqual((await call("GET", "state")).json.planer, {}, "a new plan of the host starts hidden");
    assert.deepEqual(await patch({ dato: "2027-01-05" }), ["ide", false, "2027-01-05"], "a day alone does not show it");
    assert.deepEqual(await patch({ status: "vurdering" }), ["vurdering", true, "2027-01-05"], "a suggested day is kept");
    assert.deepEqual(await patch({ dato: "2027-01-06" }, null), ["vurdering", undefined, "2027-01-06"]);
    assert.deepEqual(await patch({ dato: "" }), ["vurdering", true, ""]);
    assert.equal(await patch({ status: "planlagt" }), 400);
    assert.deepEqual(await patch({ status: "klar" }, null), ["klar", undefined, ""]);
    assert.deepEqual(await patch({ dato: "2027-01-07" }, null), ["planlagt", undefined, "2027-01-07"], "getting a day plans it");
    assert.deepEqual(await patch({ dato: "" }), ["klar", true, ""], "and losing it does the opposite");
    assert.deepEqual(await patch({ status: "streamet", dato: "2027-01-07" }), ["streamet", true, "2027-01-07"]);
    assert.deepEqual(await patch({ status: "ide" }, null), ["ide", undefined, "2027-01-07"], "the guest cannot hide a plan");
    assert.deepEqual(await patch({ status: "ide" }), ["ide", false, "2027-01-07"]);
    await call("POST", "planer-vis", {}, KEY);
    assert.equal((await call("GET", "state")).json.planer[id].status, "vurdering");
    const own = (await call("POST", "planer", { titel: "Aggos egen" })).json.resultat.id;
    assert.equal((await call("PATCH", `planer/${own}`, { status: "vurdering" })).json.planer[own].status, "vurdering");
    assert.equal((await call("PATCH", `planer/${own}`, { status: "ide" }, KEY)).json.planer[own].vis, true, "the guest's own draft is not hidden from the guest");
  });
  const old = (vis, dato) => ({ titel: "x", vis, dato, segmenter: [] });
  const { planer } = upgrade({ ...emptyState(), planer: { a: old(false, "2027-01-05"), b: old(true, ""), c: old(true, "2027-01-05") } });
  assert.deepEqual(Object.values(planer).map((plan) => [plan.status, plan.vis]), [["ide", false], ["vurdering", true], ["planlagt", true]]);
});

test("the question for Claude is only for the host", async () => {
  await withApp({ password: KEY }, async (call) => {
    await call("POST", "import", BOARD, KEY);
    assert.equal((await call("GET", "raad/ide/vist/huller")).status, 401);
    assert.equal((await call("GET", "raad/ide/findes-ikke/huller", undefined, KEY)).status, 404);
    assert.equal((await call("GET", "raad/ide/vist/andet", undefined, KEY)).status, 404);
    assert.match((await call("GET", "raad/ide/vist/huller", undefined, KEY)).json.tekst, /HEMMELIG note[^]*Vist idé/);
    assert.match((await call("GET", "raad/plan/kladde/alternativer", undefined, KEY)).json.tekst, /HEMMELIG plan[^]*JSON/);
  });
});
