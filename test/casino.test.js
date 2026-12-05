import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { change, cleanPlan, cleanPlayer, parseAmount, restore, updatePlayer } from "../apps/casino/state.js";
import { createCasinoApp } from "../apps/casino/app.js";

test("parseAmount reads what is typed in the panel", () => {
  assert.equal(parseAmount("330000"), 330000);
  assert.equal(parseAmount("330.000"), 330000);
  assert.equal(parseAmount("$330,000"), 330000);
  assert.equal(parseAmount("330k"), 330000);
  assert.equal(parseAmount("1,5k"), 1500);
  assert.equal(parseAmount("1.5m"), 1500000);
  assert.equal(parseAmount("-1000"), -1000);
  assert.equal(parseAmount("+500 kr"), 500);
  assert.equal(parseAmount(250), 250);
  assert.equal(parseAmount("abc"), null);
  assert.equal(parseAmount(""), null);
});

test("players: a name is needed, a new player starts even", () => {
  assert.equal(cleanPlayer({ name: "  " }), null);
  const p = cleanPlayer({ name: " Los ", start: "250k" });
  assert.deepEqual([p.name, p.start, p.balance, change(p)], ["Los", 250000, 250000, 0]);
  assert.equal(change(updatePlayer(p, { balance: "330000" })), 80000);
  assert.equal(change(updatePlayer(p, { delta: "-1000" })), -1000);
  assert.equal(updatePlayer(p, { balance: "x" }), null);
  assert.equal(updatePlayer(p, { name: "" }), null);
});

test("cleanPlan and restore keep sane values", () => {
  const plan = cleanPlan({ title: "  HIGH  ROLLERS ", currency: "kr", sort: "no", scale: 9 });
  assert.deepEqual([plan.title, plan.currency, plan.sort, plan.scale], ["HIGH ROLLERS", "kr", true, 2]);
  const r = restore({ players: [{ name: "A", start: 10, balance: 5 }, { name: "" }], history: [{ id: "nope", balance: 1, start: 1 }] });
  assert.equal(r.players.length, 1);
  assert.equal(r.history.length, 0, "history of unknown players is dropped");
});

async function withApp(password, fn) {
  const old = process.env.CASINO_CONTROL_PASSWORD;
  if (password) process.env.CASINO_CONTROL_PASSWORD = password; else delete process.env.CASINO_CONTROL_PASSWORD;
  const app = express();
  app.use("/casino", createCasinoApp({}));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  try { await fn(`http://127.0.0.1:${server.address().port}/casino`); } finally {
    server.closeAllConnections?.();
    server.close();
    if (old === undefined) delete process.env.CASINO_CONTROL_PASSWORD; else process.env.CASINO_CONTROL_PASSWORD = old;
  }
}

const send = (url, method, body, headers = {}) => fetch(url, { method, headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });

test("http: add, change, undo, reset and delete players", async () => {
  await withApp("", async (base) => {
    assert.equal((await fetch(`${base}/`)).status, 200);
    assert.equal((await fetch(`${base}/control.html`)).status, 200);
    let s = await (await send(`${base}/api/players`, "POST", { name: "Los", start: "250000" })).json();
    const id = s.players[0].id;
    await send(`${base}/api/players`, "POST", { name: "Joe", start: "100k" });
    assert.equal((await send(`${base}/api/players`, "POST", { name: "Bad", start: "100kTest" })).status, 400);
    s = await (await send(`${base}/api/players/${id}`, "PATCH", { balance: "330.000" })).json();
    assert.equal(s.players[0].balance, 330000);
    assert.equal(s.canUndo, true);
    s = await (await send(`${base}/api/players/${id}`, "PATCH", { delta: "-30000" })).json();
    assert.equal(s.players[0].balance, 300000);
    s = await (await send(`${base}/api/undo`, "POST", {})).json();
    assert.equal(s.players[0].balance, 330000);
    assert.equal((await send(`${base}/api/players/${id}`, "PATCH", { balance: "lots" })).status, 400);
    s = await (await send(`${base}/api/reset-all`, "POST", {})).json();
    assert.equal(s.players[0].balance, 250000);
    assert.equal(s.canUndo, false);
    s = await (await send(`${base}/api/order`, "PUT", { ids: [s.players[1].id, id] })).json();
    assert.equal(s.players[0].name, "Joe");
    s = await (await send(`${base}/api/players/${id}`, "DELETE")).json();
    assert.deepEqual(s.players.map((p) => p.name), ["Joe"]);
  });
});

test("http: avatars are stored and served apart from the state", async () => {
  await withApp("", async (base) => {
    const s = await (await send(`${base}/api/players`, "POST", { name: "Ron", start: 75000 })).json();
    const id = s.players[0].id;
    const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const after = await (await send(`${base}/api/players/${id}/avatar`, "PUT", { dataUrl: png })).json();
    assert.match(after.players[0].avatar, /^[a-f0-9]{10}$/);
    const img = await fetch(`${base}/api/avatar/${id}`);
    assert.equal(img.headers.get("content-type"), "image/png");
    assert.equal((await send(`${base}/api/players/${id}/avatar`, "PUT", { dataUrl: "data:text/html;base64,PGI+" })).status, 400);
  });
});

test("http: the password protects every change", async () => {
  await withApp("hemmelig", async (base) => {
    assert.equal((await send(`${base}/api/players`, "POST", { name: "X" })).status, 401);
    assert.equal((await send(`${base}/api/players`, "POST", { name: "X" }, { "x-casino-key": "hemmelig" })).status, 200);
    const state = await (await fetch(`${base}/api/state`)).json();
    assert.equal(state.passwordRequired, true);
  });
});
