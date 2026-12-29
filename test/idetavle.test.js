import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createIdeaBoardApp } from "../apps/idetavle/app.js";
import { emptyState, importInto, reorder, viewFor } from "../apps/idetavle/state.js";

const BOARD = {
  ideer: {
    vist: { titel: "Vist idé", hvad: "Hvad", hvorfor: "HEMMELIG begrundelse", moenster: "HEMMELIG tal", kilde: "claude", vis: true, links: [{ t: "Kilde", u: "https://example.com/a" }, { t: "HEMMELIG side", u: "https://app.notion.com/p/1" }], gaest: { titel: "Titel til gæsten", hvad: "Hvad", hilsen: "Hej" } },
    skjult: { titel: "HEMMELIG idé", hvad: "x" }
  },
  holdninger: { vist: { dom: "drop", note: "HEMMELIG note" }, skjult: { dom: "koer", note: "" } },
  regler: "HEMMELIG regel"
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
      await call("POST", "plan/segmenter", { titel: "Intro", minutter: 15, ide: "skjult" }),
      await call("PATCH", "plan", { titel: "Lørdag", start: "12:00" }),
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

test("the run of show can be built, reordered and undone by both", async () => {
  await withApp({ password: KEY }, async (call) => {
    const ids = [];
    for (const titel of ["A", "B", "C"]) ids.push((await call("POST", "plan/segmenter", { titel, minutter: 30 }, titel === "B" ? KEY : undefined)).json.resultat.id);
    const titles = (answer) => answer.json.plan.segmenter.map((segment) => segment.titel).join("");
    assert.equal(titles(await call("PUT", "plan/orden", { ids: [ids[2], ids[0], ids[1]] })), "CAB");
    const edited = await call("PATCH", `plan/segmenter/${ids[0]}`, { titel: "D", minutter: 5000 });
    assert.equal(titles(edited), "CDB");
    assert.equal(edited.json.plan.segmenter[1].minutter, 1440);
    assert.equal(titles(await call("DELETE", `plan/segmenter/${ids[0]}`)), "CB");
    assert.equal(titles(await call("POST", "plan/segmenter", { titel: "D", plads: 1 })), "CDB");
    assert.equal((await call("PATCH", `plan/segmenter/${ids[0]}`, { titel: "x" })).status, 404);
    assert.equal((await call("PATCH", "plan", { start: "25:00" })).json.plan.start, "");
  });
});

test("importing twice changes nothing that is already there, and new ideas start hidden", () => {
  const state = emptyState();
  assert.deepEqual(importInto(state, BOARD), { ideer: 2, holdninger: 2, svar: 0 });
  state.holdninger.vist.note = "rettet";
  assert.deepEqual(importInto(state, BOARD), { ideer: 0, holdninger: 0, svar: 0 });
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
