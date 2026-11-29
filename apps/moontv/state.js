// "Moon TV": Anker's Thursday show. One overlay with four parts that can each be turned off in the panel:
// the logo (top right, with LIVE and the time), a frame for the studio camera (top left),
// a news ticker along the bottom and a name strip for a guest (lower third).
export const MAX_ITEMS = 20;
export const SIZES = ["s", "m", "l"];
export const SPEED_MIN = 0.5;
export const SPEED_MAX = 2;
export const PARTS = ["logo", "clock", "studio", "ticker"];

const clip = (value, max) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const text = (value, max, fallback) => (typeof value === "string" ? clip(value, max) : fallback);

export const DEFAULT_SHOW = { logo: true, clock: true, studio: true, ticker: true };
export const DEFAULT_PLAN = {
  logo: "MOON TV",
  label: "BREAKING",
  phone: "",
  items: ["MOON TV LIVE HVER TORSDAG"],
  speed: 1,
  studioLabel: "STUDIO",
  studioSize: "m",
  show: DEFAULT_SHOW,
  lower: { name: "", title: "", visible: false }
};

// Ticker lines: an array, or one text with a line per item. Empty lines go.
export function cleanItems(input, existing) {
  const list = Array.isArray(input) ? input : typeof input === "string" ? input.split(/\r?\n/) : null;
  if (!list) return existing;
  return list.map((item) => clip(item, 140)).filter(Boolean).slice(0, MAX_ITEMS);
}

// Merges a patch into the plan. Unknown or invalid fields are ignored and keep their old value.
export function cleanPlan(input, existing = DEFAULT_PLAN) {
  const base = { ...DEFAULT_PLAN, ...existing };
  const show = { ...DEFAULT_SHOW, ...base.show };
  for (const part of PARTS) if (typeof input?.show?.[part] === "boolean") show[part] = input.show[part];
  const lowerIn = input?.lower || {};
  const lower = {
    name: text(lowerIn.name, 40, base.lower?.name || ""),
    title: text(lowerIn.title, 60, base.lower?.title || ""),
    visible: typeof lowerIn.visible === "boolean" ? lowerIn.visible : Boolean(base.lower?.visible)
  };
  if (!lower.name) lower.visible = false;
  const speed = typeof input?.speed === "number" && Number.isFinite(input.speed)
    ? Math.round(Math.min(SPEED_MAX, Math.max(SPEED_MIN, input.speed)) * 100) / 100
    : base.speed;
  return {
    logo: text(input?.logo, 20, base.logo) || DEFAULT_PLAN.logo,
    label: text(input?.label, 20, base.label),
    phone: text(input?.phone, 30, base.phone),
    items: cleanItems(input?.items, base.items),
    speed,
    studioLabel: text(input?.studioLabel, 20, base.studioLabel),
    studioSize: SIZES.includes(input?.studioSize) ? input.studioSize : base.studioSize,
    show,
    lower
  };
}

export const restore = (saved) => ({ plan: cleanPlan(saved?.plan && typeof saved.plan === "object" ? saved.plan : {}, DEFAULT_PLAN) });
