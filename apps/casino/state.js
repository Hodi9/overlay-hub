// Casino standings: how much each player is up, even or down against what they started with.
// The state is the plan (title, currency, look), the players and a short history so a typing mistake can be undone.
export const MAX_PLAYERS = 12;
export const MAX_HISTORY = 50;
export const MAX_AMOUNT = 1e12;
export const SCALE_MIN = 0.6;
export const SCALE_MAX = 2;

const clip = (value, max) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const text = (value, max, fallback) => (typeof value === "string" ? clip(value, max) : fallback);
const isNum = (value) => typeof value === "number" && Number.isFinite(value);

export const DEFAULT_PLAN = {
  title: "",           // a line above the list; "" = none
  currency: "$",       // "$", "€", "kr", "DKK"…; letters go after the number
  sort: true,          // biggest balance on top
  showChange: true,    // the "+$80,000 / EVEN / −$1,000" line
  scale: 1
};

// An amount typed in the panel: "330000", "330.000", "330,000", "$330k", "1.5m", "-1000". Returns a whole number or null.
export function parseAmount(value) {
  if (isNum(value)) return Math.abs(value) <= MAX_AMOUNT ? Math.round(value) : null;
  const s = String(value ?? "").trim().toLowerCase().replace(/[\s$€£]|kr\.?|dkk|usd|eur/g, "").replace(/^\+/, "");
  const match = s.match(/^(-|−)?(\d+(?:[.,]\d+)*)(k|m)?$/);
  if (!match) return null;
  let digits = match[2];
  if (match[3]) digits = digits.replace(",", "."); // "1,5k" = 1500
  else digits = digits.replace(/[.,]/g, "");        // "330.000" and "330,000" = 330000
  let n = Number(digits);
  if (!Number.isFinite(n)) return null;
  if (match[3] === "k") n *= 1e3;
  if (match[3] === "m") n *= 1e6;
  n = Math.round(n) * (match[1] ? -1 : 1);
  return Math.abs(n) <= MAX_AMOUNT ? n : null;
}

export function cleanPlan(input, existing = DEFAULT_PLAN) {
  const base = { ...DEFAULT_PLAN, ...existing };
  return {
    title: text(input?.title, 40, base.title),
    currency: typeof input?.currency === "string" ? clip(input.currency, 5) : base.currency,
    sort: typeof input?.sort === "boolean" ? input.sort : base.sort,
    showChange: typeof input?.showChange === "boolean" ? input.showChange : base.showChange,
    scale: isNum(input?.scale) ? Math.round(Math.min(SCALE_MAX, Math.max(SCALE_MIN, input.scale)) * 100) / 100 : base.scale
  };
}

const newId = () => Math.random().toString(36).slice(2, 10);

// A player. Returns null without a name. A new player starts even (balance = start).
export function cleanPlayer(input) {
  const name = text(input?.name, 20, "");
  if (!name) return null;
  const start = parseAmount(input?.start) ?? 0;
  const balance = parseAmount(input?.balance) ?? start;
  return {
    id: typeof input?.id === "string" && /^[\w-]{1,40}$/.test(input.id) ? input.id : newId(),
    name,
    start,
    balance,
    avatar: typeof input?.avatar === "string" && /^[a-f0-9]{0,20}$/.test(input.avatar) ? input.avatar : ""
  };
}

export const change = (player) => player.balance - player.start;

// Changes a player from the panel: { name, start, balance } or { delta } (won/lost). Returns the new player or null.
export function updatePlayer(player, input) {
  const next = { ...player };
  if (typeof input?.name === "string") {
    const name = clip(input.name, 20);
    if (!name) return null;
    next.name = name;
  }
  if (input?.start !== undefined) {
    const start = parseAmount(input.start);
    if (start === null) return null;
    next.start = start;
  }
  if (input?.balance !== undefined) {
    const balance = parseAmount(input.balance);
    if (balance === null) return null;
    next.balance = balance;
  }
  if (input?.delta !== undefined) {
    const delta = parseAmount(input.delta);
    if (delta === null) return null;
    next.balance = Math.max(-MAX_AMOUNT, Math.min(MAX_AMOUNT, next.balance + delta));
  }
  return next;
}

export function restore(saved) {
  const plan = cleanPlan(saved?.plan && typeof saved.plan === "object" ? saved.plan : {}, DEFAULT_PLAN);
  const players = (Array.isArray(saved?.players) ? saved.players : []).map(cleanPlayer).filter(Boolean).slice(0, MAX_PLAYERS);
  const ids = new Set(players.map((p) => p.id));
  const history = (Array.isArray(saved?.history) ? saved.history : [])
    .filter((h) => h && ids.has(h.id) && isNum(h.balance) && isNum(h.start))
    .map((h) => ({ id: h.id, balance: h.balance, start: h.start, at: isNum(h.at) ? h.at : 0 }))
    .slice(-MAX_HISTORY);
  return { plan, players, history };
}
