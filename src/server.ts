/**
 * HTTP layer: builds the Bun.serve options from a Config. Reads no globals,
 * so tests can create isolated servers with any configuration.
 */
import type { BunRequest, Server } from "bun";
import dashboardPage from "./web/index.html";
import loginPage from "./web/login.html";
import { createSessionToken, deriveKey, RateLimiter, safeEqual, verifySessionToken } from "./auth";
import { authMode, type Config } from "./config";
import { makeModelInfoFetcher, type ModelInfo, type ModelInfoFetcher } from "./modelinfo";
import * as q from "./db";

type ProviderSplit = { provider: string; requests: number; tokens: number };

/** An advertised variant folded into its parent class card: its own catalog
 *  facts (copyable id, ctx, pricing) plus the usage its upstream served
 *  under the parent's group. */
type VariantCard = ModelInfo & {
  provider: string | null;
  requests: number;
  tokens: number;
  failures: number;
  outputTokPerSec: number | null;
};

type ModelCard = ModelInfo &
  q.ModelUsage & {
    retired: boolean;
    /** Per-provider request split of this group's traffic; set only when it
     *  spans 2+ providers (a single provider needs no bar). */
    split?: ProviderSplit[];
    /** Advertised variants whose traffic logs under this group's name. */
    variants?: VariantCard[];
  };

const NO_USAGE: q.ModelUsage = {
  requests: 0,
  tokens: 0,
  outputTokPerSec: null,
  failures: 0,
  logProviders: [],
  logUpstreams: [],
};

/** Merges the advertised model list with per-model usage over the window.
 * Advertised-but-never-called models get zero usage. A name only in the log
 * is retired when the catalog was fetched — it left the gateway, so it must
 * not be offered as a copyable client id. With no catalog, it is just usage.
 * On the all-time view, tok/s stays windowed (last 7 days) — a lifetime
 * average would blend in a model's entire history. */
async function buildModelsPayload(db: q.UsageDb, modelInfo: ModelInfoFetcher, days: q.DaysOrAll) {
  const [info, usage, recent, ups, upsRecent] = await Promise.all([
    modelInfo().catch(() => ({ configured: false, models: [] as ModelInfo[] })),
    Promise.resolve(q.modelUsage(db, days)),
    days === "all" ? Promise.resolve(q.modelUsage(db, 7)) : Promise.resolve(null),
    Promise.resolve(q.modelUpstreams(db, days)),
    days === "all" ? Promise.resolve(q.modelUpstreams(db, 7)) : Promise.resolve(null),
  ]);
  if (recent) {
    for (const [name, u] of recent) {
      const cur = usage.get(name);
      if (cur) usage.set(name, { ...cur, outputTokPerSec: u.outputTokPerSec });
    }
  }
  const models: ModelCard[] = [];
  const seen = new Set<string>();
  for (const m of info.models) {
    seen.add(m.name);
    models.push({ ...m, ...(usage.get(m.name) ?? NO_USAGE), retired: false });
  }
  for (const [name, u] of usage) {
    if (!seen.has(name)) models.push({ ...blankModel(name), ...u, retired: info.configured });
  }
  foldVariants(models, info.models, usage, ups, upsRecent);
  attachSplits(models, ups);
  models.sort(byName);
  return { days, dbAvailable: db.available, proxyConfigured: info.configured, models };
}

/** Model name a full upstream string points at — "openai/x" -> "x". */
function suffixName(upstream: string | null): string | null {
  if (!upstream) return null;
  const i = upstream.lastIndexOf("/");
  return i >= 0 ? upstream.slice(i + 1) : upstream;
}

/** Suffixes that mark a deployment FLAVOR of the same underlying model —
 *  these aliases fold into their parent card — as opposed to a distinct
 *  model generation. Generation words (flash, mini, pro, turbo, thinking,
 *  ...) are deliberately absent: glm-5.3-flash must stay its own card next
 *  to glm-5.3. Built-in, so other gateways group automatically without
 *  configuring anything. */
const FLAVOR_SUFFIXES = new Set(["uncensored", "ablated", "nsfw", "safe", "vibe", "free"]);

/** How a detected variant relates to its parent: ownRows = it logs under its
 *  own alias; sameUpstream = its upstream model matches the parent's (signal
 *  2) — the same model behind two pipelines, merged fully rather than shown
 *  as a separate variant line. */
type VariantClaim = { parent: string; ownRows: boolean; sameUpstream: boolean };

/** Detects variant models and how they relate to their parent class — shared
 *  by the models page and the chart's model-group merge. Three signals, most
 *  to least direct:
 *  1. Alias evidence — the variant never logs its own model_group and its
 *     name appears as the upstream suffix of exactly one other group's rows
 *     (e.g. glm-5.3-flash traffic routed to openai/glm-5.3-flash-uncensored).
 *  2. Same upstream — the variant logs its own group but its upstream-suffix
 *     set overlaps an advertised prefix-parent's (glm-5.3-vibe and glm-5.3
 *     are both served by zai-glm-5-3): one model, two pipelines.
 *  3. Flavor vocabulary — a called, advertised `<parent>-<flavor>` alias
 *     whose suffix is a known deployment-flavor word.
 *  Signals 2/3 require the variant to have logged traffic (never-called
 *  models stay visible with zero stats) and the parent to be advertised. */
function variantClaims(
  catalog: ModelInfo[],
  usage: Map<string, q.ModelUsage>,
  ups: q.UpstreamUsage[],
): Map<string, VariantClaim> {
  const catalogByName = new Map(catalog.map((m) => [m.name, m]));
  const claims = new Map<string, VariantClaim>();

  // (1) upstream-suffix evidence
  for (const row of ups) {
    const variant = suffixName(row.upstreamModel);
    if (!variant || variant === row.group) continue;
    if (usage.has(variant) || !catalogByName.has(variant)) continue;
    const prev = claims.get(variant);
    if (!prev) claims.set(variant, { parent: row.group, ownRows: false, sameUpstream: false });
    else if (prev.parent !== row.group) claims.delete(variant); // ambiguous → standalone
  }

  // Upstream-suffix set per logged group, for the sibling rule.
  const suffixes = new Map<string, Set<string>>();
  for (const r of ups) {
    const s = suffixName(r.upstreamModel);
    if (!s) continue;
    let set = suffixes.get(r.group);
    if (!set) suffixes.set(r.group, (set = new Set()));
    set.add(s);
  }

  // (2) same-upstream sibling, (3) flavor vocabulary
  for (const [name, u] of usage) {
    if (u.requests <= 0 || claims.has(name) || !catalogByName.has(name)) continue;
    // advertised parents whose name is a dash-boundary prefix, most specific first
    const candidates = catalog
      .filter((c) => c.name !== name && name.startsWith(c.name + "-"))
      .sort((a, b) => b.name.length - a.name.length);
    if (!candidates.length) continue;
    const own = suffixes.get(name);
    let parent = own ? (candidates.find((c) => [...(suffixes.get(c.name) ?? [])].some((s) => own.has(s)))?.name ?? null) : null;
    const sameUpstream = parent != null;
    if (!parent) {
      const flavor = name.slice(name.lastIndexOf("-") + 1).toLowerCase();
      if (FLAVOR_SUFFIXES.has(flavor)) parent = candidates[0].name;
    }
    if (parent) claims.set(name, { parent, ownRows: true, sameUpstream });
  }
  return claims;
}

/** Re-key merged chart rows by bucket+name, summing tokens/requests. */
function mergeChartRows<R extends { b: string; name: string; tokens: number; requests: number; isImage: boolean }>(
  rows: R[],
  merges: Map<string, string>,
): R[] {
  if (!merges.size) return rows;
  const out: R[] = [];
  const index = new Map<string, R>();
  for (const r of rows) {
    const name = merges.get(r.name) ?? r.name;
    const key = `${r.b}\u0000${name}`;
    const hit = index.get(key);
    if (hit) {
      hit.tokens += r.tokens;
      hit.requests += r.requests;
      hit.isImage = hit.isImage || r.isImage;
    } else {
      const copy = { ...r, name };
      index.set(key, copy);
      out.push(copy);
    }
  }
  return out;
}

/** Applies the detected variant claims to the model cards. Same-upstream
 *  flavors (one model, two pipelines) merge INTO the parent — topline
 *  totals, speed, provider chips and the provider split all combine, and no
 *  variant strip remains, because the split bar already shows where each
 *  request was served. Other variants (different upstream weights, or
 *  vocabulary-only matches) keep the strip treatment: the parent card keeps
 *  its own totals and gains a compact variant line with the flavor's
 *  catalog facts and stats. The standalone card disappears either way. */
function foldVariants(
  models: ModelCard[],
  catalog: ModelInfo[],
  usage: Map<string, q.ModelUsage>,
  ups: q.UpstreamUsage[],
  upsRecent: q.UpstreamUsage[] | null,
): void {
  const catalogByName = new Map(catalog.map((m) => [m.name, m]));
  const claims = variantClaims(catalog, usage, ups);
  const speedRows = upsRecent ?? ups;
  for (const [variant, claim] of claims) {
    const card = models.find((m) => m.name === claim.parent);
    const catalogEntry = catalogByName.get(variant);
    if (!card || !catalogEntry) continue;
    if (claim.ownRows && claim.sameUpstream) {
      const vu = usage.get(variant) ?? NO_USAGE;
      if (!vu.requests) continue;
      card.requests += vu.requests;
      card.tokens += vu.tokens;
      card.failures += vu.failures;
      const speedRowsFor = speedRows.filter((r) => r.group === claim.parent || r.group === variant);
      const outTok = speedRowsFor.reduce((s, r) => s + r.outTokens, 0);
      const outMs = speedRowsFor.reduce((s, r) => s + r.outMs, 0);
      if (outMs > 0) card.outputTokPerSec = (outTok / outMs) * 1000;
      card.logProviders = [...new Set([...card.logProviders, ...vu.logProviders])].sort();
      card.logUpstreams = [...new Set([...card.logUpstreams, ...vu.logUpstreams])].sort();
      card.providers = [...new Set([...card.providers, ...catalogEntry.providers])];
      // re-label the flavor's rows so the provider split bar merges too
      for (const r of ups) if (r.group === variant) r.group = claim.parent;
    } else {
      const rows = claim.ownRows
        ? ups.filter((r) => r.group === variant)
        : ups.filter((r) => r.group === claim.parent && suffixName(r.upstreamModel) === variant);
      if (!rows.length) continue;
      const speedRowsFor = claim.ownRows
        ? speedRows.filter((r) => r.group === variant)
        : speedRows.filter((r) => r.group === claim.parent && suffixName(r.upstreamModel) === variant);
      const sum = (pick: (r: q.UpstreamUsage) => number) => rows.reduce((s, r) => s + pick(r), 0);
      const outTok = speedRowsFor.reduce((s, r) => s + r.outTokens, 0);
      const outMs = speedRowsFor.reduce((s, r) => s + r.outMs, 0);
      const top = [...rows].sort((a, b) => b.requests - a.requests)[0];
      const variantCard: VariantCard = {
        ...catalogEntry,
        provider: top?.provider ?? catalogEntry.providers[0] ?? null,
        requests: sum((r) => r.requests),
        tokens: sum((r) => r.tokens),
        failures: sum((r) => r.failures),
        outputTokPerSec: outMs > 0 ? (outTok / outMs) * 1000 : null,
      };
      card.variants = [...(card.variants ?? []), variantCard].sort((a, b) => a.name.localeCompare(b.name));
    }
    const idx = models.findIndex((m) => m.name === variant);
    if (idx >= 0) models.splice(idx, 1);
  }
}

/** Attaches each card's per-provider request split, biggest first. */
function attachSplits(models: ModelCard[], ups: q.UpstreamUsage[]): void {
  const byGroup = new Map<string, Map<string, ProviderSplit>>();
  for (const r of ups) {
    if (!r.provider) continue;
    let agg = byGroup.get(r.group);
    if (!agg) byGroup.set(r.group, (agg = new Map()));
    const cur = agg.get(r.provider) ?? { provider: r.provider, requests: 0, tokens: 0 };
    cur.requests += r.requests;
    cur.tokens += r.tokens;
    agg.set(r.provider, cur);
  }
  for (const m of models) {
    const agg = byGroup.get(m.name);
    if (!agg) continue;
    const split = [...agg.values()].sort((a, b) => b.requests - a.requests);
    if (split.length >= 2) m.split = split;
  }
}

/** Alphabetical by name; retired models (in the log, gone from the gateway)
 * group last, still in name order. */
function byName(a: ModelCard, b: ModelCard): number {
  return (
    (a.retired ? 1 : 0) - (b.retired ? 1 : 0) ||
    a.name.localeCompare(b.name)
  );
}

function blankModel(name: string): ModelInfo {
  return {
    name,
    providers: [],
    upstream: null,
    contextWindow: null,
    maxOutput: null,
    mode: null,
    vision: false,
    tools: false,
    reasoning: false,
    inputCost: null,
    outputCost: null,
  };
}

const SESSION_COOKIE = "dash_session";
const BROWSER_SESSION_MS = 12 * 3_600_000;
/** Login bodies are a few form fields; anything larger is rejected unread. */
const MAX_LOGIN_BODY = 8 * 1024;

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
};

/**
 * Anonymous static brand assets: favicon, home-screen icon, link-unfurl card
 * and the web manifest. They carry no data and must be reachable signed-out
 * — browser tabs fetch them before any login, and link unfurlers never have
 * a session. Files live in src/web/assets/ (see scripts/brand-assets.py for
 * the raster ones) and rsync to the deploy dir with the rest of the source.
 */
const STATIC_ASSETS: Record<
  string,
  { file: string; type: string; cache: "static" | "manifest" }
> = {
  "/favicon.svg": { file: "favicon.svg", type: "image/svg+xml", cache: "static" },
  "/apple-touch-icon.png": { file: "apple-touch-icon.png", type: "image/png", cache: "static" },
  "/og.png": { file: "og.png", type: "image/png", cache: "static" },
  "/site.webmanifest": { file: "site.webmanifest", type: "application/manifest+json", cache: "manifest" },
};
const ASSET_DIR = import.meta.dir + "/web/assets/";

/**
 * Security headers on every response this file builds. API responses are also
 * uncacheable so a shared proxy cannot store usage, client IPs, or errors.
 * The HTML shells are Bun bundles, which cannot take extra headers, so they
 * carry the same CSP and referrer policy as `<meta>` tags. A reverse proxy
 * should still send `X-Frame-Options: DENY` (and the CSP header) for those
 * two pages; `frame-ancestors` in the meta tag is ignored by browsers.
 */
function refererOrigin(referer: string): string | null {
  try {
    return new URL(referer).origin;
  } catch {
    return null;
  }
}

function withSecurity(res: Response, cache: "no-store" | "shell" | "static" | "manifest"): Response {
  const headers = new Headers(res.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
  if (cache === "no-store") headers.set("Cache-Control", "no-store");
  else if (cache === "static") headers.set("Cache-Control", "public, max-age=604800");
  else if (cache === "manifest") headers.set("Cache-Control", "public, max-age=3600");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

type Req = BunRequest<string>;
type Handler = (req: Req, server: Server<undefined>) => Response | Promise<Response>;

export interface ServerDeps {
  db?: q.UsageDb;
  limiter?: RateLimiter;
  /** Overrides the live /model/info fetcher. Tests inject a stub result. */
  modelInfo?: ModelInfoFetcher;
}

export async function createServer(cfg: Config, deps: ServerDeps = {}) {
  const mode = authMode(cfg);
  const db = deps.db ?? new q.UsageDb(cfg.dbPath);
  const limiter = deps.limiter ?? new RateLimiter();
  const modelInfo = deps.modelInfo ?? makeModelInfoFetcher(cfg);

  // Hashed once at boot so the plaintext is only compared via Bun.password.
  const passwordHash = mode === "login" ? await Bun.password.hash(cfg.password) : "";
  const sessionSecret = cfg.sessionSecret || (passwordHash && deriveKey(passwordHash));

  // Bun.serve joins repeated headers with ", ", so take the first entry.
  const firstHeader = (req: Request, name: string): string | undefined =>
    req.headers.get(name)?.split(",")[0].trim() || undefined;

  const clientIp = (req: Request, server: Server<undefined>): string => {
    if (cfg.trustProxy) {
      const forwarded = firstHeader(req, "cf-connecting-ip") ?? firstHeader(req, "x-forwarded-for");
      if (forwarded) return forwarded;
    }
    return server.requestIP(req)?.address ?? "unknown";
  };

  const isHttps = (req: Request): boolean =>
    new URL(req.url).protocol === "https:" ||
    (cfg.trustProxy && firstHeader(req, "x-forwarded-proto") === "https");

  const tokenMatches = (req: Request): boolean => {
    if (!cfg.token) return false;
    const header = req.headers.get("authorization");
    if (!header) return false;
    const m = /^Bearer\s+(\S+)\s*$/i.exec(header);
    return m != null && safeEqual(m[1]!, cfg.token);
  };

  /**
   * Cross-site form posts are rejected. A missing Origin and Referer is
   * allowed so non-browser clients (curl smoke tests) still work.
   * Behind a trusted reverse proxy the socket side is plain http while the
   * browser side is https; compare the claimed origin against the origin
   * built from the request URL with the forwarded scheme applied.
   */
  const requestOrigin = (req: Request): string => {
    const url = new URL(req.url);
    if (isHttps(req)) url.protocol = "https:";
    return url.origin;
  };

  const sameOrigin = (req: Request): boolean => {
    const origin = req.headers.get("origin");
    const referer = req.headers.get("referer");
    const claimed = origin || (referer ? refererOrigin(referer) : null);
    if (!claimed) return true;
    return claimed === requestOrigin(req);
  };

  const authorized = (req: Req): boolean => {
    if (mode === "open") return true;
    if (mode === "login") {
      const session = req.cookies.get(SESSION_COOKIE);
      if (session && verifySessionToken(session, sessionSecret)) return true;
    }
    return tokenMatches(req);
  };

  const gate =
    (handler: (url: URL) => Response | Promise<Response>): Handler =>
    async (req) =>
      withSecurity(
        authorized(req) ? await handler(new URL(req.url)) : new Response("unauthorized\n", { status: 401 }),
        "no-store",
      );

  const login: Handler = async (req, server) => {
    if (mode !== "login") {
      return withSecurity(Response.json({ error: "login is not enabled" }, { status: 404 }), "no-store");
    }
    if (!sameOrigin(req)) {
      return withSecurity(Response.json({ error: "cross-origin request" }, { status: 403 }), "no-store");
    }
    const ip = clientIp(req, server);
    if (limiter.blocked(ip)) {
      return withSecurity(Response.json({ error: "too many attempts" }, { status: 429 }), "no-store");
    }
    // Read the body so a client cannot lie with Content-Length. Bun replaces
    // that header when fetch() is given a body, so the byte length is the check.
    const raw = await req.arrayBuffer().catch(() => null);
    if (!raw || raw.byteLength > MAX_LOGIN_BODY) {
      return withSecurity(Response.json({ error: "request too large" }, { status: 413 }), "no-store");
    }

    const form = await new Request(req.url, {
      method: "POST",
      headers: { "content-type": req.headers.get("content-type") ?? "application/x-www-form-urlencoded" },
      body: raw,
    })
      .formData()
      .catch(() => null);
    const username = String(form?.get("username") ?? "");
    const password = String(form?.get("password") ?? "");
    const remember = form?.get("remember") === "on";
    const ok = safeEqual(username, cfg.user) && (await Bun.password.verify(password, passwordHash));
    if (!ok) {
      limiter.fail(ip);
      return withSecurity(Response.json({ error: "invalid credentials" }, { status: 401 }), "no-store");
    }
    limiter.reset(ip);

    const ttlMs = remember ? cfg.sessionTtlDays * 86_400_000 : BROWSER_SESSION_MS;
    req.cookies.set(SESSION_COOKIE, createSessionToken(ttlMs, sessionSecret), {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      secure: isHttps(req),
      // without maxAge the cookie ends with the browser session
      ...(remember ? { maxAge: cfg.sessionTtlDays * 86_400 } : {}),
    });
    return withSecurity(Response.redirect("/", 303), "no-store");
  };

  const logout: Handler = (req) => {
    if (!sameOrigin(req)) {
      return withSecurity(Response.json({ error: "cross-origin request" }, { status: 403 }), "no-store");
    }
    req.cookies.delete({ name: SESSION_COOKIE, path: "/" });
    return withSecurity(Response.redirect("/login", 303), "no-store");
  };

  /**
   * Live-update stream (SSE): a `change` event the moment the log changes,
   * so the dashboard reflects requests ~1s after they land instead of on a
   * fixed poll. The probe is one indexed MAX(id) query per second for ALL
   * connected tabs combined and runs only while someone is watching; ticks
   * are a few bytes, and `: ping` heartbeats keep proxies from idling the
   * connection out. Events carry the new id so clients can ignore repeats.
   */
  const streams = new Set<{ send: (chunk: string) => void }>();
  let probeTimer: ReturnType<typeof setInterval> | null = null;
  let lastProbedId: number | null = null;
  const PROBE_MS = 1_000;
  const HEARTBEAT_MS = 25_000;

  const probe = () => {
    const id = q.latestRequestId(db);
    if (id === lastProbedId) return;
    lastProbedId = id;
    for (const s of streams) s.send(`event: change\ndata: ${JSON.stringify({ id })}\n\n`);
  };

  const stopProbeWhenIdle = () => {
    if (probeTimer && streams.size === 0) {
      clearInterval(probeTimer);
      probeTimer = null;
    }
  };

  const events: Handler = (req) => {
    if (!authorized(req)) return withSecurity(new Response("unauthorized\n", { status: 401 }), "no-store");
    const enc = new TextEncoder();
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    let entry: { send: (chunk: string) => void } | null = null;
    const detach = () => {
      if (!entry) return;
      streams.delete(entry);
      entry = null;
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = null;
      stopProbeWhenIdle();
    };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (chunk: string) => {
          try {
            controller.enqueue(enc.encode(chunk));
          } catch {
            detach(); // client vanished mid-write
          }
        };
        entry = { send };
        streams.add(entry);
        send("retry: 3000\n\n");
        heartbeat = setInterval(() => send(": ping\n\n"), HEARTBEAT_MS);
        if (!probeTimer) probeTimer = setInterval(probe, PROBE_MS);
        req.signal.addEventListener("abort", detach);
      },
      cancel() {
        detach();
      },
    });
    return withSecurity(
      new Response(stream, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } }),
      "no-store",
    );
  };

  /** Same-upstream flavor aliases → parent, applied wherever the dashboard
   *  groups by model. Recomputed at most once a minute: the live tick
   *  refreshes the chart every second and the underlying detection is an
   *  all-time aggregate not worth repeating per request. */
  let mergesCache: { at: number; map: Map<string, string> } | null = null;
  const modelMerges = async (): Promise<Map<string, string>> => {
    if (mergesCache && Date.now() - mergesCache.at < 60_000) return mergesCache.map;
    const [info, usage, ups] = await Promise.all([
      modelInfo().catch(() => ({ configured: false, models: [] as ModelInfo[] })),
      Promise.resolve(q.modelUsage(db, "all")),
      Promise.resolve(q.modelUpstreams(db, "all")),
    ]);
    const map = new Map<string, string>();
    for (const [variant, claim] of variantClaims(info.models, usage, ups)) {
      if (claim.ownRows && claim.sameUpstream) map.set(variant, claim.parent);
    }
    mergesCache = { at: Date.now(), map };
    return map;
  };

  const api: Record<string, { GET?: Handler; POST?: Handler }> = {
    "/api/summary": {
      GET: gate((u) => Response.json(q.summary(db, q.parseDaysOrAll(u.searchParams.get("days"))))),
    },
    "/api/chart": {
      GET: gate(async (u) => {
        const group = q.parseGroup(u.searchParams.get("group"));
        const chart = q.chart(db, q.parseDays(u.searchParams.get("days")), group);
        // same-upstream flavor aliases fold into their parent everywhere the
        // view groups by model; the provider view keeps them distinct so the
        // serving breakdown stays visible
        if (group === "model") {
          const merges = await modelMerges();
          chart.rows = mergeChartRows(chart.rows, merges);
        }
        return Response.json(chart);
      }),
    },
    "/api/latency": {
      GET: gate((u) =>
        Response.json(
          q.latency(db, q.parseDays(u.searchParams.get("days")), q.parseGroup(u.searchParams.get("group"))),
        ),
      ),
    },
    "/api/palette": {
      GET: gate(() => Response.json(q.modelPalette(db))),
    },
    "/api/recent": {
      GET: gate((u) => {
        const p = u.searchParams;
        return Response.json(
          q.recent(db, {
            limit: Number(p.get("limit")) || undefined,
            beforeId: Number(p.get("before_id")) || undefined,
            failuresOnly: p.get("status") === "failure",
          }),
        );
      }),
    },
    "/api/export.csv": {
      GET: gate((u) => {
        const days = q.parseDays(u.searchParams.get("days"));
        const failuresOnly = u.searchParams.get("status") === "failure";
        return new Response(q.exportCsv(db, days, Date.now(), failuresOnly), {
          headers: {
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": `attachment; filename="litellm-usage-${days}d.csv"`,
          },
        });
      }),
    },
    "/api/models": {
      GET: gate(async (u) =>
        Response.json(await buildModelsPayload(db, modelInfo, q.parseDaysOrAll(u.searchParams.get("days")))),
      ),
    },
    "/api/session": {
      GET: (req) =>
        withSecurity(
          authorized(req)
            ? Response.json({ authenticated: true, mode })
            : Response.json({ authenticated: false, mode }, { status: 401 }),
          "no-store",
        ),
    },
    "/api/events": { GET: events },
    "/api/login": { POST: login },
    "/api/logout": { POST: logout },
  };

  return {
    hostname: cfg.host,
    port: cfg.port,
    development: !cfg.production,
    // The HTML shells contain no data; the client probes /api/session and
    // redirects between them. Everything sensitive is behind /api/*.
    routes: { "/": dashboardPage, "/login": loginPage, ...api },
    fetch(req: Request): Response {
      const path = new URL(req.url).pathname;
      if (path === "/favicon.ico") {
        // legacy default-path probe; the <link rel=icon> covers modern browsers
        return withSecurity(new Response(null, { status: 301, headers: { Location: "/favicon.svg" } }), "static");
      }
      const asset = STATIC_ASSETS[path];
      if (asset) {
        return withSecurity(
          new Response(Bun.file(ASSET_DIR + asset.file), { headers: { "Content-Type": asset.type } }),
          asset.cache,
        );
      }
      const route = api[path];
      if (route) {
        return withSecurity(
          new Response("method not allowed\n", {
            status: 405,
            headers: { Allow: Object.keys(route).join(", ") },
          }),
          "no-store",
        );
      }
      return withSecurity(new Response("not found\n", { status: 404 }), "shell");
    },
  };
}
