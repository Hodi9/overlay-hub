import express from "express";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import brovsbroModule from "./apps/brovsbro/app.cjs";
import brosvsbrosModule from "./apps/brosvsbros/app.cjs";
import { createMinecraftApp } from "./apps/minecraft/app.js";
import { createGearApp } from "./apps/gear/app.js";
import { createGearBfApp } from "./apps/gear-bf/app.js";
import { createGauntletApp, registerGauntletChat } from "./apps/gauntlet/app.js";
import { createTlou2App } from "./apps/tlou2/app.js";
import { createGta5App } from "./apps/gta5/app.js";
import { createCyberpunkApp } from "./apps/cyberpunk/app.js";
import { createMafia1App } from "./apps/mafia1/app.js";
import { createMafia2App } from "./apps/mafia2/app.js";
import { createMafia3App } from "./apps/mafia3/app.js";
import { createGta6App } from "./apps/gta6/app.js";
import { createPerfektMatchApp } from "./apps/perfektmatch/app.js";
import { createPokemonApp } from "./apps/pokemon/app.js";
import { createRdr2DeathsApp } from "./apps/rdr2-deaths/app.js";
import { createRdr2App } from "./apps/rdr2/app.js";
import { createSubathonApp } from "./apps/subathon/app.js";
import { createLetterboxdApp } from "./apps/letterboxd/app.js";
import { createWalkApp } from "./apps/walk/app.js";
import { walkMountPath } from "./apps/walk/path.js";
import { createLondonApp } from "./apps/london/app.js";
import { createGaesterApp } from "./apps/gaester/app.js";
import { createLiveTimerApp } from "./apps/livetimer/app.js";
import { createGta6CountersApp } from "./apps/gta6counters/app.js";
import { createTurneringApp } from "./apps/turnering/app.js";
import { createGtaIrlApp } from "./apps/gtairl/app.js";
import { createMoonTvApp } from "./apps/moontv/app.js";
import { createKcalApp } from "./apps/kcal/app.js";
import { createCasinoApp } from "./apps/casino/app.js";
import { createLivApp } from "./apps/liv/app.js";
import { createIdeaBoardApp } from "./apps/idetavle/app.js";
import { injectHomeCard } from "./apps/walk/homeCard.js";
import { collapseLeadingSlashes } from "./collapseLeadingSlashes.js";
import { createChannelRegistry, createChannelsRouter, createTenantDispatcher } from "./apps/_lib/channels.js";
import { createTwitchAuthRouter } from "./apps/_lib/twitchAuth.js";
import { createChatHub, createChatAdminRouter, createChatSettingsStore } from "./apps/_lib/chatCommands.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { createBrovsbroApp } = brovsbroModule;
const { createBrosvsbrosApp } = brosvsbrosModule;

const app = express();
app.disable("x-powered-by");
// Render puts one proxy in front of the app; without this every visitor would share
// the proxy's IP in the rate limits for creating channels and failed key attempts.
app.set("trust proxy", 1);
const server = http.createServer(app);

// Skal ligge allerførst, så alt efter ser den rene sti.
app.use(collapseLeadingSlashes);

app.get("/health", (_req, res) => res.json({ ok: true }));

// One connection pool for the whole hub, and the channels everything below checks keys against.
const pool = process.env.DATABASE_URL
  ? new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false }
    })
  : null;
// An idle connection that errors would otherwise be an unhandled 'error' event and stop the server.
pool?.on("error", (error) => console.error("database pool error", error));
const channels = createChannelRegistry({ pool });

// A request must not be answered before the channels are loaded, or a channel's
// link would briefly be treated as an unknown one.
app.use((_req, _res, next) => { channels.ready.then(() => next(), next); });

// Twitch login for making and reclaiming channels (needs TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET, and
// <site>/api/auth/twitch/callback added as a redirect URL in the Twitch developer console). Set
// HUB_REQUIRE_TWITCH_LOGIN=1 to stop channels being made without it.
const twitchLogin = Boolean(process.env.TWITCH_CLIENT_ID && process.env.TWITCH_CLIENT_SECRET);
app.use("/api/auth/twitch", createTwitchAuthRouter({ registry: channels }));
app.use("/api/channels", createChannelsRouter({ registry: channels, requireLogin: twitchLogin && process.env.HUB_REQUIRE_TWITCH_LOGIN === "1" }));

// "!dg" chat commands for channels that logged in with Twitch. The host can switch the whole thing off and on
// with /api/chat/pause and /api/chat/resume (x-admin-key = HUB_ADMIN_KEY) and see /api/chat/status; /kanal/admin.html does that.
const chatHub = createChatHub({ registry: channels, store: pool ? createChatSettingsStore(pool) : null });
app.use("/api/chat", createChatAdminRouter({ hub: chatHub, registry: channels }));
app.use("/api/letterboxd", createLetterboxdApp());

// "Kopiér link"-knap på alle overlay-sider. Knappen vises kun i en almindelig
// browser — aldrig i OBS (window.obsstudio / OBS user agent) eller i en iframe
// (fx Pogly) — så den kommer ikke med på streamen.
const COPY_LINK_SNIPPET = `<script>(function(){
  var ua = navigator.userAgent || "";
  if (window.obsstudio || /OBS\\//.test(ua) || window.self !== window.top) return;
  function ready(fn){ document.readyState === "loading" ? document.addEventListener("DOMContentLoaded", fn) : fn(); }
  ready(function(){
    var cs = function(el){ return getComputedStyle(el).backgroundColor; };
    var clear = function(c){ return c === "rgba(0, 0, 0, 0)" || c === "transparent"; };
    if (clear(cs(document.documentElement)) && clear(cs(document.body))) document.documentElement.style.background = "#111";
    var u = new URL(location.href); u.searchParams.delete("bg"); u.searchParams.delete("demo");
    if (u.searchParams.has("preview")) ["preview","etape","day","from","to","km","min","paused","arrived"].forEach(function(k){ u.searchParams.delete(k); }); // testværdier hører ikke hjemme i OBS-linket
    var link = u.toString();
    var b = document.createElement("button");
    b.type = "button";
    b.textContent = "Kopiér link til OBS";
    b.title = link;
    b.setAttribute("style", "position:fixed;right:16px;bottom:16px;z-index:2147483647;font:600 14px/1 system-ui,sans-serif;padding:12px 16px;border-radius:999px;border:2px solid #17131f;background:#c7b6ff;color:#17131f;cursor:pointer;box-shadow:0 8px 24px -8px rgba(0,0,0,.5)");
    b.addEventListener("click", function(){
      var done = function(){ b.textContent = "Kopieret ✓"; setTimeout(function(){ b.textContent = "Kopiér link til OBS"; }, 1600); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(link).then(done, fallback); else fallback();
      function fallback(){ var t = document.createElement("textarea"); t.value = link; document.body.appendChild(t); t.select(); try { document.execCommand("copy"); } catch (e) {} t.remove(); done(); }
    });
    document.body.appendChild(b);
  });
})();</script>`;

// Adds ?profile=<channel> to a channel page's own requests and sends its key along (public/_hub/channel.js).
const CHANNEL_SHIM_TAG = '<script src="/_hub/channel.js"></script>';

const OVERLAY_PREFIXES = ["/brovsbro", "/brosvsbros", "/minecraft", "/gear", "/gear-bf", "/gauntlet", "/tlou2", "/gta5", "/gta6", "/cyberpunk", "/mafia1", "/mafia2", "/mafia3", "/perfektmatch", "/pokemon", "/rdr2-deaths", "/rdr2", "/subathon", "/london", "/gaester", "/turnering", "/livetimer", "/gta6-counters", "/gta-irl", "/moontv", "/kcal", "/casino", "/liv"];

app.use((req, res, next) => {
  if (req.method !== "GET") return next();
  const p = req.path;
  const isOverlayApp = OVERLAY_PREFIXES.some((pre) => p === pre || p.startsWith(pre + "/"));
  const isAsset = /\.(js|css|json|png|jpe?g|gif|svg|webp|ico|woff2?|mp3|mp4)$/i.test(p);
  const isApi = /api/i.test(p);
  // The copy-link button stays off control panels; the channel shim goes on every page of a channel.
  const wantCopyLink = isOverlayApp && !isAsset && !isApi && !/control|panel/i.test(p);
  const wantShim = isOverlayApp && !isAsset && !isApi && typeof req.query.profile === "string" && req.query.profile !== "";
  if (!wantCopyLink && !wantShim) return next();

  const write = res.write.bind(res);
  const end = res.end.bind(res);
  let chunks = null;
  const isHtml = () => /text\/html/i.test(String(res.getHeader("content-type") || ""));

  res.write = (chunk, ...args) => {
    if (chunks === null && !isHtml()) { chunks = false; }
    if (chunks === false) return write(chunk, ...args);
    chunks = chunks || [];
    if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof args[0] === "string" ? args[0] : "utf8"));
    return true;
  };
  res.end = (chunk, ...args) => {
    if (chunks === null && !isHtml()) chunks = false;
    if (chunks === false || req.method === "HEAD" || res.statusCode !== 200) {
      if (chunks) chunks.forEach((c) => write(c));
      return end(chunk, ...args);
    }
    chunks = chunks || [];
    if (chunk && typeof chunk !== "function") chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof args[0] === "string" ? args[0] : "utf8"));
    let html = Buffer.concat(chunks).toString("utf8");
    if (wantShim) html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (open) => open + CHANNEL_SHIM_TAG) : CHANNEL_SHIM_TAG + html;
    if (wantCopyLink) html = /<\/body>/i.test(html) ? html.replace(/<\/body>(?![\s\S]*<\/body>)/i, COPY_LINK_SNIPPET + "</body>") : html + COPY_LINK_SNIPPET;
    const body = Buffer.from(html, "utf8");
    if (!res.headersSent) {
      res.removeHeader("ETag");
      res.setHeader("Content-Length", body.length);
    }
    return end(body);
  };
  next();
});

const { router: brovsbroRouter, attachSocket } = createBrovsbroApp();
app.use("/brovsbro", brovsbroRouter);
attachSocket(server);

const { router: brosvsbrosRouter, attachSocket: attachBrosvsbrosSocket } = createBrosvsbrosApp({ channels, pool });
app.use("/brosvsbros", brosvsbrosRouter);
attachBrosvsbrosSocket(server);

// Apps that keep one state in a closure get a copy per channel (?profile=<id>); the apps
// that already had profiles check the channel's keys themselves.
app.use("/minecraft", createTenantDispatcher({
  registry: channels, pool,
  legacy: createMinecraftApp({ pool }),
  factory: (context) => createMinecraftApp(context)
}));
// The streamer's own equipment, one product at a time. Each channel keeps its own list.
app.use("/gear", createTenantDispatcher({
  registry: channels, pool,
  legacy: createGearApp({ pool }),
  factory: (context) => createGearApp(context)
}));
app.use("/gear-bf", createGearBfApp());
const gauntletTenants = createTenantDispatcher({
  registry: channels, pool,
  legacy: createGauntletApp({ pool }),
  factory: (context) => createGauntletApp(context)
});
app.use("/gauntlet", gauntletTenants);
registerGauntletChat(chatHub, gauntletTenants);
// A knockout tournament: the whole bracket, or only the match being played. One tournament per channel.
app.use("/turnering", createTenantDispatcher({
  registry: channels, pool,
  legacy: createTurneringApp({ pool }),
  factory: (context) => createTurneringApp(context)
}));
// GTA IRL: places to go and things to do on a real-life stream (made for Anker), ticked off as they are done. One list per channel.
app.use("/gta-irl", createTenantDispatcher({
  registry: channels, pool,
  legacy: createGtaIrlApp({ pool }),
  factory: (context) => createGtaIrlApp(context)
}));
// Moon TV: Anker's Thursday show (logo, studio frame, ticker, guest strip). One show per channel.
app.use("/moontv", createTenantDispatcher({
  registry: channels, pool,
  legacy: createMoonTvApp({ pool }),
  factory: (context) => createMoonTvApp(context)
}));
// Kcal challenge: a kcal counter towards a goal and a countdown timer (made for a 10.000 kcal / 24 h stream). One per channel.
app.use("/kcal", createTenantDispatcher({
  registry: channels, pool,
  legacy: createKcalApp({ pool }),
  factory: (context) => createKcalApp(context),
  idleMs: Infinity // never swept: a channel with chat set keeps listening, and a second copy would count every command twice
}));
// Casino standings: how much each player is up, even or down. One list per channel.
app.use("/casino", createTenantDispatcher({
  registry: channels, pool,
  legacy: createCasinoApp({ pool }),
  factory: (context) => createCasinoApp(context)
}));
// Try Not To Laugh: three players with three hearts each, and a heart that breaks when one of them laughs. One game per channel.
app.use("/liv", createTenantDispatcher({
  registry: channels, pool,
  legacy: createLivApp({ pool }),
  factory: (context) => createLivApp(context)
}));
app.use("/tlou2", createTlou2App({ channels, pool }));
app.use("/gta5", createGta5App({ channels, pool }));
app.use("/cyberpunk", createCyberpunkApp({ channels, pool }));
app.use("/mafia1", createMafia1App({ channels, pool }));
app.use("/mafia2", createMafia2App({ channels, pool }));
app.use("/mafia3", createMafia3App({ channels, pool }));
app.use("/gta6", createGta6App({ channels, pool }));
app.use("/perfektmatch", createPerfektMatchApp());
// Channels copy their chase list from the main instance instead of scraping the price sources again.
const pokemonMain = createPokemonApp({ context: { pool } });
app.use("/pokemon", createTenantDispatcher({
  registry: channels, pool,
  legacy: pokemonMain,
  factory: (context) => createPokemonApp({ context, sharedChase: () => pokemonMain.chaseCards() })
}));
app.use("/rdr2-deaths", createRdr2DeathsApp({ channels, pool }));
app.use("/rdr2", createRdr2App({ channels, pool }));
app.use("/subathon", createSubathonApp({ channels, pool }));
// Aggo & Lucas' plan for London: not on the front page, the address is the link.
app.use("/london", createLondonApp({ pool }));
// Guests in the studio for a stream (who is here, with name and title): not on the front page, the address is the link.
app.use("/gaester", createGaesterApp({ pool }));
app.use("/livetimer", createLiveTimerApp({ pool }));
app.use("/gta6-counters", createGta6CountersApp({ channels, pool }));

// Arkivet er forsiden i arkiv-tilstand: public/index.html viser kun archived: true på /arkiv/.
app.get("/arkiv", (req, res, next) => (req.path === "/arkiv" ? res.redirect(301, "/arkiv/") : next()));

// Hidden walk-through-Denmark overlay (apps/walk). Same idea: not on the index page,
// only mounted at the secret address in WALK_PATH, 404 everywhere else.
const walkPath = walkMountPath(process.env.WALK_PATH, [...OVERLAY_PREFIXES, "/api", "/health", "/img", "/_hub", "/films", "/ratings", "/kanal"]);
if (walkPath) {
  OVERLAY_PREFIXES.push(walkPath);
  app.use(walkPath, createWalkApp());
  // Marcel Walk-kortet på forsiden er skjult, til WALK_SHOW_ON_HOME=1 (se apps/walk/homeCard.js).
  if (process.env.WALK_SHOW_ON_HOME === "1") {
    app.get(["/", "/index.html", "/arkiv/"], async (_req, res, next) => {
      try {
        const html = await fs.readFile(path.join(__dirname, "public", "index.html"), "utf8");
        res.type("html").send(injectHomeCard(html, walkPath));
      } catch (error) { next(error); }
    });
  }
} else if (process.env.WALK_PATH) console.warn("walk: WALK_PATH must be 3+ letters/digits/-/_ and not the name of another page — overlay not mounted.");

// Idea board and run of show (apps/idetavle), shared by sending the address. The address is the only thing between the
// board and everybody else, so a short one is refused, and it is never written to the log.
const ideaBoardPath = walkMountPath(process.env.IDETAVLE_PATH, [...OVERLAY_PREFIXES, "/api", "/health"]);
if (ideaBoardPath && ideaBoardPath.length > 12) app.use(ideaBoardPath, createIdeaBoardApp({ pool }));
else if (process.env.IDETAVLE_PATH) console.warn("idetavle: IDETAVLE_PATH must be 12+ letters/digits/-/_ — board not mounted.");

app.get("/arkiv/", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
app.use(express.static(path.join(__dirname, "public")));

const port = process.env.PORT || 3000;
server.listen(port, "0.0.0.0", () => {
  console.log(`dreamglow listening on ${port}`);
  chatHub.start().catch((error) => console.error("chat hub failed to start.", error));
});
