import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { SCALE_MAX, changeLives, cleanPlan, rename, resetLives, restore, undo } from "../apps/liv/state.js";
import { createLivApp } from "../apps/liv/app.js";

const lives = (state) => state.players.map((p) => p.lives);

test("a player loses hearts down to zero, and undo and reset bring them back", () => {
  let state = restore(null);
  assert.deepEqual([state.players.map((p) => p.name), lives(state)], [["Loke", "Simon", "Asger"], [3, 3, 3]]);
  for (let i = 0; i < 5; i++) state = changeLives(state, "2", -1);
  assert.deepEqual([lives(state), state.history.length], [[3, 0, 3], 3]); // presses past zero are not remembered
  state = undo(state);
  assert.deepEqual(lives(state), [3, 1, 3]);
  state = resetLives(state);
  assert.deepEqual(lives(state), [3, 3, 3]);
  assert.deepEqual(lives(undo(state)), [3, 1, 3]); // a reset by mistake can be undone
  assert.equal(changeLives(state, "1", 1), state);
  assert.equal(changeLives(state, "9", -1), null);
  assert.equal(undo(restore(null)).history.length, 0);
});

test("names, size and saved state tolerate garbage", () => {
  const state = restore({ plan: { scale: 99 }, players: [null, { id: "1", name: "", lives: 7 }, { id: "3", name: "Asger N", lives: 1 }], history: ["x", { 3: 2 }] });
  assert.deepEqual([state.plan.scale, lives(state), state.players[2].name], [SCALE_MAX, [3, 3, 1], "Asger N"]);
  assert.equal(undo(undo(state)).players[2].lives, 2);
  assert.equal(rename(state, "1", "  ").players[0].name, "Loke");
  assert.equal(cleanPlan({ scale: "stor" }).scale, 1);
});

async function withLiv(password, fn) {
  const old = process.env.LIV_CONTROL_PASSWORD;
  if (password) process.env.LIV_CONTROL_PASSWORD = password; else delete process.env.LIV_CONTROL_PASSWORD;
  const app = express();
  app.use("/liv", createLivApp());
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  try { await fn(`http://127.0.0.1:${server.address().port}/liv`); } finally {
    server.close();
    server.closeAllConnections();
    if (old === undefined) delete process.env.LIV_CONTROL_PASSWORD; else process.env.LIV_CONTROL_PASSWORD = old;
  }
}
const send = (url, method, body, key) => fetch(url, { method, headers: { "Content-Type": "application/json", ...(key ? { "x-liv-key": key } : {}) }, body: body && JSON.stringify(body) });

test("only the panel needs the password", async () => {
  await withLiv("hemmelig", async (base) => {
    assert.equal((await send(`${base}/api/players/1/lose`, "POST")).status, 401);
    assert.equal((await send(`${base}/api/players/1/lose`, "POST", undefined, "hemmelig")).status, 200);
    assert.deepEqual(lives(await (await fetch(`${base}/api/state`)).json()), [2, 3, 3]);
    assert.equal((await fetch(`${base}/`)).status, 200);
    assert.equal((await fetch(`${base}/control.html`)).status, 200);
  });
});

test("the overlay hears about a lost heart straight away, and pictures can be changed", async () => {
  await withLiv("", async (base) => {
    const reader = (await fetch(`${base}/api/events`)).body.getReader();
    const next = async () => JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(6));
    assert.deepEqual(lives(await next()), [3, 3, 3]);
    await send(`${base}/api/players/3/lose`, "POST");
    assert.deepEqual(lives(await next()), [3, 3, 2]);
    await reader.cancel();
    assert.equal((await send(`${base}/api/players/9/lose`, "POST")).status, 404);

    const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
    const state = await (await send(`${base}/api/players/1/avatar`, "PUT", { dataUrl })).json();
    assert.ok(state.players[0].avatar);
    assert.equal((await fetch(`${base}/api/avatar/1`)).headers.get("content-type"), "image/png");
    assert.equal((await send(`${base}/api/players/1/avatar`, "PUT", { dataUrl: "data:text/html;base64,AAAA" })).status, 400);
    assert.equal((await send(`${base}/api/players/1/avatar`, "PUT", {})).status, 200);
    assert.equal((await fetch(`${base}/api/avatar/1`)).status, 404);
  });
});
