import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { EventEmitter } from "node:events";
import express from "express";
import { createChannelRegistry, createChannelsRouter, createTenantDispatcher } from "../apps/_lib/channels.js";
import { createChatAdminRouter, createChatHub, isFromThisRoom, isModOrBroadcaster, parseCommand } from "../apps/_lib/chatCommands.js";
import { createGauntletApp, registerGauntletChat } from "../apps/gauntlet/app.js";

const quiet = { error() {}, log() {}, warn() {} };
const tick = () => new Promise((resolve) => setImmediate(resolve));

function fakeClient() {
  const client = new EventEmitter();
  client.joined = [];
  client.connects = 0;
  client.disconnects = 0;
  client.open = false;
  client.connect = async () => { client.connects += 1; client.open = true; };
  client.disconnect = async () => { client.disconnects += 1; client.open = false; };
  client.join = async (name) => { client.joined.push(name); };
  client.part = async (name) => { client.joined = client.joined.filter((n) => n !== name); };
  client.readyState = () => (client.open ? "OPEN" : "CLOSED");
  // What tmi.js hands over for a chat message.
  client.say = (channel, message, tags = {}) => client.emit("message", `#${channel}`, { "display-name": "Mod", mod: true, "room-id": "100", ...tags }, message, false);
  return client;
}

async function hubWith(setup) {
  const registry = createChannelRegistry();
  const channels = await setup(registry);
  const client = fakeClient();
  const calls = [];
  const saved = [];
  const hub = createChatHub({ registry, createClient: () => client, log: quiet, healMs: 0, store: { load: async () => false, save: async (value) => { saved.push(value); } } });
  hub.register("deaths", async (call) => { calls.push(call); });
  await hub.start();
  return { registry, channels, client, calls, saved, hub };
}

test("parseCommand only accepts !dg followed by a space or nothing", () => {
  assert.deepEqual(parseCommand("!dg deaths Fortnite 12"), { verb: "deaths", args: ["Fortnite", "12"] });
  assert.deepEqual(parseCommand("  !DG   Done   apex "), { verb: "done", args: ["apex"] });
  assert.deepEqual(parseCommand("!dg"), { verb: "", args: [] });
  assert.equal(parseCommand("!dgfoo deaths"), null);
  assert.equal(parseCommand("hello !dg deaths"), null);
  assert.equal(parseCommand("!game fortnite"), null);
  assert.equal(parseCommand(undefined), null);
});

test("only the streamer and mods count, and only a message typed in this very chat (shared chat)", () => {
  assert.equal(isModOrBroadcaster({ badges: { broadcaster: "1" } }), true);
  assert.equal(isModOrBroadcaster({ mod: true }), true);
  assert.equal(isModOrBroadcaster({ mod: false, badges: null }), false);
  assert.equal(isFromThisRoom({ "room-id": "100" }), true);
  assert.equal(isFromThisRoom({ "room-id": "100", "source-room-id": "100" }), true);
  assert.equal(isFromThisRoom({ "room-id": "100", "source-room-id": "200" }), false);
});

test("the hub follows verified channels only, runs commands for the right channel, and ignores viewers", async () => {
  const { client, calls, channels } = await hubWith(async (registry) => ({
    verified: await registry.create({ twitch: "streamera", twitchId: "1" }),
    other: await registry.create({ twitch: "streamerb", twitchId: "2" }),
    typed: await registry.create({ twitch: "someonelse" }) // a name typed in by hand proves nothing
  }));
  assert.deepEqual(client.joined.sort(), ["streamera", "streamerb"]);

  client.say("streamera", "!dg deaths fortnite 12");
  client.say("streamerb", "!dg deaths apex 6");
  await tick();
  assert.deepEqual(calls.map((c) => [c.channelId, c.channel, c.args]), [
    [channels.verified.id, "streamera", ["fortnite", "12"]],
    [channels.other.id, "streamerb", ["apex", "6"]]
  ]);

  client.say("streamera", "!dg deaths fortnite 99", { mod: false });          // a viewer
  client.say("someonelse", "!dg deaths fortnite 99");                           // unverified channel
  client.say("streamera", "!dg nonsense fortnite 1");                           // no such command
  client.say("streamera", "just chatting");
  await tick();
  assert.equal(calls.length, 2);
});

test("in shared chat a command only acts in the channel it was typed in", async () => {
  const { client, calls, channels } = await hubWith(async (registry) => ({
    a: await registry.create({ twitch: "streamera", twitchId: "1" }),
    b: await registry.create({ twitch: "streamerb", twitchId: "2" })
  }));
  // A's mod types in the shared chat. Twitch delivers it to A's chat (room 100, source 100) and to B's chat (room 200, source 100).
  client.say("streamera", "!dg deaths fortnite 5", { "room-id": "100", "source-room-id": "100" });
  client.say("streamerb", "!dg deaths fortnite 5", { "room-id": "200", "source-room-id": "100" });
  await tick();
  assert.deepEqual(calls.map((c) => c.channelId), [channels.a.id]);
});

test("the on/off switch leaves every chat, ignores commands, is remembered, and can be turned back on", async () => {
  const { hub, client, calls, saved } = await hubWith(async (registry) => ({ a: await registry.create({ twitch: "streamera", twitchId: "1" }) }));
  assert.equal(hub.status().state, "running");
  assert.equal(hub.status().connected, true);

  await hub.pause();
  assert.equal(hub.status().state, "paused");
  assert.deepEqual([client.joined, client.disconnects, hub.status().connected], [[], 1, false]);
  client.say("streamera", "!dg deaths fortnite 1");
  await tick();
  assert.equal(calls.length, 0);

  await hub.resume();
  assert.deepEqual([hub.status().state, client.joined, hub.status().connected], ["running", ["streamera"], true]);
  client.say("streamera", "!dg deaths fortnite 1");
  await tick();
  assert.equal(calls.length, 1);
  assert.deepEqual(saved, [true, false]);
});

test("a hub that was switched off stays off after a restart", async () => {
  const registry = createChannelRegistry();
  await registry.create({ twitch: "streamera", twitchId: "1" });
  const client = fakeClient();
  const hub = createChatHub({ registry, createClient: () => client, log: quiet, healMs: 0, store: { load: async () => true, save: async () => {} } });
  await hub.start();
  assert.deepEqual([hub.status().state, client.joined, client.connects], ["paused", [], 0]);
});

test("a channel that turns commands off, or is deleted, is left", async () => {
  const { registry, client, channels, calls } = await hubWith(async (r) => ({ a: await r.create({ twitch: "streamera", twitchId: "1" }), b: await r.create({ twitch: "streamerb", twitchId: "2" }) }));
  await registry.update(channels.a.id, { chat: false });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(client.joined, ["streamerb"]);
  client.say("streamera", "!dg deaths fortnite 1");
  await tick();
  assert.equal(calls.length, 0);

  await registry.remove(channels.b.id);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(client.joined, []);
});

test("a verified channel's Twitch name cannot be changed by hand, and two claims on one chat name are both left out", async () => {
  const registry = createChannelRegistry();
  const a = await registry.create({ twitch: "streamera", twitchId: "1" });
  await assert.rejects(() => registry.update(a.id, { twitch: "somebodyelse" }), /Twitch/);
  assert.equal((await registry.update(a.id, { twitch: "streamera", chat: true })).twitch, "streamera");
  assert.equal(registry.publicRecord(a.id).verified, true);

  await registry.create({ twitch: "shared", twitchId: "7" });
  await registry.create({ twitch: "shared", twitchId: "8" });
  assert.equal(registry.verifiedChats().has("shared"), false);
  assert.equal(registry.verifiedChats().has("streamera"), true);
});

async function serve(app) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
}

test("!dg commands change only that channel's gauntlet overlay", async () => {
  const registry = createChannelRegistry();
  const a = await registry.create({ twitch: "streamera", twitchId: "1" });
  const b = await registry.create({ twitch: "streamerb", twitchId: "2" });
  const tenants = createTenantDispatcher({ registry, legacy: createGauntletApp(), factory: (context) => createGauntletApp(context) });
  const app = express();
  app.use("/gauntlet", tenants);
  const { base, close } = await serve(app);

  const client = fakeClient();
  const hub = createChatHub({ registry, createClient: () => client, log: quiet, healMs: 0 });
  registerGauntletChat(hub, tenants);
  await hub.start();
  const state = async (id) => (await fetch(`${base}/gauntlet/api/state?profile=${id}`)).json();
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

  try {
    const initial = await state(a.id);
    const [first, second] = initial.games;
    assert.equal(first.id, "fortnite");

    client.say("streamera", "!dg deaths fortnite 12"); await settle();
    client.say("streamera", "!dg deaths Rocket League 3"); await settle();
    client.say("streamera", "!dg deaths apex"); await settle();
    client.say("streamera", "!dg deaths apex +2"); await settle();
    client.say("streamera", "!dg deaths fortnite -20"); await settle();
    let result = await state(a.id);
    const deaths = Object.fromEntries(result.games.map((g) => [g.id, g.deaths]));
    assert.deepEqual([deaths.fortnite, deaths.rocketleague, deaths.apex], [0, 3, 3]);

    client.say("streamera", "!dg deaths fortnite 12"); await settle();
    // Streamer B's overlay is untouched by all of it.
    assert.deepEqual((await state(b.id)).games.map((g) => g.deaths), initial.games.map(() => 0));
    assert.equal((await state(a.id)).games[0].deaths, 12);

    // A prefix works when it is unambiguous; an unknown game changes nothing.
    client.say("streamera", "!dg deaths fall 4"); await settle();
    client.say("streamera", "!dg deaths minecraft 9"); await settle();
    result = await state(a.id);
    assert.equal(result.games.find((g) => g.id === "fallguys").deaths, 4);
    assert.equal(result.games.reduce((sum, g) => sum + g.deaths, 0), 12 + 3 + 3 + 4);

    // done moves the frame on, play picks one, undone takes the check mark off, reset counts up and keeps deaths.
    client.say("streamerb", "!dg done fortnite"); await settle();
    result = await state(b.id);
    assert.deepEqual([result.games[0].done, result.current], [true, second.id]);
    client.say("streamerb", "!dg play lol"); await settle();
    assert.equal((await state(b.id)).current, "lol");
    client.say("streamerb", "!dg undone fortnite"); await settle();
    assert.equal((await state(b.id)).games[0].done, false);
    client.say("streamerb", "!dg done apex"); await settle();
    client.say("streamerb", "!dg reset"); await settle();
    result = await state(b.id);
    assert.deepEqual([result.resets, result.games.some((g) => g.done), result.current], [1, false, "fortnite"]);
    assert.equal((await state(a.id)).resets, 0);
  } finally {
    await close();
  }
});

test("host controls: status, off and on need the admin key, and the admin overview shows who is verified", async () => {
  const registry = createChannelRegistry();
  await registry.create({ twitch: "streamera", twitchId: "1" });
  await registry.create({ twitch: "typedname" });
  const client = fakeClient();
  const hub = createChatHub({ registry, createClient: () => client, log: quiet, healMs: 0 });
  await hub.start();
  const app = express();
  app.use("/api/chat", createChatAdminRouter({ hub, registry, adminKey: "secret" }));
  app.use("/api/channels", createChannelsRouter({ registry, adminKey: "secret" }));
  const { base, close } = await serve(app);
  const admin = { "x-admin-key": "secret" };

  try {
    assert.equal((await fetch(`${base}/api/chat/status`)).status, 403);
    assert.equal((await fetch(`${base}/api/chat/pause`, { method: "POST", headers: { "x-admin-key": "wrong" } })).status, 403);
    assert.equal(hub.isPaused(), false);

    let status = await (await fetch(`${base}/api/chat/status`, { headers: admin })).json();
    assert.deepEqual([status.state, status.connected, status.channels], ["running", true, ["streamera"]]);
    status = await (await fetch(`${base}/api/chat/pause`, { method: "POST", headers: admin })).json();
    assert.deepEqual([status.state, status.connected, status.channels], ["paused", false, []]);
    status = await (await fetch(`${base}/api/chat/resume`, { method: "POST", headers: admin })).json();
    assert.equal(status.state, "running");

    assert.equal((await fetch(`${base}/api/channels/admin/overview`)).status, 403);
    const overview = await (await fetch(`${base}/api/channels/admin/overview`, { headers: admin })).json();
    assert.deepEqual(overview.channels.map((c) => [c.twitch, c.verified]).sort(), [["streamera", true], ["typedname", false]]);
    assert.ok(overview.channels.every((c) => !JSON.stringify(c).includes("twitchId")), "the Twitch user id is not exposed");
  } finally {
    await close();
  }
});

test("with Twitch login required, channels can no longer be made without it", async () => {
  const registry = createChannelRegistry();
  const app = express();
  app.use("/api/channels", createChannelsRouter({ registry, requireLogin: true }));
  const { base, close } = await serve(app);
  try {
    const response = await fetch(`${base}/api/channels`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(response.status, 403);
    assert.equal(registry.count(), 0);
  } finally {
    await close();
  }
});
