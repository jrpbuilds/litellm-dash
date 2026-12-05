/** Dashboard client — Cursor usage-page style. Polls /api/* every 10s. */

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const esc = (s: unknown): string =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[c]!,
  );

const fmtTokens = (n: number): string =>
  n >= 1e9
    ? `${(n / 1e9).toFixed(1)}B`
    : n >= 1e6
      ? `${(n / 1e6).toFixed(1)}M`
      : n >= 1e3
        ? `${(n / 1e3).toFixed(1)}k`
        : String(n);

/** Plain integer formatter for request counts (no decimal places). */
const fmtCount = (n: number): string =>
  n >= 1e6
    ? `${(n / 1e6).toFixed(1)}M`
    : n >= 1e3
      ? `${(n / 1e3).toFixed(1)}k`
      : String(n);

/** Browser-local log-table date format, e.g. "Oct 5, 06:54 PM". */
function fmtLogDate(iso: string): string {
  return new Date(iso).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
}

/** Deterministic small int for a name — hash buckets never shift when other
 *  names come or go, so hash-derived colors are stable between renders. */
function nameHash(name: string, mod: number): number {
  let h = 0;
  for (const ch of name ?? "") h = (h * 31 + ch.charCodeAt(0)) % mod;
  return h;
}

/** Brand/palette-pinned providers. Charts use the exact hex (same shades as
 * the model palette); chips keep the shared tonal recipe, pinned to the same
 * hue via PROVIDER_HUE_PINNED so their look is identical to every other chip.
 * Hexes follow each provider's actual brand where one exists — lightened when
 * the brand color is too dark for the dark theme (zai #3273C0 → #7fb8ff).
 * Providers with no published color (opencode, agnes, routeway — monochrome
 * marks all) carry a chosen hue purely so every series stays distinct. */
const PROVIDER_COLOR_PINNED: Record<string, string> = {
  cloudflare: "#f6821f", // Cloudflare brand orange
  "zai-coding": "#7fb8ff", // Zhipu/Z.ai brand blue #3273C0, lightened for the dark theme
  "opencode-go": "#f472b6", // brand mark is monochrome ink; pink keeps the series distinct
  routeway: "#f87171", // no published brand color; red keeps the series distinct
  "agnes-ai": "#a855f7", // brand mark is monochrome; purple keeps the series distinct
  mistral: "#fa500f", // Mistral brand primary — the logo ramp's deep orange
  "mistral-vibe": "#ffaf00", // same ramp's dark-yellow step: the vibe lane of the mistral family
  wiro: "#33f2bc", // Wiro brand mint (published in their own platform docs)
};
/** Hues for pinned providers — chips and the detail-card --h var. */
const PROVIDER_HUE_PINNED: Record<string, number> = {
  cloudflare: 28,
  "zai-coding": 213, // hue of #7fb8ff (Zhipu blue)
  "opencode-go": 330, // hue of #f472b6 pink
  routeway: 0, // hue of #f87171 red
  "agnes-ai": 270, // hue of #a855f7 purple
  mistral: 17, // hue of #fa500f deep orange
  "mistral-vibe": 41, // hue of #ffaf00 gold
  wiro: 163, // hue of #33f2bc mint
};
const providerHue = (name: string): number => PROVIDER_HUE_PINNED[name] ?? nameHash(name, 360);

function providerChip(p: string): string {
  if (isUnknownName(p)) {
    return `<span class="chip" style="color:hsl(215 15% 78%);background:hsl(215 13% 20% / 0.55);border-color:hsl(215 13% 50% / 0.35)">${esc(p)}</span>`;
  }
  const hue = providerHue(p);
  return `<span class="chip" style="color:hsl(${hue} 70% 75%);background:hsl(${hue} 60% 20% / 0.55);border-color:hsl(${hue} 60% 50% / 0.35)">${esc(p)}</span>`;
}
function fmtDur(ms: number | null): string {
  if (ms == null) return "–";
  const s = ms / 1000;
  if (s < 1) return `${Math.round(ms)}ms`;
  if (s < 120) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.round(s % 60)).padStart(2, "0")}`;
}

/**
 * Latency traffic-light buckets. Tuned for LLM traffic (median ~25s): under
 * 10s is genuinely fast, 10-30s is the normal band, 30-60s is slow, over a
 * minute deserves attention.
 */
const LATENCY_TIERS: { maxMs: number | null; cls: string }[] = [
  { maxMs: 10_000, cls: "lat-good" },
  { maxMs: 30_000, cls: "lat-mid" },
  { maxMs: 60_000, cls: "lat-slow" },
  { maxMs: null, cls: "lat-bad" },
];

function latencyTier(ms: number | null): string {
  if (ms == null) return "";
  return (LATENCY_TIERS.find((t) => t.maxMs == null || ms < t.maxMs) ?? LATENCY_TIERS[LATENCY_TIERS.length - 1]).cls;
}

/**
 * Per-request duration with hover latency stats for its model (or provider).
 * The cell shows just the duration; hovering reveals the group's avg/p95/n
 * so the strip under the chart isn't needed.
 */
function latencyCell(ms: number | null, stats: LatencyResp | null, group: string): string {
  if (ms == null) return `<span class="mut">–</span>`;
  const cls = latencyTier(ms);
  if (!stats) return `<span class="${cls}">${fmtDur(ms)}</span>`;
  const row = stats.rows.find((r) => r.name === group);
  if (!row) return `<span class="${cls}">${fmtDur(ms)}</span>`;
  return `<span class="${cls} lat-tip" tabindex="0">${fmtDur(ms)}<span class="lat-pop">${esc(group)} · ${fmtDur(row.avgMs)} avg · ${fmtDur(row.p95Ms)} p95 · ${row.n} req</span></span>`;
}


// ---------------------------------------------------------------- api

/** GET JSON from the API. A 401 (session expired mid-poll) bounces to /login. */
async function getJson<T>(url: string): Promise<T | null> {
  try {
    const r = await fetch(url, { cache: "no-store" });
    if (r.status === 401) {
      if (location.pathname !== "/login") location.assign("/login");
      return null;
    }
    return r.ok ? ((await r.json()) as T) : null;
  } catch {
    return null;
  }
}

/** Single 10s refresh loop; started once from boot. Hidden tabs skip the
 * fetch; coming back triggers one immediate refresh instead of waiting. */
let pollTimer: ReturnType<typeof setInterval> | null = null;
function startPolling() {
  if (pollTimer != null) return;
  // Slow safety net: the live stream below is the primary refresh trigger.
  pollTimer = setInterval(() => {
    if (!document.hidden) void refresh();
  }, 60_000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void refresh();
  });
  // Live push: the server ticks /api/events when the log changes, so updates
  // land ~1s after a request instead of on the next poll. Rapid request
  // bursts coalesce into one debounced refresh; hidden tabs skip the work
  // (visibilitychange catches up on return). EventSource reconnects itself.
  let pending = false;
  const source = new EventSource("/api/events");
  source.addEventListener("change", () => {
    if (document.hidden || pending) return;
    pending = true;
    setTimeout(() => {
      pending = false;
      void refresh();
    }, 900);
  });
}

// ---------------------------------------------------------------- types

type Summary = {
  dbAvailable: boolean;
  days: number;
  requests: number;
  tokens: number;
  promptTokens: number;
  completionTokens: number;
};

type ChartResp = {
  days: number;
  bucketType: "hour" | "day";
  group: "model" | "provider";
  /** Bucket keys for the whole window, oldest first (UTC hour or day). */
  buckets: string[];
  rows: { b: string; name: string; tokens: number; requests: number; isImage: boolean }[];
};

type LatencyResp = {
  days: number;
  group: "model" | "provider";
  rows: { name: string; n: number; avgMs: number; p95Ms: number; maxMs: number }[];
};

type RecentRow = {
  id: number;
  ts: string;
  model: string;
  upstream_model?: string | null;
  provider?: string | null;
  call_type: string | null;
  stream: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens?: number;
  duration_ms: number | null;
  status: string;
  user_agent: string | null;
  requester_ip?: string | null;
  vision?: number | null;
  error?: string | null;
};

// ------------------------------------------------------------- page status

/**
 * The header dot reflects gateway health from the same poll that feeds the
 * page: green + pulse when live, amber when the log DB is missing, red when
 * the API is unreachable. Class + title kept in sync with the footer text.
 */
const FAVICON_DOT: Record<string, string> = {
  live: "#3ecf8e",
  nodb: "#d9a25f",
  down: "#f87171",
};

/** Tab-icon health: repaints the favicon with a status dot matching the
 *  header dot, so a busy tab strip shows gateway health at a glance. Data
 *  URIs are CSP-allowed (img-src 'self' data:). */
function setFavicon(kind: string): void {
  const dot = FAVICON_DOT[kind];
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">` +
    `<rect x="2" y="2" width="60" height="60" rx="14" fill="#1a1a1f" stroke="#2e2e36" stroke-width="2"/>` +
    `<rect x="10" y="36" width="12" height="14" rx="3" fill="#52525b"/>` +
    `<rect x="26" y="26" width="12" height="24" rx="3" fill="#7aa2f7"/>` +
    `<rect x="42" y="16" width="12" height="34" rx="3" fill="#3ecf8e"/>` +
    (dot ? `<circle cx="52" cy="13" r="8" fill="${dot}" stroke="#0e0e10" stroke-width="3"/>` : "") +
    `</svg>`;
  let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) {
    link = document.createElement("link");
    link.rel = "icon";
    document.head.append(link);
  }
  link.type = "image/svg+xml";
  link.href = `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function setStatus(kind: "live" | "nodb" | "down"): void {
  setFavicon(kind);
  const dot = $("statusdot");
  dot.className = `statusdot ${kind}`;
  dot.title =
    kind === "live"
      ? "Gateway healthy. Data is current."
      : kind === "nodb"
        ? "usage.db not found. Waiting for the first logged request."
        : "API unreachable.";
}

// ------------------------------------------------------------- stat cards

/** Grouped full numbers for the stat cards ("117,423", "139,932,415") — the
 *  odometer reads best with every digit visible and rolling. */
const statFmt = (n: number): string => Math.round(n).toLocaleString("en-US");
const STAT_DEFS = [
  { label: "Total tokens", pick: (s: Summary) => s.tokens, fmt: statFmt },
  { label: "Requests", pick: (s: Summary) => s.requests, fmt: statFmt },
] as const;
/** Formatted value the odometer DOM currently shows, per card. */
const odoStr: (string | null)[] = [null, null];

/** Build the value's odometer columns. Digits get the cycle 0-9 twice so a
 *  9→0 roll keeps the same direction; other characters are static glyphs. */
function odoBuild(el: HTMLElement, str: string, atZero: boolean): void {
  el.textContent = "";
  [...str].forEach((ch, pos) => {
    if (!/\d/.test(ch)) {
      const sym = document.createElement("span");
      sym.className = "dchar";
      sym.textContent = ch;
      el.append(sym);
      return;
    }
    const col = document.createElement("span");
    col.className = "dcol";
    col.dataset.pos = String(pos);
    const strip = document.createElement("i");
    strip.className = "dstrip";
    for (let d = 0; d < 20; d++) {
      const row = document.createElement("b");
      row.textContent = String(d % 10);
      strip.append(row);
    }
    strip.dataset.at = String(atZero ? 0 : Number(ch));
    if (!atZero) strip.style.transition = "none";
    strip.style.transform = `translateY(-${strip.dataset.at}em)`;
    col.append(strip);
    el.append(col);
  });
}

/** Roll the card's value to its new formatted number, odometer-style: every
 *  changed digit slides to the new digit with a short transition, so a +1
 *  request visibly rolls exactly one digit. First paint and value reshapes
 *  (999.9k → 1.0M) build at zeros and roll in like the bars growing; a live
 *  tick mid-roll retargets smoothly. Reduced motion and hidden tabs land
 *  directly on the value. */
function odometer(el: HTMLElement, index: number, str: string): void {
  const prev = odoStr[index];
  if (prev === str) return;
  const instant = document.hidden || matchMedia("(prefers-reduced-motion: reduce)").matches;
  const sameShape =
    prev !== null && prev.length === str.length && [...str].every((ch, i) => /\d/.test(ch) === /\d/.test(prev[i]!));
  if (prev === null || !sameShape) {
    if (instant) {
      odoBuild(el, str, false);
      odoStr[index] = str;
      return;
    }
    // build at zeros and fall through: the digits roll in like the bars grow
    odoBuild(el, str.replace(/\d/g, "0"), true);
    odoStr[index] = str.replace(/\d/g, "0");
  } else if (instant) {
    odoBuild(el, str, false);
    odoStr[index] = str;
    return;
  }
  for (const col of el.querySelectorAll<HTMLElement>(".dcol")) {
    const strip = col.firstElementChild as HTMLElement;
    const cur = Number(strip.dataset.at ?? 0);
    const target = Number(str[Number(col.dataset.pos ?? 0)]);
    const base = ((cur % 10) + 10) % 10;
    const delta = (((target - base) % 10) + 10) % 10;
    const dir = delta <= 5 ? delta : delta - 10; // roll the short way
    if (dir === 0) continue;
    let from = cur;
    const reposition = (pos: number) => {
      // silent jump to the same digit in the other cycle — never visible
      strip.style.transition = "none";
      strip.style.transform = `translateY(-${pos}em)`;
      strip.dataset.at = String(pos);
      void strip.offsetHeight; // flush so the roll after it transitions
    };
    if (from + dir < 0) {
      reposition(from + 10);
      from += 10;
    } else if (from + dir > 19) {
      reposition(from - 10);
      from -= 10;
    }
    strip.style.transition = "";
    strip.style.transform = `translateY(-${from + dir}em)`;
    strip.dataset.at = String(from + dir);
  }
  odoStr[index] = str;
}

function renderCards(s: Summary) {
  const container = $("cards");
  // First paint OR a skeleton pass left placeholders in place → replace the
  // whole grid; the in-place path below assumes real label/value nodes.
  const skel = container.querySelector(".skelbar");
  const els = container.querySelectorAll<HTMLElement>(".statcard .value");
  if (!container.childElementCount || skel || els.length !== STAT_DEFS.length) {
    container.innerHTML = STAT_DEFS.map(
      (d) =>
        `<div class="card statcard"><div class="label">${d.label}</div><div class="value"></div></div>`,
    ).join("");
    const fresh = container.querySelectorAll<HTMLElement>(".statcard .value");
    STAT_DEFS.forEach((d, i) => {
      odoStr[i] = null;
      odometer(fresh[i]!, i, d.fmt(d.pick(s)));
    });
    return;
  }
  // Live ticks: DOM must not churn (re-rendering the whole grid resets hover
  // states) — roll only the values whose formatted digits actually changed.
  STAT_DEFS.forEach((d, i) => odometer(els[i]!, i, d.fmt(d.pick(s))));
}

// ----------------------------------------------------------------- chart

const SERIES_COLORS = [
  "#3ecf8e", // green — the all-time biggest model keeps Cursor's hero color
  "#7fb8ff",
  "#a78bfa",
  "#facc15",
  "#f97316",
  "#e879f9",
  "#22d3ee",
  "#a3e635",
  "#fb7185",
  "#94a3b8",
];

const periodState: { days: number; group: "model" | "provider" } = {
  days: 7,
  group: "model",
};

// Hour buckets are shown in local time. Day buckets are UTC calendar days, so
// they are formatted in UTC to keep the label on the right date.
const xLabel = (b: string, bucketType: "hour" | "day"): string =>
  bucketType === "hour"
    ? new Date(`${b}:00:00Z`).toLocaleString("en-US", { hour: "numeric" })
    : new Date(`${b}T00:00:00Z`).toLocaleString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

const fullDate = (b: string, bucketType: "hour" | "day"): string =>
  bucketType === "hour"
    ? new Date(`${b}:00:00Z`).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric" })
    : new Date(`${b}T00:00:00Z`).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

let lastChart: ChartResp | null = null;
let selectedBucket: number | null = null; // null = tooltip hidden

/** X-axis geometry: one slot per bucket, the bar centered inside it. The
 *  single source of truth for drawing, the crosshair, and hit-testing. */
function barLayout(w: number, n: number) {
  const padR = 6;
  const slot = (w - padR) / Math.max(1, n);
  const barW = Math.max(5, Math.min(slot * 0.68, 44));
  return {
    slot,
    barW,
    cx: (i: number) => slot * i + slot / 2,
    x0: (i: number) => slot * i + (slot - barW) / 2,
  };
}

type BarFrame = {
  canvas: HTMLCanvasElement;
  series: { barTop: string; barBottom: string; daily: number[] }[];
  labels: string[];
  max: number;
};
let frame: BarFrame | null = null;
let chartProgress = 1; // 0..1 ease driving either the grow-in or the morph
let chartRaf = 0;
let chartKey = ""; // data last drawn — identical data never re-animates
/** Per-bucket totals on screen right now — the morph start point, so a live
 *  tick tweens the bars from their current heights instead of re-growing. */
let drawnTotals: number[] | null = null;
/** Metric those totals are denominated in. A metric switch changes units
 *  (tokens vs requests), so it must grow in fresh — morphing across units
 *  starts at a from/to ratio of thousands and flashes full-height bars. */
let drawnMetric: "tokens" | "requests" = "tokens";
/** Set = morph per bucket toward `to` from `from`; null = the classic
 *  grow-in from zero (first paint, period/group change, new layout). */
let anim: { from: number[]; to: number[] } | null = null;

/** Solid + bar-gradient variants for a series color. Model mode picks from
 *  the fixed palette by the server's all-time usage rank; provider mode
 *  derives from the same stable hue as the log chips — either way a name is
 *  the same color in the chart, legend, and log table. */
type SeriesColor = { line: string; barTop: string; barBottom: string };

/** Model → color from /api/palette (all-time usage rank, fetched once per
 *  page). A model owns one palette slot in every chart, period, and
 *  grouping; names the server has never ranked fall back to the name hash —
 *  equally stable, just not collision-free. */
let paletteRank = new Map<string, number>();
let paletteOnce: Promise<void> | null = null;

function ensurePalette(): Promise<void> {
  paletteOnce ??= getJson<{ name: string; tokens: number }[]>("/api/palette").then((rows) => {
    if (rows) paletteRank = new Map(rows.map((r, i) => [r.name, i]));
  });
  return paletteOnce;
}

/** Muted slate for rows with no model at all — failed probes can log NULL
 *  model columns; they must render, not crash, and never take a real slot. */
const UNKNOWN_MODEL_COLOR = SERIES_COLORS[SERIES_COLORS.length - 1];

const solid = (hex: string): SeriesColor => ({
  line: hex,
  barTop: hex,
  barBottom: hex + "b3",
});

/** NULL/"unknown" entities always render the muted slate and sort last. */
const isUnknownName = (n: string | null | undefined): boolean => !n || n === "unknown";

function modelColor(name: string): SeriesColor {
  if (isUnknownName(name)) return solid(UNKNOWN_MODEL_COLOR);
  return solid(SERIES_COLORS[(paletteRank.get(name) ?? nameHash(name, 997)) % SERIES_COLORS.length]);
}

function providerColor(name: string): SeriesColor {
  if (isUnknownName(name)) return solid(UNKNOWN_MODEL_COLOR);
  const pin = PROVIDER_COLOR_PINNED[name];
  if (pin) return solid(pin);
  const hue = providerHue(name);
  return {
    line: `hsl(${hue} 70% 65%)`,
    barTop: `hsl(${hue} 70% 65%)`,
    barBottom: `hsl(${hue} 70% 65% / 0.7)`,
  };
}

/** Chart metric: tokens (default) or requests — toggle next to Group by. */
let chartMetric: "tokens" | "requests" =
  localStorage.getItem("dash.chartMetric") === "requests" ? "requests" : "tokens";

function applyMetricButtons(): void {
  document.querySelectorAll("#metric button").forEach((b) => {
    const on = (b as HTMLElement).dataset.metric === chartMetric;
    b.classList.toggle("active", on);
    b.setAttribute("aria-pressed", String(on));
  });
}

function renderChart(c: ChartResp) {
  lastChart = c;
  updateCrosshair();
  const labels = c.buckets;
  if (selectedBucket !== null && selectedBucket > labels.length - 1) {
    selectedBucket = null;
  }
  const canvas = $<HTMLCanvasElement>("chart");
  // one series per group (model or provider); colors are name-stable so the
  // same model/provider looks the same in every chart, legend, and log row
  const useReq = chartMetric === "requests";
  // tokens mode hides image-generation models: their rows carry no token
  // usage, so the series would be invisible clutter (requests still shows them)
  const rows = useReq ? c.rows : c.rows.filter((r) => !r.isImage);
  const names = [...new Set(rows.map((r) => r.name))];
  const fmt = useReq ? fmtCount : fmtTokens;
  const totals = new Map<string, number>();
  for (const r of rows) totals.set(r.name, (totals.get(r.name) ?? 0) + (useReq ? r.requests : r.tokens));
  // biggest first decides PAINT order only (top series drawn last) — not colors
  names.sort((a, b) => (totals.get(b) ?? 0) - (totals.get(a) ?? 0));
  // unknown never draws — it's bookkeeping for NULL model/provider rows, not a
  // series; the log table still shows those rows in grey.
  const ui = names.indexOf("unknown");
  if (ui !== -1) names.splice(ui, 1);
  const colors = new Map(
    names.map((n) => [n, c.group === "provider" ? providerColor(n) : modelColor(n)]),
  );

  const series = names.map((name) => ({
    name,
    color: colors.get(name)!.line,
    barTop: colors.get(name)!.barTop,
    barBottom: colors.get(name)!.barBottom,
    daily: labels.map((b) => {
      const hit = rows.find((r) => r.b === b && r.name === name);
      return hit ? (useReq ? hit.requests : hit.tokens) : 0;
    }),
  }));

  // Per-day stacked bars (Grok-style): bar height = that day's total, each
  // segment a model/provider in its stable color, biggest series at the base.
  const dayTotals = labels.map((_, i) => series.reduce((m, s) => m + s.daily[i], 0));
  const cumTotal = dayTotals.map((_, i) => dayTotals.slice(0, i + 1).reduce((m, v) => m + v, 0));
  const max = Math.max(1, ...dayTotals);

  frame = { canvas, series, labels, max };
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const key = JSON.stringify([c.buckets, dayTotals, series.map((s) => s.daily)]);
  if (reduced || key === chartKey) {
    chartKey = key;
    anim = null;
    chartProgress = 1;
    drawChartFrame();
  } else {
    chartKey = key;
    // Same bucket count AND same metric as the frame on screen (a live tick)
    // → morph from the drawn heights. A metric switch changes units, a period
    // or grouping change changes the bucket count — both grow in from zero.
    anim =
      drawnTotals !== null && drawnMetric === chartMetric && drawnTotals.length === dayTotals.length
        ? { from: drawnTotals, to: dayTotals }
        : null;
    chartProgress = 0;
    animateBars(anim ? 420 : 460);
  }

  // axes + gridlines
  const ticks = niceTicks(max);
  $("yaxis").innerHTML = ticks
    .slice()
    .reverse()
    .map((t) => `<span>${t === 0 ? "0" : fmt(t)}</span>`)
    .join("");
  const plotH = canvas.clientHeight;
  $("gridlines").innerHTML = ticks
    .map((t) => {
      const top = plotH - (t / max) * (plotH - 10);
      return `<div class="h" style="top:${top}px"></div>`;
    })
    .join("");
  const step = Math.ceil(labels.length / 7);
  const layout = barLayout(canvas.clientWidth, labels.length);
  $("xaxis").innerHTML = labels
    .map((b, i) =>
      i % step === 0 || i === labels.length - 1
        ? `<span style="left:${layout.cx(i).toFixed(1)}px">${xLabel(b, c.bucketType)}</span>`
        : "",
    )
    .join("");

  // legend
  $("legend").innerHTML = series
    .map(
      (s) =>
        `<span class="item"><span class="sw" style="background:${s.color}"></span>${esc(s.name)}</span>`,
    )
    .join("");

  // tooltip — only for the user-SELECTED bucket (click/hover), Cursor-style
  const tip = $("tooltip");
  if (selectedBucket === null) {
    tip.hidden = true;
    tip.innerHTML = "";
  } else {
    const last = selectedBucket;
    const dayRows = series
      .map((s) => ({
        name: s.name,
        color: s.color,
        daily: s.daily[last],
      }))
      .filter((r) => r.daily > 0)
      .sort((a, b) => b.daily - a.daily);
    const dayTotal = dayRows.reduce((m, r) => m + r.daily, 0);
    const cumTotalLast = cumTotal[last];
    const subLabel = useReq ? "Daily requests" : "Daily breakdown";
    let tt = `<div class="t-date">${fullDate(labels[last], c.bucketType)}</div><div class="t-sub">${subLabel}</div>`;
    if (dayTotal === 0) {
      tt += `<div class="t-row"><span class="m" style="color:var(--muted)">No usage</span></div>`;
    } else {
      for (const r of dayRows) {
        tt += `<div class="t-row"><span class="dot" style="background:${r.color}"></span><span class="m">${esc(r.name)}</span><span class="v">${fmt(r.daily)}</span><span class="p">${((r.daily / dayTotal) * 100).toFixed(1)}%</span></div>`;
      }
    }
    tt += `<div class="t-total"><span>Daily total</span><span class="v">${dayTotal ? fmt(dayTotal) : "–"}</span></div>`;
    tt += `<div class="t-total t-total-stack"><span>Cumulative total</span><span class="v">${cumTotalLast ? fmt(cumTotalLast) : "–"}</span></div>`;
    tip.innerHTML = tt;
    tip.hidden = false;
  }
}

/** Paint one frame of the stacked bar chart at the current grow-in progress.
 *  The bucket under the cursor stays lit; its neighbours recede. */
function drawChartFrame() {
  if (!frame) return;
  const { canvas, series, labels, max } = frame;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr)) canvas.width = Math.round(w * dpr);
  if (canvas.height !== Math.round(h * dpr)) canvas.height = Math.round(h * dpr);
  const ctx = canvas.getContext("2d")!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const layout = barLayout(w, labels.length);
  const y = (v: number) => h - (v / max) * (h - 10);
  const scaled = series.map((s) =>
    s.daily.map((v, b) => {
      if (!anim) return v * chartProgress;
      // morph: every segment of bucket b scales by the bucket's tweened
      // total, so stacks glide from the old heights to the new ones
      const to = anim.to[b] ?? 0;
      const from = anim.from[b] ?? 0;
      const ratio = to > 0 ? (from + (to - from) * chartProgress) / to : from > 0 ? 1 - chartProgress : 0;
      return v * ratio;
    }),
  );
  const radius = Math.min(3, layout.barW / 4);
  const rounded = typeof ctx.roundRect === "function";

  for (let b = 0; b < labels.length; b++) {
    const x0 = layout.x0(b);
    let total = 0;
    for (let si = 0; si < scaled.length; si++) total += scaled[si][b];
    if (total <= 0) continue;
    ctx.globalAlpha = selectedBucket === null || selectedBucket === b ? 1 : 0.42;
    const yBarBottom = y(0);
    const yBarTop = y(total);
    // The rounded corners belong to the BAR's silhouette, not to whichever
    // series caps it: a 1px top segment must not yield a square bar top, so
    // the outline is rounded for the whole stack and segments fill inside it.
    if (rounded && radius > 0) {
      const r = Math.min(radius, (yBarBottom - yBarTop) / 2);
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(x0, yBarTop, layout.barW, yBarBottom - yBarTop, [r, r, 0, 0]);
      ctx.clip();
    }
    let stack = 0;
    for (let si = 0; si < scaled.length; si++) {
      const v = scaled[si][b];
      if (v <= 0) continue;
      const yBottom = y(stack);
      const yTop = y(stack + v);
      const segH = Math.max(1, yBottom - yTop);
      const grad = ctx.createLinearGradient(0, yTop, 0, yBottom);
      grad.addColorStop(0, series[si].barTop);
      grad.addColorStop(1, series[si].barBottom);
      ctx.fillStyle = grad;
      ctx.fillRect(x0, yTop, layout.barW, segH);
      stack += v;
    }
    if (rounded && radius > 0) ctx.restore();
  }
  ctx.globalAlpha = 1;
  drawnTotals = labels.map((_, b) => scaled.reduce((m, arr) => m + (arr[b] ?? 0), 0));
  drawnMetric = chartMetric;
}

/** Ease the chart to its new frame: grow-in from zero on layout changes,
 *  a per-bucket morph between old and new heights on live data ticks.
 *  Skipped for reduced motion, and identical data never re-animates. A
 *  background tab never fires rAF, so a timeout snaps the final frame in
 *  afterwards. */
function animateBars(duration = 460) {
  cancelAnimationFrame(chartRaf);
  if (document.hidden) {
    chartProgress = 1;
    drawChartFrame();
    return;
  }
  const t0 = performance.now();
  const tick = (t: number) => {
    const p = Math.min(1, (t - t0) / duration);
    chartProgress = 1 - (1 - p) ** 3;
    drawChartFrame();
    if (p < 1) chartRaf = requestAnimationFrame(tick);
  };
  chartRaf = requestAnimationFrame(tick);
  setTimeout(() => {
    if (chartProgress < 1) {
      chartProgress = 1;
      drawChartFrame();
    }
  }, duration + 150);
}

/** Position the hover crosshair under the current bucket selection. */
function updateCrosshair() {
  const plot = document.querySelector<HTMLElement>(".plot");
  let bar = plot?.querySelector<HTMLElement>(".crosshair");
  if (!plot) return;
  if (!bar) {
    bar = document.createElement("div");
    bar.className = "crosshair";
    plot.appendChild(bar);
  }
  if (selectedBucket === null || !lastChart) {
    bar.style.opacity = "0";
    return;
  }
  const canvas = $<HTMLCanvasElement>("chart");
  const labels = lastChart.buckets;
  bar.style.left = `${barLayout(canvas.clientWidth, labels.length).cx(selectedBucket)}px`;
  bar.style.opacity = "1";
}

/** Attach hover/click selection on the chart canvas. */
function wireChartHover() {
  const canvas = $<HTMLCanvasElement>("chart");
  if (!canvas) return; // login page has no chart
  const plot = canvas.parentElement as HTMLElement;

  const bucketAt = (clientX: number): number | null => {
    if (!lastChart) return null;
    const rect = canvas.getBoundingClientRect();
    const labels = lastChart.buckets;
    const rel = clientX - rect.left;
    if (rel < -12 || rel > rect.width - 6 + 12) return null;
    const { slot } = barLayout(rect.width, labels.length);
    const i = Math.floor(rel / slot);
    return Math.min(labels.length - 1, Math.max(0, i));
  };

  const apply = (clientX: number) => {
    const b = bucketAt(clientX);
    selectedBucket = b;
    if (lastChart) renderChart(lastChart);
  };

  plot.addEventListener("mousemove", (e) => apply((e as MouseEvent).clientX));
  plot.addEventListener("mouseleave", () => {
    selectedBucket = null;
    if (lastChart) renderChart(lastChart);
  });
  plot.addEventListener("click", (e) => apply((e as MouseEvent).clientX));
  // touch support
  plot.addEventListener("touchstart", (e) => apply((e as TouchEvent).touches[0].clientX), {
    passive: true,
  });
}

function niceTicks(max: number): number[] {
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw || 1));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? mag * 10;
  const top = Math.ceil(max / step) * step;
  const out: number[] = [];
  for (let v = 0; v <= top + 1e-9; v += step) out.push(v);
  return out;
}

// ---------------------------------------------------------------- tables

type RecentResp = {
  rows: RecentRow[];
  hasMore: boolean;
};

type ProviderSplit = { provider: string; requests: number; tokens: number };

type VariantEntry = {
  name: string;
  providers: string[];
  provider: string | null;
  contextWindow: number | null;
  maxOutput: number | null;
  inputCost: number | null;
  outputCost: number | null;
  requests: number;
  tokens: number;
  outputTokPerSec: number | null;
};

type ModelEntry = {
  name: string;
  providers: string[];
  upstream: string | null;
  contextWindow: number | null;
  maxOutput: number | null;
  mode: string | null;
  vision: boolean;
  tools: boolean;
  reasoning: boolean;
  inputCost: number | null;
  outputCost: number | null;
  requests: number;
  tokens: number;
  outputTokPerSec: number | null;
  failures: number;
  logProviders: string[];
  logUpstreams: string[];
  /** In the log but no longer advertised. Only set when the catalog was fetched. */
  retired: boolean;
  /** Per-provider request split; set only when traffic spans 2+ providers. */
  split?: ProviderSplit[];
  /** Advertised variants (e.g. `model-flash-uncensored`) whose traffic logs
   *  under this model's group, folded in so totals stay graph-consistent. */
  variants?: VariantEntry[];
};

type ModelsResp = {
  days: number | "all";
  dbAvailable: boolean;
  /** false when the proxy URL is unset, the scheme is not http(s), or the fetch failed */
  proxyConfigured: boolean;
  models: ModelEntry[];
};

let modelsCache: ModelsResp | null = null;
let modelsSummaryCache: Summary | null = null;
let modelsRenderKey = "";

const PAGE_SIZE = 50;
/** Which request row is expanded (mobile accordion — one at a time). */
let expandedId: number | null = null;
const recentState: {
  rows: RecentRow[];
  hasMore: boolean;
  loadingMore: boolean;
  failuresOnly: boolean;
  /** how many tail rows arrived in the last append (entry animation) */
  appendCount: number;
  latency: LatencyResp | null;
} = { rows: [], hasMore: false, loadingMore: false, failuresOnly: false, appendCount: 0, latency: null };

function renderRecent() {
  const head = `<thead><tr>
    <th>Date</th><th>Model</th><th class="num">Tokens</th><th class="num">Duration</th>
  </tr></thead>`;
  const body = recentState.rows
    .map((r, i) => {
      const type = r.call_type === "acompletion" || r.call_type === "completion" ? "chat" : r.call_type ?? "–";
      const tokens = r.total_tokens ?? r.prompt_tokens + r.completion_tokens;
      const failed = r.status !== "success";
      const group = periodState.group === "provider" ? (r.provider ?? "unknown") : r.model;
      const isAppended =
        recentState.appendCount > 0 && i >= recentState.rows.length - recentState.appendCount;
      const rowCls = `rowmain${failed ? " failed" : ""} tappable${isAppended ? " rowin" : ""}`;
      // Clicking a row expands a detail card with the full record: type,
      // token split, upstream, client and, for failures, the error text.
      const detailRow =
        expandedId === r.id
          ? `<tr class="mobilerow"><td colspan="4">${detailCard(r, type, tokens, group)}</td></tr>`
          : "";
      return `<tr class="${rowCls}" data-row="${r.id}" tabindex="0" role="button" aria-expanded="${expandedId === r.id ? "true" : "false"}">
      <td class="mut">${fmtLogDate(r.ts)}</td>
      <td class="name"><span class="msw" style="background:${modelColor(r.model).line}"></span>${r.model ? esc(r.model) : `<span class="dim">unknown</span>`}${r.provider ? providerChip(r.provider) : ""}${failed ? `<span class="pill bad failpill">failed</span>` : ""}${r.vision ? `<span class="vision-icon" title="Used vision (image input)" aria-label="Used vision (image input)"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.06 12.35a1 1 0 0 1 0-.7C3.42 8.13 7.21 5 12 5s8.58 3.13 9.94 6.65a1 1 0 0 1 0 .7C20.58 15.87 16.79 19 12 19s-8.58-3.13-9.94-6.65Z"/><circle cx="12" cy="12" r="3"/></svg></span>` : ""}</td>
      <td class="num">${tokens ? fmtTokens(tokens) : "–"}</td>
      <td class="num">${latencyCell(r.duration_ms, recentState.latency, group)}</td>
    </tr>` + detailRow;
    })
    .join("");
  const emptyMsg = recentState.failuresOnly
    ? "No failed requests in the log. Everything succeeded."
    : "No requests logged yet. Traffic will show up here.";
  const foot =
    recentState.hasMore || recentState.loadingMore
      ? `<tfoot><tr><td colspan="4" class="loadmore"><button class="btn${recentState.loadingMore ? " loading" : ""}" id="loadmore"${recentState.loadingMore ? " disabled" : ""}>Load more</button></td></tr></tfoot>`
      : "";
  $("recent").innerHTML =
    head +
    `<tbody>${
      body || `<tr><td colspan="4" class="empty">${emptyMsg}</td></tr>`
    }</tbody>` +
    foot;
  recentState.appendCount = 0;
}

/** Friendly client name from the recorded user agent, falling back to the
 * UA product token when nothing better matches. */
const CLIENT_NAMES: { test: RegExp; name: string }[] = [
  { test: /^AsyncOpenAI\/Python|openai\/python/i, name: "OpenAI SDK (async)" },
  { test: /^OpenAI\/Python/i, name: "OpenAI SDK" },
  { test: /^Cursor/i, name: "Cursor" },
  { test: /aiohttp/i, name: "aiohttp client" },
  { test: /^curl/i, name: "curl" },
];
function clientName(ua: string | null): string {
  if (!ua) return "unknown client";
  const base = ua.split("(")[0].trim();
  const hit = CLIENT_NAMES.find((c) => c.test.test(base));
  return hit ? hit.name : base || "unknown client";
}

/** Full timestamp with seconds for the detail panel, e.g. "Oct 11, 06:02:14 AM". */
function fmtFullDate(iso: string): string {
  return new Date(iso).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });
}

function kv(label: string, value: string, cls = ""): string {
  return `<div class="d-kv"><span class="d-key">${label}</span><span class="d-val ${cls}">${value}</span></div>`;
}

/** Token row with a bar sized by its share of the request total. */
function tokenRow(label: string, n: number, total: number, cls: string): string {
  const pct = total > 0 ? (n / total) * 100 : 0;
  return `<div class="d-kv d-tok"><span class="d-key">${label}</span><span class="d-val">${n ? fmtTokens(n) : "–"}</span><span class="d-bar ${cls}">${n ? `<i style="width:${pct.toFixed(1)}%"></i>` : ""}</span></div>`;
}

/**
 * Where this request sits against its group's avg and p95: a track scaled
 * to the larger of p95 and this duration, with tick marks for avg and p95.
 */
function timingScale(ms: number, row: LatencyResp["rows"][number]): string {
  const max = Math.max(row.p95Ms, ms) * 1.08 || 1;
  const at = (v: number) => `${Math.min(100, (v / max) * 100).toFixed(1)}%`;
  return `<div class="d-scale" aria-hidden="true">
    <span class="d-scale-fill ${latencyTier(ms)}" style="width:${at(ms)}"></span>
    <span class="d-tick" style="left:${at(row.avgMs)}" title="avg ${fmtDur(row.avgMs)}"></span>
    <span class="d-tick p95" style="left:${at(row.p95Ms)}" title="p95 ${fmtDur(row.p95Ms)}"></span>
  </div>`;
}

/**
 * Detail panel for an expanded request row, grouped as routing / tokens /
 * timing with the calling client underneath. Failures lead with the error.
 */
function detailCard(r: RecentRow, type: string, tokens: number, group: string): string {
  const failed = r.status !== "success";

  const kind = [type, r.stream ? "streamed" : "not streamed", r.vision ? "vision" : null]
    .filter(Boolean)
    .join(" · ");
  const provider = r.provider
    ? `<span class="d-provider" style="--h:${providerHue(r.provider)}">${esc(r.provider)}</span>`
    : `<span class="dim">unknown</span>`;
  const routing = [
    kv("Model", `<span class="msw" style="background:${modelColor(r.model).line}"></span>${r.model ? esc(r.model) : `<span class="dim">unknown</span>`}`, "strong"),
    kv("Upstream", r.upstream_model ? esc(r.upstream_model) : `<span class="dim">–</span>`, "mono"),
    kv("Provider", provider),
    kv("Request", esc(kind)),
  ].join("");

  const tokenRows = [
    tokenRow("Input", r.prompt_tokens, tokens, "in"),
    tokenRow("Output", r.completion_tokens, tokens, "out"),
    kv("Total", tokens ? fmtTokens(tokens) : "–", "strong"),
    kv("Speed", requestSpeed(r, group)),
  ].join("");

  const stats = recentState.latency?.rows.find((s) => s.name === group);
  const ms = r.duration_ms;
  let timing = kv("Duration", fmtDur(ms), `strong ${latencyTier(ms)}`);
  if (ms != null && stats && stats.n > 1) {
    const ratio = ms / stats.avgMs;
    const verdict = ms > stats.p95Ms ? "lat-bad" : ratio > 1.15 ? "lat-slow" : "lat-good";
    timing +=
      kv("vs avg", `<span class="${verdict}">${ratio.toFixed(1)}×</span> <span class="dim">${fmtDur(stats.avgMs)} avg · ${fmtDur(stats.p95Ms)} p95</span>`) +
      timingScale(ms, stats);
  }
  timing += kv("Logged", fmtFullDate(r.ts));

  const meta = [r.user_agent, r.requester_ip].filter(Boolean).map((s) => esc(s as string)).join(" · ");
  const errText = r.error ?? "no error text recorded";
  return `<div class="detailcard">
    ${
      failed
        ? `<div class="d-error"><div class="d-errorhead"><span class="d-title">Error</span><button type="button" class="btn d-copy" data-copy="${esc(errText)}">Copy</button></div><pre class="errmsg">${esc(errText)}</pre></div>`
        : ""
    }
    <div class="d-groups">
      <section class="d-group"><h4 class="d-title">Routing</h4>${routing}</section>
      <section class="d-group"><h4 class="d-title">Tokens</h4>${tokenRows}</section>
      <section class="d-group"><h4 class="d-title">Timing</h4>${timing}</section>
    </div>
    <div class="d-client">
      <span class="d-title">Client</span>
      <span class="d-client-name">${esc(clientName(r.user_agent))}</span>
      ${meta ? `<span class="d-meta">${meta}</span>` : ""}
    </div>
  </div>`;
}

/** Output tokens per second. `–` when the request failed or has no duration. */
function fmtTokPerSec(n: number | null): string {
  if (n == null || !Number.isFinite(n)) return "–";
  return n >= 100 ? `${Math.round(n)} tok/s` : `${n.toFixed(1)} tok/s`;
}

/** This request's output rate, with the model's period rate beside it. */
function requestSpeed(r: RecentRow, group: string): string {
  const failed = r.status !== "success" || r.duration_ms == null || r.duration_ms <= 0;
  const rate = failed ? null : (r.completion_tokens / r.duration_ms!) * 1000;
  const model = modelsCache?.models.find((m) => m.name === group)?.outputTokPerSec;
  const usual = model != null ? ` <span class="dim">${fmtTokPerSec(model)} usual</span>` : "";
  return `${fmtTokPerSec(rate)}${usual}`;
}

/** USD per 1M tokens from LiteLLM's per-token rates. `–` when unpriced. */
function fmtPrice(costPerToken: number | null): string {
  return costPerToken == null ? "–" : `$${(costPerToken * 1_000_000).toFixed(2).replace(/\.00$/, "")}`;
}

const COPY_ICON = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>`;
const CHECK_ICON = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>`;

const CAP_ICONS: [boolean, string, string][] = [
  [true, "reasoning", `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v2M12 19v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M3 12h2M19 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4"/><rect x="9.5" y="9.5" width="5" height="5" rx="1"/></svg>`],
  [true, "tools", `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.7 6.3a4.5 4.5 0 0 0-6.09 5.9L3.3 17.5a2.1 2.1 0 0 0 3 3l5.3-5.31a4.5 4.5 0 0 0 5.9-6.09L14 12l-2-2z"/></svg>`],
  [true, "vision", `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.06 12.35a1 1 0 0 1 0-.7C3.42 8.13 7.21 5 12 5s8.58 3.13 9.94 6.65a1 1 0 0 1 0 .7C20.58 15.87 16.79 19 12 19s-8.58-3.13-9.94-6.65Z"/><circle cx="12" cy="12" r="3"/></svg>`],
];

/** Family grouping: model cards cluster under a family header derived from
 *  the leading slug of the name (glm-5.4 + glm-5.3 → GLM). Prefix rule, not
 *  a per-model map — new families (deepseek-*, qwen-*) group automatically;
 *  FAMILY_LABEL below only prettifies well-known slugs, everything else
 *  capitalizes.
 *  House rule (user, 2026-11-23): model families are ALWAYS grouped together
 *  on this page; keep alphabetical order WITHIN a family. */
const FAMILY_LABEL: Record<string, string> = {
  glm: "GLM",
  mistral: "Mistral",
  seedream: "Seedream",
};

function familyOf(name: string): string {
  const slug = (name.split("-")[0] || name).toLowerCase();
  return FAMILY_LABEL[slug] ?? slug.charAt(0).toUpperCase() + slug.slice(1);
}

/** First version-like run in a name as a comparable list: "x-5.4" ->
 *  [5,4], "x-5.3-flash" -> [5,3]. Names without digits sort oldest. */
function versionOf(name: string): number[] {
  const m = name.match(/\d+(?:\.\d+)*/);
  return m ? m[0].split(".").map(Number) : [];
}

/** Newest-first within a family (user, 2026-11-23): higher version wins
 *  ("x-5.4" above "x-5.3"); at equal version the bare model precedes
 *  its variants ("x-5.3" above "x-5.3-flash"), then alphabetical. */
function newerFirst(a: string, b: string): number {
  const va = versionOf(a);
  const vb = versionOf(b);
  for (let i = 0; i < Math.max(va.length, vb.length); i++) {
    const d = (vb[i] ?? 0) - (va[i] ?? 0);
    if (d) return d;
  }
  return a.split("-").length - b.split("-").length || a.localeCompare(b);
}

function renderModels(resp: ModelsResp) {
  const grid = $("modelsgrid");
  const sub = $("modelssub");
  if (!resp.dbAvailable) {
    grid.innerHTML = `<div class="models-none">usage.db not found. Model usage will appear once requests are logged.</div>`;
    if (sub) sub.textContent = "Specs from the gateway; usage for the current period.";
    return;
  }
  if (!resp.models.length) {
    grid.innerHTML = `<div class="models-none">${
      resp.proxyConfigured
        ? "No models advertised by the gateway."
        : "No requests in this period, and no gateway configured for the model list."
    }</div>`;
    return;
  }
  if (sub) {
    sub.textContent = resp.proxyConfigured
      ? "Every model on the gateway; all-time usage."
      : "All-time usage per model. Set LITELLM_DASH_PROXY_URL to list models that have not been called.";
  }
  // Display order: retired cards sink to the bottom; families keep their
  // alphabetical first-appearance order; within a family newest model first.
  const famOrder = new Map<string, number>();
  for (const m of resp.models) {
    const f = familyOf(m.name);
    if (!famOrder.has(f)) famOrder.set(f, famOrder.size);
  }
  const ordered = [...resp.models].sort(
    (a, b) =>
      (a.retired ? 1 : 0) - (b.retired ? 1 : 0) ||
      (famOrder.get(familyOf(a.name)) ?? 0) - (famOrder.get(familyOf(b.name)) ?? 0) ||
      newerFirst(a.name, b.name),
  );
  const counts = new Map<string, number>();
  for (const m of ordered) {
    const f = familyOf(m.name);
    counts.set(f, (counts.get(f) ?? 0) + 1);
  }
  let html = "";
  let fam: string | null = null;
  for (const m of ordered) {
    const f = familyOf(m.name);
    if (f !== fam) {
      fam = f;
      const n = counts.get(f) ?? 0;
      html += `<div class="famhead"><span class="famname">${f}</span><span class="famcount">${n} ${n === 1 ? "model" : "models"}</span></div>`;
    }
    html += modelCard(m, resp.days === "all");
  }
  grid.innerHTML = html;
}

/** Slim stacked bar (request share per provider) + counts legend, drawn only
 *  when a model's traffic spans 2+ providers. Colors are the stable provider
 *  palette, so segments match chips and chart series. A tiny sliver still
 *  renders (2px min) — the rare provider is exactly the point of the bar. */
function splitBar(split: ProviderSplit[] | undefined): string {
  if (!split || split.length < 2) return "";
  const total = split.reduce((s, p) => s + p.requests, 0) || 1;
  const segs = split
    .map((p) => {
      const pct = (p.requests / total) * 100;
      return `<i style="width:${pct.toFixed(2)}%;background:${providerColor(p.provider).line}" title="${esc(p.provider)}: ${p.requests.toLocaleString()} req · ${fmtTokens(p.tokens)} tok"></i>`;
    })
    .join("");
  const legend = split
    .map(
      (p) =>
        `<span title="${esc(p.provider)}: ${p.requests.toLocaleString()} req · ${fmtTokens(p.tokens)} tok"><i class="ld" style="background:${providerColor(p.provider).line}"></i>${esc(p.provider)} ${p.requests.toLocaleString()}</span>`,
    )
    .join("");
  return `<div class="msplit" role="img" aria-label="Requests by provider">${segs}</div><div class="msplit-legend">${legend}</div>`;
}

/** Folded variant strips: identity + catalog facts on the left, a compact
 *  stats grid on the right — the parent card's anatomy at a smaller scale,
 *  so the variant fills the card instead of leaving the stats column empty. */
function variantRows(variants: VariantEntry[] | undefined, allTime: boolean): string {
  if (!variants?.length) return "";
  const speedLabel = allTime ? "Speed · 7d" : "Speed";
  return `<div class="mvariants">${variants
    .map((v) => {
      const meta = [
        v.contextWindow ? `${fmtTokens(v.contextWindow)} ctx` : "",
        v.inputCost != null || v.outputCost != null ? `${fmtPrice(v.inputCost)} in · ${fmtPrice(v.outputCost)} out` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      const copy = `<button type="button" class="mcopy" data-copy="${esc(v.name)}" title="Copy model name" aria-label="Copy ${esc(v.name)}">${COPY_ICON}</button>`;
      const dash = `<span class="dim">–</span>`;
      return `<div class="mvariant">
        <div class="mvident">
          <div class="mv-head"><span class="mv-name">${esc(v.name)}</span>${copy}</div>
          <div class="mv-meta">${v.provider ? providerChip(v.provider) : ""}<span>${meta}</span></div>
        </div>
        <div class="mvstats">
          <div class="mvstat"><span class="mlab">Requests</span><span class="mval">${v.requests ? v.requests.toLocaleString() : dash}</span></div>
          <div class="mvstat"><span class="mlab">Tokens</span><span class="mval">${v.tokens ? fmtTokens(v.tokens) : dash}</span></div>
          <div class="mvstat"><span class="mlab">${speedLabel}</span><span class="mval">${v.outputTokPerSec != null ? fmtTokPerSec(v.outputTokPerSec) : dash}</span></div>
        </div>
      </div>`;
    })
    .join("")}</div>`;
}

/** A chunky panel per model: identity on the left, labelled stats on the right. */
function modelCard(m: ModelEntry, allTime: boolean): string {
  const speedLabel = allTime ? "Speed · 7d" : "Speed";
  const providers = m.providers.length ? m.providers : m.logProviders;
  const upstreams = m.upstream ? [m.upstream] : m.logUpstreams;
  const caps = CAP_ICONS.filter(([, key]) => (key === "reasoning" ? m.reasoning : key === "tools" ? m.tools : m.vision))
    .map(([, key, svg]) => `<span class="mcap" title="${key}">${svg}</span>`)
    .join("");
  const copy = m.retired
    ? `<span class="mremoved" title="No longer advertised by the gateway">removed</span>`
    : `<button type="button" class="mcopy" data-copy="${esc(m.name)}" title="Copy model name" aria-label="Copy ${esc(m.name)}">${COPY_ICON}</button>`;
  const dash = `<span class="dim">–</span>`;
  const stat = (label: string, value: string, cls = "") =>
    `<div class="mstat${cls ? ` ${cls}` : ""}"><span class="mlab">${label}</span><span class="mval">${value}</span></div>`;
  /** Failed requests as a color-coded share of traffic: green clean,
   *  amber from 1%, red from 5%. The tooltip carries the raw counts. */
  const failStat = () => {
    if (!m.requests) return stat("Failed", dash);
    const pct = (m.failures / m.requests) * 100;
    const cls = pct >= 5 ? "bad" : pct >= 1 ? "warn" : "ok";
    return stat("Failed", `<span title="${m.failures} failed of ${m.requests} requests">${pct.toFixed(1)}%</span>`, cls);
  };
  const price =
    m.inputCost != null || m.outputCost != null
      ? `<span class="mprice">${fmtPrice(m.inputCost)} in · ${fmtPrice(m.outputCost)} out</span>`
      : "";
  return `<article class="modelrow${m.retired ? " retired" : ""}">
    <div class="mident">
      <div class="mhead">
        <span class="mname">${esc(m.name)}</span>
        ${caps ? `<span class="mcaps">${caps}</span>` : ""}
        ${copy}
      </div>
      ${providers.length ? `<div class="mchips">${providers.map(providerChip).join("")}</div>` : ""}
      ${upstreams.length ? `<div class="mup">${upstreams.map((u) => `<span>${esc(u)}</span>`).join("")}</div>` : ""}
      ${price}
      ${splitBar(m.split)}
    </div>
    <div class="mstats">
      ${stat("Requests", m.requests ? m.requests.toLocaleString() : dash)}
      ${stat("Tokens", m.tokens ? fmtTokens(m.tokens) : dash)}
      ${stat(speedLabel, m.outputTokPerSec != null ? fmtTokPerSec(m.outputTokPerSec) : dash)}
      ${failStat()}
      ${stat("Context", m.contextWindow ? fmtTokens(m.contextWindow) : dash)}
      ${stat("Max out", m.maxOutput ? fmtTokens(m.maxOutput) : dash)}
    </div>
    ${variantRows(m.variants, allTime)}
  </article>`;
}

const modelsGrid = $("modelsgrid");
if (modelsGrid) {
  modelsGrid.addEventListener("click", (e) => {
    const copy = (e.target as HTMLElement).closest<HTMLElement>(".mcopy");
    if (copy) copySnippet(copy);
  });
}

/** The models page is all-time: lifetime totals per model, with tok/s kept
 *  on a recent window server-side and the stat cards switched to lifetime.
 *  A cached payload paints instantly, but a fresh fetch ALWAYS follows — the
 *  cards must overwrite whatever period the usage view last rendered, and
 *  the model stats must not go stale between visits. */
async function refreshModels() {
  if (modelsCache) renderModels(modelsCache);
  else $("modelsgrid").innerHTML = `<div class="models-none skelbar">…</div>`;
  if (modelsSummaryCache) renderCards(modelsSummaryCache);
  const [resp, s] = await Promise.all([
    getJson<ModelsResp>("/api/models?days=all"),
    getJson<Summary>("/api/summary?days=all"),
  ]);
  if (s) {
    modelsSummaryCache = s;
    renderCards(s);
    $("updated").textContent = s.dbAvailable
      ? `Updated ${new Date().toLocaleTimeString("en-GB", { hour12: false })}`
      : "usage.db not found. Waiting for the first logged request.";
    setStatus(s.dbAvailable ? "live" : "nodb");
  }
  if (!resp) {
    if (!modelsCache) {
      $("modelsgrid").innerHTML = `<div class="models-none">Failed to load models. Is the API reachable?</div>`;
    }
    return;
  }
  modelsCache = resp;
  // Skip the DOM rebuild when nothing changed — the poll reuses this path.
  const key = JSON.stringify(resp.models);
  if (key !== modelsRenderKey) {
    modelsRenderKey = key;
    renderModels(resp);
  }
}

/** Append the next PAGE_SIZE older requests below what's already shown. */
async function loadMore() {
  if (recentState.loadingMore || !recentState.hasMore) return;
  const lastId = recentState.rows[recentState.rows.length - 1]?.id;
  if (lastId == null) return;
  recentState.loadingMore = true;
  renderRecent();
  const resp = await getJson<RecentResp>(recentUrl(PAGE_SIZE, lastId));
  if (resp) {
    recentState.appendCount = resp.rows.length; // mark new rows for entry animation
    recentState.rows = [...recentState.rows, ...resp.rows];
    recentState.hasMore = resp.hasMore;
  }
  recentState.loadingMore = false;
  renderRecent();
  updateRowCount();
}

/** The CSV export mirrors what the log table shows: the active period and,
 * when the Failures filter is on, only failed rows. */
function updateExportHref(days: number): void {
  const params = new URLSearchParams({ days: String(days) });
  if (recentState.failuresOnly) params.set("status", "failure");
  $("export").setAttribute("href", `/api/export.csv?${params}`);
}


/** Build a /api/recent URL honouring the current failures filter. */
function recentUrl(limit: number, beforeId?: number): string {
  const p = new URLSearchParams({ limit: String(limit) });
  if (beforeId != null) p.set("before_id", String(beforeId));
  if (recentState.failuresOnly) p.set("status", "failure");
  return `/api/recent?${p}`;
}

/** Switch between all-requests and failures-only views. */
function setFailuresOnly(on: boolean) {
  if (recentState.failuresOnly === on) return;
  recentState.failuresOnly = on;
  expandedId = null;
  document.querySelectorAll("#logfilter button").forEach((b) => {
    b.classList.toggle("active", (b as HTMLElement).dataset.filter === (on ? "failures" : "all"));
  });
  updateExportHref(periodState.days);
  refreshLog();
}

async function refreshLog() {
  const resp = await getJson<RecentResp>(recentUrl(PAGE_SIZE));
  if (!resp) return;
  recentState.rows = resp.rows;
  recentState.hasMore = resp.hasMore;
  renderRecent();
  updateRowCount();
}

/**
 * Fold a fresh page-1 fetch into the loaded log: prepend rows newer than what
 * we have (a poll caught new requests), replace wholesale if the log was
 * reset or pruned out from under us. Rows the user loaded stay put.
 */
function mergeRecent(fresh: RecentResp) {
  const maxId = recentState.rows[0]?.id ?? 0;
  if (maxId === 0 || fresh.rows.length === 0 || (fresh.rows[0]?.id ?? 0) < maxId) {
    recentState.rows = fresh.rows;
    recentState.hasMore = fresh.hasMore;
    renderRecent();
    updateRowCount();
    return;
  }
  const newer = fresh.rows.filter((r) => r.id > maxId);
  const changed = newer.length > 0 || (!fresh.hasMore && recentState.hasMore);
  if (newer.length) recentState.rows = [...newer, ...recentState.rows];
  if (!fresh.hasMore) recentState.hasMore = false;
  if (changed) {
    renderRecent();
    updateRowCount();
  }
}

/** Row counter + back-to-top under the log. Plain info, not an action:
 * the count says what's loaded (grows as "Load more" pages in), and the link
 * only appears once the newest row has scrolled out of view. */
function updateRowCount() {
  const foot = $("logfoot");
  if (!foot) return;
  const n = recentState.rows.length;
  const hasLoadedRows = n > 0;
  foot.hidden = !hasLoadedRows && !recentState.hasMore;
  const count = $("rowcount");
  if (count) {
    count.textContent = `${n.toLocaleString()} request${n === 1 ? "" : "s"} shown · newest on top`;
  }
}

/** Smooth-scroll back to the very top of the page. */
function scrollToPageTop(): void {
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function wireTableScroll() {
  const foot = $("logfoot");
  if (!foot) return;
  $("backtotop")?.addEventListener("click", scrollToPageTop);
  const wrap = $<HTMLElement>("tablewrap");
  if (wrap) {
    wrap.addEventListener("scroll", updateRowCount);
  }
  window.addEventListener("scroll", () => {
    // Newest row lives at the top of the table; hide the link when in view.
    const top = $<HTMLElement>("tablewrap");
    if (top) {
      const rect = top.getBoundingClientRect();
      const back = $("backtotop");
      if (back) back.hidden = rect.top > -40;
    }
  });
  updateRowCount();
}

// ---------------------------------------------------------------- refresh

let activeView: "usage" | "models" = "usage";

function setView(view: "usage" | "models") {
  activeView = view;
  document.querySelectorAll("#viewtoggle button").forEach((b) => {
    b.classList.toggle("active", (b as HTMLElement).dataset.view === view);
  });
  const usage = $<HTMLElement>("usageview");
  const models = $<HTMLElement>("modelsview");
  const reveal = (el: HTMLElement | null) => {
    if (!el) return;
    el.hidden = false;
    el.classList.remove("viewin");
    void el.offsetWidth; // reflow so the entrance animation replays
    el.classList.add("viewin");
  };
  if (view === "usage") reveal(usage);
  else if (usage) usage.hidden = true;
  if (view === "models") reveal(models);
  else if (models) models.hidden = true;
  // the models page is all-time — no date filter there
  const periods = $<HTMLElement>("periods");
  const alltime = $<HTMLElement>("alltime");
  if (periods) periods.hidden = view !== "usage";
  if (alltime) alltime.hidden = view !== "models";
  if (view === "models") void refreshModels();
  else void refresh(); // put the period cards back without waiting for the poll
}

document.querySelectorAll("#viewtoggle button").forEach((b) =>
  b.addEventListener("click", () => setView((b as HTMLElement).dataset.view as "usage" | "models")),
);

async function refresh() {
  const days = periodState.days;
  if (activeView === "models") {
    void refreshModels();
    $("updated").textContent = "";
    return;
  }
  const chartCard = document.querySelector<HTMLElement>(".chartcard");
  if (chartCard && !lastChart) chartCard.classList.add("skel");
  const [s, c, lat, r] = await Promise.all([
    getJson<Summary>(`/api/summary?days=${days}`),
    getJson<ChartResp>(`/api/chart?days=${days}&group=${periodState.group}`),
    getJson<LatencyResp>(`/api/latency?days=${days}&group=${periodState.group}`),
    getJson<RecentResp>(recentUrl(PAGE_SIZE)),
    ensurePalette(), // in the same batch so the first render is already stable
  ]);
  if (s) renderCards(s);
  if (c) {
    renderChart(c);
    chartCard?.classList.remove("skel");
  }
  if (r) mergeRecent(r);
  // latency feeds the duration hovers — store it, then make sure any
  // already-rendered rows pick it up
  if (lat) {
    const firstLatency = recentState.latency == null;
    recentState.latency = lat;
    if (firstLatency) renderRecent();
  }
  updateExportHref(days);
  $("updated").textContent = !s
    ? "API unreachable"
    : s.dbAvailable
      ? `Updated ${new Date().toLocaleTimeString("en-GB", { hour12: false })}`
      : "usage.db not found. Waiting for the first logged request.";
  setStatus(!s ? "down" : s.dbAvailable ? "live" : "nodb");
}

function setDays(days: number) {
  periodState.days = days;
  selectedBucket = null; // new window — hide tooltip until re-selected
  document.querySelectorAll("#periods button").forEach((b) => {
    b.classList.toggle("active", Number((b as HTMLElement).dataset.days) === days);
  });
  refresh();
}

function setGroupUI(group: "model" | "provider") {
  const groupDD = $("groupdd");
  const groupMenu = $("groupdd-menu");
  if (!groupDD || !groupMenu) return;
  $("groupdd-value").textContent = group === "provider" ? "Provider" : "Model";
  groupMenu.querySelectorAll("button").forEach((b) => {
    const on = (b as HTMLElement).dataset.group === group;
    b.classList.toggle("active", on);
    b.setAttribute("aria-selected", String(on));
  });
}

function setGroupDropdownOpen(open: boolean) {
  const groupDD = $("groupdd");
  const groupMenu = $("groupdd-menu");
  const groupby = $("groupby");
  if (!groupDD || !groupMenu) return;
  groupMenu.hidden = !open;
  groupDD.setAttribute("aria-expanded", String(open));
  groupby?.classList.toggle("open", open);
}

function setGroup(group: "model" | "provider") {
  if (periodState.group === group) return;
  periodState.group = group;
  setGroupUI(group);
  selectedBucket = null; // different series — hide tooltip until re-selected
  refresh();
}

document.querySelectorAll("#periods button").forEach((b) =>
  b.addEventListener("click", () => setDays(Number((b as HTMLElement).dataset.days))),
);

// metric toggle: Tokens (default) / Requests — repaints chart + tooltip live
document.querySelectorAll("#metric button").forEach((b) =>
  b.addEventListener("click", () => {
    chartMetric = (b as HTMLElement).dataset.metric === "requests" ? "requests" : "tokens";
    try {
      localStorage.setItem("dash.chartMetric", chartMetric);
    } catch {
      /* storage unavailable (private mode) — toggle just won't persist */
    }
    applyMetricButtons();
    if (lastChart) renderChart(lastChart);
  }),
);
applyMetricButtons();
const groupDD = $("groupdd");
const groupMenu = $("groupdd-menu");
if (groupDD && groupMenu) {
  groupDD.addEventListener("click", (e) => {
    e.stopPropagation();
    setGroupDropdownOpen(groupMenu.hidden);
  });
  groupMenu.querySelectorAll("button").forEach((b) =>
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      setGroupDropdownOpen(false);
      setGroup((b as HTMLElement).dataset.group as "model" | "provider");
    }),
  );
  document.addEventListener("click", (e) => {
    if (!(e.target as HTMLElement).closest("#groupby")) {
      setGroupDropdownOpen(false);
    }
  });
  document.addEventListener("keydown", (e) => {
    if ((e as KeyboardEvent).key === "Escape") {
      setGroupDropdownOpen(false);
    }
  });
}
window.addEventListener("resize", () => lastChart && renderChart(lastChart));
wireChartHover();
wireTableScroll();
/** Expand the row under `target` (accordion: opening one closes the other).
 * Returns false when the target isn't inside a request row. */
function toggleRow(target: HTMLElement): boolean {
  const el = target.closest<HTMLElement>("tr.rowmain.tappable");
  if (!el) return false;
  const id = Number(el.dataset.row);
  expandedId = expandedId === id ? null : id;
  renderRecent();
  return true;
}

// Delegated: the table body is re-rendered on every update.
const recentTable = $("recent");
if (recentTable) {
  recentTable.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    const copy = t.closest<HTMLElement>(".d-copy");
    if (copy) {
      copySnippet(copy);
      e.stopPropagation();
      return;
    }
    if (t.closest("#loadmore")) return void loadMore();
    toggleRow(t);
  });
  recentTable.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    if ((e.target as HTMLElement).closest(".d-copy")) return;
    if (toggleRow(e.target as HTMLElement)) e.preventDefault();
  });
}

/** Copy the error text from a detail-panel button; keeps working on plain-HTTP
 * LAN deployments where navigator.clipboard is unavailable (insecure origin). */
function copySnippet(btn: HTMLElement): void {
  const text = btn.dataset.copy ?? "";
  const icon = btn.classList.contains("mcopy");
  const done = () => {
    btn.classList.add("copied");
    if (icon) btn.innerHTML = CHECK_ICON;
    else btn.textContent = "Copied";
    setTimeout(() => {
      btn.classList.remove("copied");
      if (icon) btn.innerHTML = COPY_ICON;
      else btn.textContent = "Copy";
    }, 1500);
  };
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text).then(done, () => fallbackCopy(text, done));
  } else {
    fallbackCopy(text, done);
  }
}

function fallbackCopy(text: string, done: () => void): void {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.append(ta);
  ta.select();
  try {
    document.execCommand("copy");
    done();
  } catch {
    /* not copyable in this browser; leave the button as-is */
  }
  ta.remove();
}
document.querySelectorAll("#logfilter button").forEach((b) =>
  b.addEventListener("click", () =>
    setFailuresOnly((b as HTMLElement).dataset.filter === "failures"),
  ),
);

// ------------------------------------------------------- login / logout

const LOGIN_ERRORS: Record<number, string> = {
  401: "Invalid username or password.",
  429: "Too many attempts. Try again in 15 minutes.",
};

/** Submit the login form with fetch so errors render inline instead of as
 * raw JSON (the form still works natively without JS). */
function wireLoginForm(form: HTMLFormElement | null) {
  if (!form) return;
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = $("loginmsg");
    msg.textContent = "";
    const body = new URLSearchParams(new FormData(form) as unknown as Record<string, string>);
    const r = await fetch("/api/login", { method: "POST", body }).catch(() => null);
    if (r?.ok) return location.assign("/");
    msg.textContent = (r && LOGIN_ERRORS[r.status]) ?? "Sign-in failed. Try again shortly.";
  });
}

function wireLogout(mode: string) {
  const btn = $<HTMLButtonElement>("logoutbtn");
  if (!btn) return;
  // Open/token mode has no browser session to end; the dashboard is either
  // public or the token lives in scripts — hide the control entirely.
  btn.hidden = mode !== "login";
  if (mode !== "login") return;
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    btn.textContent = "Signing out…";
    // Best-effort: even if the request fails, drop the user on the login page
    // where a stale cookie shows them as signed out anyway.
    await fetch("/api/logout", { method: "POST" }).catch(() => null);
    location.assign("/login");
  });
}

// ---------------------------------------------------------------- boot

/** Shimmer placeholders for the stat cards and log table until the first
 * fetch resolves. */
function showSkeletons() {
  $("cards").innerHTML = Array.from(
    { length: 4 },
    () => `<div class="card statcard skel"><div class="label skelbar"></div><div class="value skelbar wide"></div></div>`,
  ).join("");
  const cells = `<td class="mut"><div class="skelbar"></div></td>${`<td><div class="skelbar"></div></td>`.repeat(3)}`;
  $("recent").innerHTML = `<tbody>${`<tr class="skelrow">${cells}</tr>`.repeat(6)}</tbody>`;
}

/**
 * Both pages share this script. One probe of /api/session decides where the
 * visitor belongs: signed in on /login goes to the dashboard, signed out on
 * / goes to /login. Polling only starts once the dashboard is shown.
 */
async function boot() {
  const onLogin = location.pathname === "/login";
  const r = await fetch("/api/session", { cache: "no-store" }).catch(() => null);
  const session = r?.ok ? ((await r.json()) as { authenticated: boolean; mode: string }) : null;
  if (!session) {
    if (onLogin) wireLoginForm($<HTMLFormElement>("loginform"));
    else location.replace("/login");
    return;
  }
  if (onLogin) return location.replace("/");
  $("dashboard").hidden = false;
  showSkeletons();
  wireLogout(session.mode);
  await refresh();
  startPolling();
}

boot();

