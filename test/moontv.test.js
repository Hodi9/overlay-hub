import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { DEFAULT_PLAN, MAX_ITEMS, SPEED_MAX, cleanItems, cleanPlan, restore } from "../apps/moontv/state.js";
import { createMoonTvApp } from "../apps/moontv/app.js";
import { createChannelRegistry, createTenantDispatcher } from "../apps/_lib/channels.js";

test("cleanPlan keeps old values for missing or invalid fields", () => {
  const plan = cleanPlan({ label: "  SIDSTE  NYT ", phone: 123, studioSize: "xl", speed: 9, show: { logo: false, ticker: "nej" } });
  assert.equal(plan.label, "SIDSTE NYT");
  assert.equal(plan.phone, "");
  assert.equal(plan.studioSize, "m");
  assert.equal(plan.speed, SPEED_MAX);
  assert.deepEqual(plan.show, { logo: false, clock: true, studio: true, ticker: true });
  assert.equal(cleanPlan({ logo: "   " }).logo, "MOON TV", "the logo never ends up empty");
  assert.equal(cleanPlan({ label: "" }).label, "", "the ticker label may be empty");
});

test("ticker lines: one per line, empty lines go, capped", () => {
  assert.deepEqual(cleanItems("A\n\n  B  \r\nC", []), ["A", "B", "C"]);
  assert.deepEqual(cleanItems(["x", "", "y"], []), ["x", "y"]);
  assert.equal(cleanItems(Array.from({ length: 40 }, (_, i) => `L${i}`), []).length, MAX_ITEMS);
  assert.deepEqual(cleanItems(undefined, ["keep"]), ["keep"]);
  assert.deepEqual(cleanPlan({ items: "" }).items, []);
});

test("the guest strip cannot be shown without a name", () => {
  let plan = cleanPlan({ lower: { name: "Oscar", title: "Gæst", visible: true } });
  assert.deepEqual(plan.lower, { name: "Oscar", title: "Gæst", visible: true });
  plan = cleanPlan({ lower: { visible: false } }, plan);
  assert.deepEqual([plan.lower.name, plan.lower.visible], ["Oscar", false]);
  assert.equal(cleanPlan({ lower: { name: "", visible: true } }, plan).lower.visible, false);
});

test("restore shrugs off garbage", () => {
  assert.deepEqual(restore(null).plan, cleanPlan({}, DEFAULT_PLAN));
  assert.deepEqual(restore({ plan: "x" }).plan, cleanPlan({}, DEFAULT_PLAN));
  assert.equal(restore({ plan: { phone: "91 00 00 00" } }).plan.phone, "91 00 00 00");
});

async function serve(mount, fn) {
  const app = express();
  mount(app);
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  try { await fn(`http://127.0.0.1:${server.address().port}/moontv`); } finally { server.close(); }
}
async function withApp(password, fn) {
  const old = process.env.MOONTV_CONTROL_PASSWORD;
  if (password) process.env.MOONTV_CONTROL_PASSWORD = password; else delete process.env.MOONTV_CONTROL_PASSWORD;
  try { await serve((app) => app.use("/moontv", createMoonTvApp()), fn); } finally {
    if (old === undefined) delete process.env.MOONTV_CONTROL_PASSWORD; else process.env.MOONTV_CONTROL_PASSWORD = old;
  }
}
const send = (url, method, body, headers = {}) => fetch(url, { method, headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
const json = async (response) => (await response).json();

test("the panel needs the password, the overlay does not", async () => {
  await withApp("hemmelig", async (base) => {
    assert.equal((await send(`${base}/api/plan`, "PATCH", { label: "X" })).status, 401);
    assert.equal((await send(`${base}/api/plan`, "PATCH", { label: "X" }, { "x-moontv-key": "forkert" })).status, 401);
    assert.equal((await send(`${base}/api/login`, "POST", {}, { "x-moontv-key": "hemmelig" })).status, 200);
    const state = await json(send(`${base}/api/plan`, "PATCH", { items: "Første\nAnden" }, { "x-moontv-key": "hemmelig" }));
    assert.deepEqual([state.plan.items, state.passwordRequired], [["Første", "Anden"], true]);
    assert.equal((await fetch(`${base}/`)).status, 200);
    assert.equal((await fetch(`${base}/control.html`)).status, 200);
  });
});

test("every open overlay hears about a change straight away", async () => {
  await withApp("", async (base) => {
    const controller = new AbortController();
    const reader = (await fetch(`${base}/api/events`, { signal: controller.signal })).body.getReader();
    const decoder = new TextDecoder();
    const next = async () => decoder.decode((await reader.read()).value);
    assert.match(await next(), /MOON TV/);
    await send(`${base}/api/plan`, "PATCH", { lower: { name: "Oscar", visible: true } });
    assert.match(await next(), /Oscar/);
    controller.abort();
  });
});

test("each channel keeps its own show and needs its own key", async () => {
  const registry = createChannelRegistry();
  const anker = await registry.create({ twitch: "ankerrrrrrrrrr" });
  const other = await registry.create();
  await serve((app) => app.use("/moontv", createTenantDispatcher({ registry, legacy: createMoonTvApp(), factory: (context) => createMoonTvApp(context) })), async (base) => {
    const key = (k) => ({ "x-channel-key": k });
    assert.equal((await send(`${base}/api/plan?profile=${anker.id}`, "PATCH", { phone: "1" }, key(other.ownerKey))).status, 401);
    assert.equal((await send(`${base}/api/plan?profile=${anker.id}`, "PATCH", { phone: "1" }, key(anker.ownerKey))).status, 200);
    const mine = await json(fetch(`${base}/api/state?profile=${anker.id}`));
    const theirs = await json(fetch(`${base}/api/state?profile=${other.id}`));
    assert.deepEqual([mine.plan.phone, theirs.plan.phone], ["1", ""]);
  });
});
