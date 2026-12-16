// "Kcal challenge": eat a goal of calories (10.000 by default) inside a time limit (24 hours by default).
// The state is three things: the plan (texts, goal, length, look), the timer and the list of what has been eaten.
// The total is the sum of the list, so deleting a line or undoing the last one always gives the right number.
export const MAX_ENTRIES = 500;
export const MAX_KCAL = 20000; // one line; a correction may be negative
export const GOAL_MAX = 100000;
export const HOUR = 3600000;
export const DURATION_MAX = 7 * 24 * HOUR;
export const ACCENTS = ["lime", "mint", "blue", "violet", "yellow", "pink", "white", "orange"];
export const SCALE_MIN = 0.6;
export const SCALE_MAX = 2;

const clip = (value, max) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const text = (value, max, fallback) => (typeof value === "string" ? clip(value, max) : fallback);
const isNum = (value) => typeof value === "number" && Number.isFinite(value);

export const DEFAULT_PLAN = {
  title: "10.000 KCAL CHALLENGE",
  goal: 10000,
  durationMs: 24 * HOUR,
  accent: "lime",
  scale: 1,
  showLast: true,
  showBar: true,
  chatChannel: "", // Twitch channel whose chat is read; "" = chat off
  kcalCommand: "kcal",
  timerCommand: "timer" // "" = no timer commands
};

const CHANNEL_RE = /^[a-z0-9_]{2,25}$/;
// A Twitch name, also pasted as a link or with @. Returns "" for empty and null for something that is not a name.
export function cleanChannel(value) {
  const cleaned = String(value ?? "").trim().toLowerCase().replace(/^.*twitch\.tv\//, "").replace(/[/?#].*$/, "").replace(/^[@#]/, "");
  if (cleaned === "") return "";
  return CHANNEL_RE.test(cleaned) ? cleaned : null;
}
// A command word without "!", lower case. Returns "" for empty and null for something unusable.
export function cleanCommand(value) {
  const cleaned = String(value ?? "").trim().toLowerCase().replace(/^!+/, "");
  if (cleaned === "") return "";
  return /^[a-z0-9_æøå]{1,20}$/.test(cleaned) ? cleaned : null;
}
export const DEFAULT_TIMER = { startedAt: null, elapsedMs: 0 };

export function cleanPlan(input, existing = DEFAULT_PLAN) {
  const base = { ...DEFAULT_PLAN, ...existing };
  return {
    title: text(input?.title, 40, base.title),
    goal: isNum(input?.goal) ? Math.round(Math.min(GOAL_MAX, Math.max(1, input.goal))) : base.goal,
    durationMs: isNum(input?.durationMs) ? Math.round(Math.min(DURATION_MAX, Math.max(60000, input.durationMs))) : base.durationMs,
    accent: ACCENTS.includes(input?.accent) ? input.accent : base.accent,
    scale: isNum(input?.scale) ? Math.round(Math.min(SCALE_MAX, Math.max(SCALE_MIN, input.scale)) * 100) / 100 : base.scale,
    showLast: typeof input?.showLast === "boolean" ? input.showLast : base.showLast,
    showBar: typeof input?.showBar === "boolean" ? input.showBar : base.showBar,
    chatChannel: typeof input?.chatChannel === "string" ? cleanChannel(input.chatChannel) ?? base.chatChannel : base.chatChannel,
    kcalCommand: typeof input?.kcalCommand === "string" ? cleanCommand(input.kcalCommand) || base.kcalCommand : base.kcalCommand,
    timerCommand: typeof input?.timerCommand === "string" ? cleanCommand(input.timerCommand) ?? base.timerCommand : base.timerCommand
  };
}

// A line on the list. Returns null when there is no usable number.
export function cleanEntry(input, now = Date.now()) {
  const kcal = Number(input?.kcal);
  if (!Number.isFinite(kcal) || Math.round(kcal) === 0) return null;
  return {
    id: typeof input?.id === "string" && /^[\w-]{1,40}$/.test(input.id) ? input.id : Math.random().toString(36).slice(2, 10),
    kcal: Math.round(Math.min(MAX_KCAL, Math.max(-MAX_KCAL, kcal))),
    food: text(input?.food, 60, ""),
    ...(typeof input?.by === "string" && input.by ? { by: clip(input.by, 30) } : {}),
    at: isNum(input?.at) ? input.at : now
  };
}

export const total = (entries) => entries.reduce((sum, entry) => sum + entry.kcal, 0);

// How much of the time has gone, in ms.
export function elapsed(timer, now = Date.now()) {
  return Math.max(0, timer.elapsedMs + (timer.startedAt ? now - timer.startedAt : 0));
}

export function remaining(plan, timer, now = Date.now()) {
  return Math.max(0, plan.durationMs - elapsed(timer, now));
}

// Reads a time typed in the panel: "13:42:08", "13:42" (hours:minutes), "90" (minutes) or "1d 2:00:00". Returns ms or null.
export function parseTime(value) {
  const s = String(value ?? "").trim().toLowerCase();
  const match = s.match(/^(?:(\d+)\s*d\s*)?(\d+)(?::(\d{1,2}))?(?::(\d{1,2}))?$/);
  if (!match) return null;
  const [, d, a, b, c] = match;
  let ms;
  if (c !== undefined) ms = (+a * 3600 + +b * 60 + +c) * 1000;
  else if (b !== undefined) ms = (+a * 3600 + +b * 60) * 1000;
  else ms = +a * 60000;
  if (b !== undefined && +b > 59) return null;
  if (c !== undefined && +c > 59) return null;
  return ms + (d ? +d * 24 * HOUR : 0);
}

// Timer actions from the panel. Returns the new timer, or null when the action is unknown or invalid.
export function timerAction(timer, plan, body, now = Date.now()) {
  const action = body?.action;
  if (action === "start") return timer.startedAt ? timer : { startedAt: now, elapsedMs: Math.min(timer.elapsedMs, plan.durationMs) };
  if (action === "pause") return timer.startedAt ? { startedAt: null, elapsedMs: elapsed(timer, now) } : timer;
  if (action === "reset") return { ...DEFAULT_TIMER };
  // Set the time that is LEFT (what the overlay shows), or move it by deltaMs (positive = more time left).
  let left = null;
  if (action === "set") left = parseTime(body.time);
  if (action === "adjust" && isNum(body.deltaMs)) left = remaining(plan, timer, now) + body.deltaMs;
  if (left === null) return null;
  const used = Math.min(plan.durationMs, Math.max(0, plan.durationMs - left));
  return timer.startedAt ? { startedAt: now, elapsedMs: used } : { startedAt: null, elapsedMs: used };
}

export function restore(saved) {
  const plan = cleanPlan(saved?.plan && typeof saved.plan === "object" ? saved.plan : {}, DEFAULT_PLAN);
  const t = saved?.timer || {};
  const timer = {
    startedAt: isNum(t.startedAt) ? t.startedAt : null,
    elapsedMs: isNum(t.elapsedMs) && t.elapsedMs >= 0 ? t.elapsedMs : 0
  };
  const entries = (Array.isArray(saved?.entries) ? saved.entries : []).map((e) => cleanEntry(e)).filter(Boolean).slice(-MAX_ENTRIES);
  return { plan, timer, entries };
}

// Reads a chat message. Only the broadcaster and mods get this far (apps/_lib/modChat.js).
//   !kcal 550 Big Mac   adds 550 (the food is optional)    !kcal -200   takes 200 off
//   !kcal set 4250      sets the total                      !kcal undo   removes the last line
//   !timer start | pause | 13:42:08 (time left) | +10 | -5 (minutes)
// Returns an action, or null when the message is not a command (or not a valid one).
export function parseChat(message, plan) {
  const words = String(message ?? "").trim().split(/\s+/);
  const head = words[0]?.toLowerCase() || "";
  if (!head.startsWith("!")) return null;
  const cmd = head.slice(1);
  const arg = (words[1] || "").toLowerCase();
  if (cmd === plan.kcalCommand) {
    if (arg === "undo" || arg === "fortryd") return { type: "undo" };
    if (arg === "set" || arg === "sæt") {
      const value = Number(String(words[2] || "").replace(/\./g, ""));
      return Number.isInteger(value) && value >= 0 && words[2] ? { type: "set", total: value } : null;
    }
    const kcal = Number(arg.replace(/^\+/, "").replace(/\./g, ""));
    if (!arg || !Number.isInteger(kcal) || kcal === 0 || Math.abs(kcal) > MAX_KCAL) return null;
    return { type: "add", kcal, food: words.slice(2).join(" ") };
  }
  if (plan.timerCommand && cmd === plan.timerCommand) {
    if (arg === "start" || arg === "pause") return { type: "timer", body: { action: arg } };
    const minutes = arg.match(/^([+-])(\d{1,4})m?$/);
    if (minutes) return { type: "timer", body: { action: "adjust", deltaMs: (minutes[1] === "-" ? -1 : 1) * Number(minutes[2]) * 60000 } };
    if (parseTime(arg) !== null && arg.includes(":")) return { type: "timer", body: { action: "set", time: arg } };
  }
  return null;
}
