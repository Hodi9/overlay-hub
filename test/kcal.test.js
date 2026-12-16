import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { DEFAULT_PLAN, HOUR, cleanChannel, cleanEntry, cleanPlan, parseChat, parseTime, remaining, restore, timerAction, total } from "../apps/kcal/state.js";
import { createKcalApp } from "../apps/kcal/app.js";

test("cleanPlan keeps old values for missing or invalid fields", () => {
  const plan = cleanPlan({ title: "  MIN   CHALLENGE ", goal: "x", durationMs: 10, accent: "rød", scale: 9, showLast: "nej" });
  assert.equal(plan.title, "MIN CHALLENGE");
  assert.equal(plan.goal, 10000);
  assert.equal(plan.durationMs, 60000, "at least one minute");
  assert.equal(plan.accent, "lime");
  assert.equal(plan.scale, 2);
  assert.equal(plan.showLast, true);
  assert.equal(cleanPlan({ goal: 12000.4 }).goal, 12000);
});

test("entries: a number is needed, food is optional", () => {
  assert.equal(cleanEntry({ kcal: "abc" }), null);
  assert.equal(cleanEntry({ kcal: 0 }), null);
  const e = cleanEntry({ kcal: "550", food: "  Big   Mac " }, 5);
  assert.deepEqual([e.kcal, e.food, e.at], [550, "Big Mac", 5]);
  assert.equal(cleanEntry({ kcal: -200 }).kcal, -200);
  assert.equal(total([{ kcal: 500 }, { kcal: 250 }, { kcal: -50 }]), 700);
});

test("parseTime reads what is typed in the panel", () => {
  assert.equal(parseTime("13:42:08"), (13 * 3600 + 42 * 60 + 8) * 1000);
  assert.equal(parseTime("2:30"), 2.5 * HOUR);
  assert.equal(parseTime("90"), 90 * 60000);
  assert.equal(parseTime("1d 0:00:00"), 24 * HOUR);
  assert.equal(parseTime("1:75"), null);
  assert.equal(parseTime("abc"), null);
});

test("timer: start, pause, set and adjust count the time that is left", () => {
  const plan = cleanPlan({});
  let timer = { startedAt: null, elapsedMs: 0 };
  assert.equal(remaining(plan, timer, 0), 24 * HOUR);
  timer = timerAction(timer, plan, { action: "start" }, 1000);
  assert.equal(remaining(plan, timer, 1000 + HOUR), 23 * HOUR);
  timer = timerAction(timer, plan, { action: "pause" }, 1000 + HOUR);
  assert.deepEqual(timer, { startedAt: null, elapsedMs: HOUR });
  assert.equal(remaining(plan, timer, 99 * HOUR), 23 * HOUR, "paused time does not run");
  timer = timerAction(timer, plan, { action: "set", time: "10:00:00" }, 0);
  assert.equal(remaining(plan, timer, 0), 10 * HOUR);
  timer = timerAction(timer, plan, { action: "adjust", deltaMs: 600000 }, 0);
  assert.equal(remaining(plan, timer, 0), 10 * HOUR + 600000);
  timer = timerAction(timer, plan, { action: "adjust", deltaMs: 99 * HOUR }, 0);
  assert.equal(remaining(plan, timer, 0), 24 * HOUR, "never more than the full length");
  assert.equal(timerAction(timer, plan, { action: "set", time: "x" }), null);
  assert.equal(remaining(plan, { startedAt: 1, elapsedMs: 0 }, 30 * HOUR), 0, "never below zero");
});

test("restore shrugs off garbage", () => {
  const s = restore({ plan: "x", timer: { startedAt: "y", elapsedMs: -5 }, entries: [{ kcal: 100 }, { kcal: "z" }, null] });
  assert.deepEqual(s.plan, cleanPlan({}, DEFAULT_PLAN));
  assert.deepEqual(s.timer, { startedAt: null, elapsedMs: 0 });
  assert.equal(s.entries.length, 1);
});

async function withApp(password, fn) {
  const old = process.env.KCAL_CONTROL_PASSWORD;
  if (password) process.env.KCAL_CONTROL_PASSWORD = password; else delete process.env.KCAL_CONTROL_PASSWORD;
  const app = express();
  app.use("/kcal", createKcalApp({ chat: null }));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  try { await fn(`http://127.0.0.1:${server.address().port}/kcal`); } finally {
    server.closeAllConnections?.();
    server.close();
    if (old === undefined) delete process.env.KCAL_CONTROL_PASSWORD; else process.env.KCAL_CONTROL_PASSWORD = old;
  }
}
const send = (url, method, body, headers = {}) => fetch(url, { method, headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
const json = async (response) => (await response).json();

test("the panel needs the password, the overlay does not", async () => {
  await withApp("hemmelig", async (base) => {
    assert.equal((await send(`${base}/api/add`, "POST", { kcal: 500 })).status, 401);
    assert.equal((await send(`${base}/api/add`, "POST", { kcal: 500 }, { "x-kcal-key": "forkert" })).status, 401);
    const state = await json(send(`${base}/api/add`, "POST", { kcal: 500, food: "Pizza" }, { "x-kcal-key": "hemmelig" }));
    assert.deepEqual([state.total, state.entries[0].food, state.passwordRequired], [500, "Pizza", true]);
    assert.equal((await fetch(`${base}/`)).status, 200);
    assert.equal((await fetch(`${base}/control.html`)).status, 200);
  });
});

test("add, undo, delete, set total and reset all", async () => {
  await withApp("", async (base) => {
    await send(`${base}/api/add`, "POST", { kcal: 550, food: "Big Mac" });
    let state = await json(send(`${base}/api/add`, "POST", { kcal: 250 }));
    assert.equal(state.total, 800);
    assert.equal((await send(`${base}/api/add`, "POST", { kcal: "" })).status, 400);
    state = await json(send(`${base}/api/undo`, "POST", {}));
    assert.equal(state.total, 550);
    state = await json(send(`${base}/api/set-total`, "POST", { total: 1000 }));
    assert.deepEqual([state.total, state.entries.at(-1).food, state.entries.at(-1).kcal], [1000, "Rettet", 450]);
    state = await json(send(`${base}/api/entries/${state.entries[0].id}`, "DELETE"));
    assert.equal(state.total, 450);
    state = await json(send(`${base}/api/timer`, "POST", { action: "start" }));
    assert.ok(state.timer.startedAt);
    assert.equal((await send(`${base}/api/timer`, "POST", { action: "set", time: "nope" })).status, 400);
    state = await json(send(`${base}/api/reset-all`, "POST", {}));
    assert.deepEqual([state.total, state.entries.length, state.timer.startedAt, state.timer.elapsedMs], [0, 0, null, 0]);
  });
});

test("every open overlay hears about a change straight away", async () => {
  await withApp("", async (base) => {
    const controller = new AbortController();
    const reader = (await fetch(`${base}/api/events`, { signal: controller.signal })).body.getReader();
    const decoder = new TextDecoder();
    const next = async () => decoder.decode((await reader.read()).value);
    assert.match(await next(), /KCAL CHALLENGE/);
    await send(`${base}/api/add`, "POST", { kcal: 300, food: "Shawarma" });
    assert.match(await next(), /Shawarma/);
    controller.abort();
  });
});

test("chat commands are read from the message", () => {
  const plan = cleanPlan({});
  assert.deepEqual(parseChat("!kcal 550 Big Mac", plan), { type: "add", kcal: 550, food: "Big Mac" });
  assert.deepEqual(parseChat("!KCAL +1.000", plan), { type: "add", kcal: 1000, food: "" });
  assert.deepEqual(parseChat("!kcal -200", plan), { type: "add", kcal: -200, food: "" });
  assert.deepEqual(parseChat("!kcal set 4.250", plan), { type: "set", total: 4250 });
  assert.deepEqual(parseChat("!kcal undo", plan), { type: "undo" });
  assert.deepEqual(parseChat("!timer start", plan), { type: "timer", body: { action: "start" } });
  assert.deepEqual(parseChat("!timer -5", plan), { type: "timer", body: { action: "adjust", deltaMs: -300000 } });
  assert.deepEqual(parseChat("!timer 13:42:08", plan), { type: "timer", body: { action: "set", time: "13:42:08" } });
  for (const m of ["!kcal", "!kcal lots", "!kcal 0", "!kcal set", "kcal 500", "!kcalx 500", "!timer 90", "!timer"]) assert.equal(parseChat(m, plan), null, m);
  const custom = cleanPlan({ kcalCommand: "!Mad", timerCommand: "" });
  assert.equal(parseChat("!kcal 500", custom), null);
  assert.equal(parseChat("!mad 500", custom).kcal, 500);
  assert.equal(parseChat("!timer start", custom), null, "timer commands can be turned off");
});

test("chat settings: names are cleaned, a missing field keeps its value", () => {
  assert.equal(cleanChannel("https://www.twitch.tv/Anker_rrr?x=1"), "anker_rrr");
  assert.equal(cleanChannel("@Hej"), "hej");
  assert.equal(cleanChannel("not a name!"), null);
  const plan = cleanPlan({ chatChannel: "streamer", kcalCommand: "mad" });
  const after = cleanPlan({ title: "X" }, plan);
  assert.deepEqual([after.chatChannel, after.kcalCommand, after.timerCommand], ["streamer", "mad", "timer"]);
  assert.equal(cleanPlan({ kcalCommand: "" }, plan).kcalCommand, "mad", "the kcal command never ends up empty");
});

test("mods' chat commands change the counter and the timer", async () => {
  const app = createKcalApp({ chat: null });
  await app.ready;
  const express_ = express();
  express_.use("/kcal", app);
  const server = await new Promise((resolve) => { const s = express_.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/kcal`;
  const state = async () => (await fetch(`${base}/api/state`)).json();
  try {
    app.onChat("!kcal 550 Big Mac", "ModA");
    app.onChat("!kcal 550 Big Mac", "ModB"); // same thing within 5 s: counts once
    let s = await state();
    assert.deepEqual([s.total, s.entries.length, s.entries[0].by], [550, 1, "ModA"]);
    app.onChat("!kcal 300", "ModB");
    app.onChat("!kcal undo", "ModB");
    app.onChat("!kcal set 2000", "ModA");
    s = await state();
    assert.deepEqual([s.total, s.entries.at(-1).food], [2000, "Rettet"]);
    app.onChat("!timer start", "ModA");
    assert.ok((await state()).timer.startedAt);
    app.onChat("hello !kcal 500", "ModA");
    assert.equal((await state()).total, 2000, "a command has to start the message");
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});
