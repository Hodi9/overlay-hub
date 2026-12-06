import express from "express";
import { createCounter, randomToken } from "./channels.js";

// "Log in with Twitch" for making and reclaiming channels. It is the standard OAuth authorization-code flow
// with no permissions asked for: the hub only learns who the person is (Twitch user id and login name) and
// never keeps the token. The Twitch id is what makes a channel "verified"; only verified channels get !dg
// chat commands (chatCommands.js), so nobody can attach a streamer's chat to their own overlay by typing a name.
//
//   GET  /start     sends the browser to Twitch (always asks again, so a shared browser cannot log in silently)
//   GET  /callback  Twitch sends the browser back here; makes the channel (or issues a new owner key to the
//                   existing one) and sends the browser on to /kanal/?claim=<one-time id>
//   POST /claim     hands the keys over once, so they never appear in a URL or in server logs
//   GET  /status    is Twitch login set up on this server?

const AUTHORIZE_URL = "https://id.twitch.tv/oauth2/authorize";
const TOKEN_URL = "https://id.twitch.tv/oauth2/token";
const REVOKE_URL = "https://id.twitch.tv/oauth2/revoke";
const USERS_URL = "https://api.twitch.tv/helix/users";
const COOKIE = "dg_oauth";
const STATE_TTL_MS = 10 * 60 * 1000;
const CLAIM_TTL_MS = 2 * 60 * 1000;

function cookieValue(request, name) {
  for (const part of String(request.headers.cookie || "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return "";
}

export function createTwitchAuthRouter({
  registry,
  clientId = process.env.TWITCH_CLIENT_ID || "",
  clientSecret = process.env.TWITCH_CLIENT_SECRET || "",
  redirectUri = process.env.TWITCH_REDIRECT_URI || "",
  fetchImpl = fetch,
  now = () => Date.now(),
  log = console
} = {}) {
  const router = express.Router();
  const enabled = Boolean(clientId && clientSecret);
  const states = new Map(); // state -> { redirectUri, expires }
  const claims = new Map(); // claim id -> { result, expires }
  const startLimit = createCounter({ windowMs: 10 * 60 * 1000, max: 30 });
  const createLimit = createCounter({ windowMs: 60 * 60 * 1000, max: 6 });

  function sweep() {
    const t = now();
    for (const [key, value] of states) if (value.expires <= t) states.delete(key);
    for (const [key, value] of claims) if (value.expires <= t) claims.delete(key);
  }

  router.use((_request, response, next) => { response.set("Cache-Control", "no-store"); next(); });

  router.get("/status", (_request, response) => response.json({ enabled }));

  router.get("/start", (request, response) => {
    if (!enabled) return response.status(503).json({ error: "Twitch-login er ikke sat op på serveren endnu." });
    const ip = request.ip || "unknown";
    if (startLimit.blocked(ip)) return response.status(429).json({ error: "For mange forsøg. Prøv igen om lidt." });
    startLimit.hit(ip);
    sweep();
    const state = randomToken(32);
    const uri = redirectUri || `${request.protocol}://${request.get("host")}/api/auth/twitch/callback`;
    states.set(state, { redirectUri: uri, expires: now() + STATE_TTL_MS });
    // The state also goes in a cookie, so a callback is only accepted in the browser that started the login.
    response.append("Set-Cookie", `${COOKIE}=${state}; Max-Age=${STATE_TTL_MS / 1000}; Path=/api/auth/twitch; HttpOnly; SameSite=Lax${request.secure ? "; Secure" : ""}`);
    const url = new URL(AUTHORIZE_URL);
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", uri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", "");
    url.searchParams.set("state", state);
    url.searchParams.set("force_verify", "true");
    response.redirect(url.toString());
  });

  async function twitchUser(code, uri) {
    const tokenResponse = await fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, code, grant_type: "authorization_code", redirect_uri: uri })
    });
    if (!tokenResponse.ok) throw new Error(`Twitch token request failed (${tokenResponse.status})`);
    const { access_token: token } = await tokenResponse.json();
    if (!token) throw new Error("Twitch returned no access token");
    try {
      const userResponse = await fetchImpl(USERS_URL, { headers: { Authorization: `Bearer ${token}`, "Client-Id": clientId } });
      if (!userResponse.ok) throw new Error(`Twitch user request failed (${userResponse.status})`);
      const user = (await userResponse.json()).data?.[0];
      if (!user?.id || !user?.login) throw new Error("Twitch returned no user");
      return { id: String(user.id), login: String(user.login).toLowerCase() };
    } finally {
      // The token was only needed to see who this is.
      fetchImpl(REVOKE_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: clientId, token }) }).catch(() => {});
    }
  }

  const back = (response, query) => response.redirect(`/kanal/?${query}`);

  router.get("/callback", async (request, response) => {
    if (!enabled) return response.status(503).json({ error: "Twitch-login er ikke sat op på serveren endnu." });
    sweep();
    const state = String(request.query.state || "");
    const entry = states.get(state);
    states.delete(state); // one use only
    response.append("Set-Cookie", `${COOKIE}=; Max-Age=0; Path=/api/auth/twitch; HttpOnly; SameSite=Lax`);
    if (!entry || !state || cookieValue(request, COOKIE) !== state) return back(response, "login=expired");
    if (request.query.error) return back(response, "login=denied");
    const code = String(request.query.code || "");
    if (!code) return back(response, "login=failed");

    try {
      const user = await twitchUser(code, entry.redirectUri);
      const existing = registry.findByTwitchId(user.id);
      let result;
      if (existing) {
        // This Twitch account already has a channel: logging in again proves it is theirs, so they get a new owner key.
        const reissued = await registry.reissueOwner(existing, { twitch: user.login });
        result = { id: existing, ownerKey: reissued.ownerKey, trackerKey: null, existing: true, record: reissued.record };
      } else {
        const ip = request.ip || "unknown";
        if (createLimit.blocked(ip)) return back(response, "login=limit");
        createLimit.hit(ip);
        const created = await registry.create({ twitch: user.login, twitchId: user.id });
        result = { id: created.id, ownerKey: created.ownerKey, trackerKey: created.trackerKey, existing: false, record: created.record };
      }
      const claim = randomToken(26);
      claims.set(claim, { result, expires: now() + CLAIM_TTL_MS });
      return back(response, `claim=${claim}`);
    } catch (error) {
      log.error("twitch login failed.", error);
      return back(response, "login=failed");
    }
  });

  router.post("/claim", express.json({ limit: "1kb" }), (request, response) => {
    sweep();
    const id = String(request.body?.claim || "");
    const entry = claims.get(id);
    claims.delete(id); // the keys are handed over once
    if (!entry) return response.status(404).json({ error: "Linket er udløbet. Log ind med Twitch igen." });
    response.json(entry.result);
  });

  return router;
}
