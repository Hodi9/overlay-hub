import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { createChannelRegistry } from "../apps/_lib/channels.js";
import { createTwitchAuthRouter } from "../apps/_lib/twitchAuth.js";

const quiet = { error() {}, log() {}, warn() {} };

// A stand-in for Twitch: any code is accepted and means the user that was last set.
function fakeTwitch(user) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
    if (String(url).includes("/oauth2/token")) return json({ access_token: "tok_123" });
    if (String(url).includes("/helix/users")) return json({ data: [user.current] });
    return json({}); // revoke
  };
  return { fetchImpl, calls };
}

async function setup({ enabled = true, user = { id: "555", login: "SavannahSophiaSonne" } } = {}) {
  const registry = createChannelRegistry();
  const twitch = fakeTwitch({ current: user });
  const app = express();
  app.set("trust proxy", 1);
  app.use("/api/auth/twitch", createTwitchAuthRouter({
    registry, fetchImpl: twitch.fetchImpl, log: quiet,
    clientId: enabled ? "client" : "", clientSecret: enabled ? "secret" : ""
  }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const close = () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });

  // Walks the whole login like a browser: /start, then Twitch sends the browser back to /callback.
  async function login(overrides = {}) {
    const start = await fetch(`${base}/api/auth/twitch/start`, { redirect: "manual" });
    const authorize = new URL(start.headers.get("location"));
    const cookie = start.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const state = overrides.state ?? authorize.searchParams.get("state");
    const query = new URLSearchParams({ state, ...(overrides.error ? { error: overrides.error } : { code: "abc" }) });
    const callback = await fetch(`${base}/api/auth/twitch/callback?${query}`, { redirect: "manual", headers: { cookie: overrides.cookie ?? cookie } });
    return { start, authorize, callback, location: callback.headers.get("location") || "" };
  }
  const claim = (id) => fetch(`${base}/api/auth/twitch/claim`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ claim: id }) });
  return { registry, twitch, base, close, login, claim };
}

test("login with Twitch makes a verified channel, and the keys are handed over once", async () => {
  const { registry, twitch, base, close, login, claim } = await setup();
  try {
    assert.deepEqual(await (await fetch(`${base}/api/auth/twitch/status`)).json(), { enabled: true });

    const { start, authorize, callback, location } = await login();
    assert.equal(start.status, 302);
    assert.equal(authorize.origin + authorize.pathname, "https://id.twitch.tv/oauth2/authorize");
    assert.equal(authorize.searchParams.get("client_id"), "client");
    assert.equal(authorize.searchParams.get("force_verify"), "true");
    assert.equal(authorize.searchParams.get("scope"), "");
    assert.equal(authorize.searchParams.get("redirect_uri"), `${base}/api/auth/twitch/callback`);
    assert.match(start.headers.get("set-cookie"), /HttpOnly/);

    assert.equal(callback.status, 302);
    assert.match(location, /^\/kanal\/\?claim=[a-z2-7]{26}$/);
    assert.ok(!location.includes("o_"), "no key in the address");

    const id = location.split("claim=")[1];
    const first = await claim(id);
    const result = await first.json();
    assert.equal(first.status, 200);
    assert.match(result.ownerKey, /^o_/);
    assert.match(result.trackerKey, /^t_/);
    assert.equal(result.existing, false);
    assert.deepEqual([result.record.twitch, result.record.verified], ["savannahsophiasonne", true]);
    assert.equal(registry.role(result.id, result.ownerKey), "owner");
    assert.equal(registry.verifiedChats().get("savannahsophiasonne"), result.id);

    // The keys cannot be fetched a second time.
    assert.equal((await claim(id)).status, 404);

    // Twitch was only asked who the user is, and the token was handed back afterwards.
    const urls = twitch.calls.map((c) => c.url);
    assert.ok(urls.some((u) => u.includes("/oauth2/token")));
    assert.ok(urls.some((u) => u.includes("/helix/users")));
    assert.ok(urls.some((u) => u.includes("/oauth2/revoke")));
    assert.equal(twitch.calls.find((c) => c.url.includes("/helix/users")).options.headers.Authorization, "Bearer tok_123");
  } finally {
    await close();
  }
});

test("logging in again with the same Twitch account gives a new owner key instead of a second channel", async () => {
  const user = { id: "555", login: "oldname" };
  const { registry, close, login, claim } = await setup({ user });
  try {
    const created = await (await claim((await login()).location.split("claim=")[1])).json();
    const mod = await registry.addMod(created.id, "Sofie");

    user.login = "newname"; // the account was renamed on Twitch
    const again = await (await claim((await login()).location.split("claim=")[1])).json();
    assert.equal(again.id, created.id);
    assert.equal(again.existing, true);
    assert.equal(again.trackerKey, null);
    assert.equal(registry.count(), 1);
    assert.equal(registry.role(created.id, created.ownerKey), null, "the old owner key stops working");
    assert.equal(registry.role(created.id, again.ownerKey), "owner");
    assert.equal(registry.role(created.id, created.trackerKey), "tracker");
    assert.equal(registry.role(created.id, mod.key), "mod");
    assert.equal(registry.publicRecord(created.id).twitch, "newname");
  } finally {
    await close();
  }
});

test("a login that is not the one this browser started, or was denied, makes no channel", async () => {
  const { registry, close, login } = await setup();
  try {
    assert.equal((await login({ cookie: "dg_oauth=somethingelse" })).location, "/kanal/?login=expired");
    assert.equal((await login({ cookie: "" })).location, "/kanal/?login=expired");
    assert.equal((await login({ state: "forged" })).location, "/kanal/?login=expired");
    assert.equal((await login({ error: "access_denied" })).location, "/kanal/?login=denied");
    assert.equal(registry.count(), 0);
  } finally {
    await close();
  }
});

test("a replayed callback is rejected, and nothing happens when Twitch login is not set up", async () => {
  const live = await setup();
  try {
    const start = await fetch(`${live.base}/api/auth/twitch/start`, { redirect: "manual" });
    const state = new URL(start.headers.get("location")).searchParams.get("state");
    const cookie = start.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const call = () => fetch(`${live.base}/api/auth/twitch/callback?state=${state}&code=abc`, { redirect: "manual", headers: { cookie } });
    assert.match((await call()).headers.get("location"), /claim=/);
    assert.equal((await call()).headers.get("location"), "/kanal/?login=expired");
    assert.equal(live.registry.count(), 1);
  } finally {
    await live.close();
  }

  const off = await setup({ enabled: false });
  try {
    assert.deepEqual(await (await fetch(`${off.base}/api/auth/twitch/status`)).json(), { enabled: false });
    assert.equal((await fetch(`${off.base}/api/auth/twitch/start`, { redirect: "manual" })).status, 503);
    assert.equal((await fetch(`${off.base}/api/auth/twitch/callback?state=x&code=y`, { redirect: "manual" })).status, 503);
  } finally {
    await off.close();
  }
});
