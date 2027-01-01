// "Try Not To Laugh": three players with three hearts each. Whoever laughs loses a heart.
export const MAX_LIVES = 3;
export const SCALE_MIN = 0.5;
export const SCALE_MAX = 2;
const MAX_HISTORY = 50;

const clip = (value, max) => String(value ?? "").trim().slice(0, max);
const isObject = (value) => Boolean(value) && typeof value === "object";

export const DEFAULT_PLAN = { scale: 1 };
// avatar is the version of an uploaded picture ("" when there is none).
export const defaultPlayers = (names = ["Loke", "Simon", "Asger"]) =>
  names.map((name, i) => ({ id: String(i + 1), name, lives: MAX_LIVES, avatar: "" }));

export function cleanPlan(input, existing = DEFAULT_PLAN) {
  const scale = input?.scale;
  return { scale: typeof scale === "number" && Number.isFinite(scale) ? Math.round(Math.min(SCALE_MAX, Math.max(SCALE_MIN, scale)) * 100) / 100 : existing.scale };
}

// Takes one heart (by = -1) or gives one back (by = 1). Returns the same state when nothing changes,
// so an extra press on someone who is already out does not fill up the undo history.
export function changeLives(state, id, by) {
  const player = state.players.find((p) => p.id === id);
  if (!player) return null;
  const lives = Math.min(MAX_LIVES, Math.max(0, player.lives + Math.sign(by)));
  if (lives === player.lives) return state;
  return { ...state, players: state.players.map((p) => (p === player ? { ...p, lives } : p)), history: remember(state) };
}

const remember = (state) => [...state.history, Object.fromEntries(state.players.map((p) => [p.id, p.lives]))].slice(-MAX_HISTORY);

export const resetLives = (state) => state.players.every((p) => p.lives === MAX_LIVES)
  ? state
  : { ...state, players: state.players.map((p) => ({ ...p, lives: MAX_LIVES })), history: remember(state) };

export function undo(state) {
  const last = state.history.at(-1);
  if (!last) return state;
  return { ...state, players: state.players.map((p) => ({ ...p, lives: last[p.id] ?? p.lives })), history: state.history.slice(0, -1) };
}

// An empty name keeps the old one.
export const rename = (state, id, name) => state.players.some((p) => p.id === id)
  ? { ...state, players: state.players.map((p) => (p.id === id ? { ...p, name: clip(name, 20) || p.name } : p)) }
  : null;

// Reads what was saved in the database, tolerating anything that does not look right.
export function restore(saved, names) {
  const lives = (value, fallback) => (Number.isInteger(value) && value >= 0 && value <= MAX_LIVES ? value : fallback);
  const players = defaultPlayers(names).map((player) => {
    const raw = (Array.isArray(saved?.players) ? saved.players : []).find((p) => p?.id === player.id);
    if (!raw) return player;
    return { ...player, name: clip(raw.name, 20) || player.name, lives: lives(raw.lives, MAX_LIVES), avatar: typeof raw.avatar === "string" ? raw.avatar.slice(0, 20) : "" };
  });
  const history = (Array.isArray(saved?.history) ? saved.history : []).filter(isObject)
    .map((entry) => Object.fromEntries(players.map((p) => [p.id, lives(entry[p.id], p.lives)]))).slice(-MAX_HISTORY);
  return { plan: cleanPlan(saved?.plan), players, history };
}
