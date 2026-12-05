/**
 * Live model catalog from the LiteLLM proxy. `/v1/models` is public and
 * lists every advertised alias; `/model/info` (master key) fills provider,
 * capabilities and price. Failure of any kind returns an empty list so the
 * dashboard keeps working without the proxy reachable.
 */
import type { Config } from "./config";

export interface ModelInfo {
  /** Public model alias clients request, e.g. "glm-5.3-flash". */
  name: string;
  /** Serving providers, config order (primary first) — e.g. ["zai-coding",
   *  "opencode-go"] for an alias with two deployments. Derived from each
   *  deployment's api_base host / provider prefix, NOT the wire-protocol
   *  prefix alone: "openai/x" pointed at routeway shows "routeway". */
  providers: string[];
  /** Full litellm model string of the first deployment, e.g. "zai/glm-5.3". */
  upstream: string | null;
  contextWindow: number | null;
  maxOutput: number | null;
  mode: string | null;
  vision: boolean;
  tools: boolean;
  reasoning: boolean;
  /** USD per million tokens, when the proxy exposes pricing. */
  inputCost: number | null;
  outputCost: number | null;
}

interface RawModel {
  /** Public alias. `/model/info` uses model_name; `/v1/models` uses id. */
  model_name?: unknown;
  id?: unknown;
  litellm_params?: { model?: unknown; custom_llm_provider?: unknown; api_base?: unknown };
  model_info?: Record<string, unknown>;
  max_model_len?: unknown;
  max_input_tokens?: unknown;
  max_completion_tokens?: unknown;
  max_tokens?: unknown;
  max_output_tokens?: unknown;
  mode?: unknown;
  supports_function_calling?: unknown;
  supports_tool_choice?: unknown;
  supports_vision?: unknown;
  supports_reasoning?: unknown;
  input_cost_per_token?: unknown;
  output_cost_per_token?: unknown;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function bool(v: unknown): boolean {
  return v === true || v === "true" || v === 1;
}

/** api_base host -> serving-provider brand. Mirrors the usage logger's
 * _PROVIDER_BY_BASE (and the pinned chip colors) so model chips match the
 * log table. */
const HOST_PROVIDER: [RegExp, string][] = [
  [/^api\.z\.ai$/i, "zai-coding"],
  [/^api\.mistral\.ai$/i, "mistral"],
  [/opencode\.ai$/i, "opencode-go"],
  [/^api\.routeway\.ai$/i, "routeway"],
  [/^(vibe-bridge|vibe-native)$/i, "mistral-vibe"],
];
/** Native providers that hide their api_base — brand by prefix instead. */
const PREFIX_PROVIDER: Record<string, string> = { zai: "zai-coding" };

/**
 * Parses the `LITELLM_DASH_PROVIDERS` spec — same `https://api.example.com=
 * example,...` format as the callback's `LITELLM_USAGE_PROVIDERS` — into
 * (api_base prefix, brand) pairs. Set both to the same value so the Models
 * page chips and the log table agree.
 */
export function parseProviderSpec(spec: string): [string, string][] {
  const out: [string, string][] = [];
  for (const pair of spec.split(",")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const base = pair.slice(0, eq).trim();
    const name = pair.slice(eq + 1).trim();
    if (base && name) out.push([base, name]);
  }
  return out;
}

const stripWww = (host: string) => host.replace(/^www\./i, "");

/** The brand actually serving one deployment. With an api_base: the
 * LITELLM_DASH_PROVIDERS spec first, then known brand hosts, then the
 * hostname itself — mirroring the usage logger, so an unknown upstream
 * ("openai/deepseek-chat" at api.deepseek.com) shows "api.deepseek.com"
 * in chips and log rows alike, never the wire prefix. Without an api_base
 * (native providers): known prefixes, then the wire-format prefix
 * ("openai" names the client format, not the vendor). */
function deploymentProvider(m: RawModel, providers: [string, string][]): string | null {
  const lp = m.litellm_params ?? {};
  const base = typeof lp.api_base === "string" ? lp.api_base : "";
  if (base) {
    for (const [prefix, name] of providers) if (base.startsWith(prefix)) return name;
    try {
      const host = new URL(base).hostname;
      if (host) {
        for (const [re, name] of HOST_PROVIDER) if (re.test(host)) return name;
        return stripWww(host);
      }
    } catch {
      // not a parsable URL — fall through to the prefix
    }
  }
  const upstream = typeof lp.model === "string" ? lp.model : null;
  const prefix = upstream?.split("/", 1)[0] ?? null;
  if (prefix && PREFIX_PROVIDER[prefix]) return PREFIX_PROVIDER[prefix];
  if (typeof lp.custom_llm_provider === "string") return lp.custom_llm_provider;
  return prefix;
}

/**
 * Parses either a LiteLLM `/model/info` payload or an OpenAI `/v1/models`
 * list into the dashboard's model shape. `owned_by` is ignored: this gateway
 * labels every alias "openai", including ones that are not.
 */
function modelList(raw: unknown): unknown[] | null {
  if (Array.isArray(raw)) return raw;
  // LiteLLM wraps the list as { data: [...] }.
  if (raw && typeof raw === "object" && Array.isArray((raw as { data?: unknown }).data)) {
    return (raw as { data: unknown[] }).data;
  }
  return null;
}

export function parseModels(raw: unknown, providers: [string, string][] = []): ModelInfo[] {
  const list = modelList(raw);
  if (!list) return [];
  const out: ModelInfo[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const m = item as RawModel;
    const name = typeof m.model_name === "string" ? m.model_name : typeof m.id === "string" ? m.id : null;
    if (!name) continue;
    const upstream = typeof m.litellm_params?.model === "string" ? m.litellm_params.model : null;
    const info = (m.model_info ?? {}) as Record<string, unknown>;
    const provider = deploymentProvider(m, providers);
    out.push({
      name,
      providers: provider ? [provider] : [],
      upstream,
      // max_model_len may live at top level or inside model_info depending on
      // LiteLLM version; max_input_tokens is the context when present.
      contextWindow:
        num(m.max_model_len) ?? num(m.max_input_tokens) ?? num(info.context_window) ?? num(info.max_model_len) ?? num(info.max_input_tokens),
      maxOutput:
        num(m.max_completion_tokens) ?? num(m.max_tokens) ?? num(m.max_output_tokens) ?? num(info.max_output) ?? num(info.max_output_tokens),
      mode: typeof m.mode === "string" ? m.mode : typeof info.mode === "string" ? info.mode : null,
      vision: bool(m.supports_vision ?? info.supports_vision) || bool(info.supports_image_input),
      tools: bool(m.supports_function_calling) || bool(m.supports_tool_choice),
      reasoning: bool(m.supports_reasoning) || bool(info.supports_reasoning),
      inputCost: num(m.input_cost_per_token) ?? num(info.input_cost_per_token),
      outputCost: num(m.output_cost_per_token) ?? num(info.output_cost_per_token),
    });
  }
  return out;
}

/**
 * `configured` is true only when a proxy URL is set and the last fetch
 * succeeded, including a successful empty list. Failure and "unset" are both
 * `configured: false` so the client can say the gateway is not available.
 */
export interface ModelInfoResult {
  configured: boolean;
  models: ModelInfo[];
}

export interface ModelInfoFetcher {
  (): Promise<ModelInfoResult>;
}

/** Injected in tests so the production fetcher can be exercised without HTTP. */
export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

const CACHE_MS = 60_000;
const EMPTY: ModelInfoResult = { configured: false, models: [] };

/**
 * Origin of an http(s) proxy URL, or null. A bad scheme must not receive
 * the master key, and a trailing `/v1` is stripped so both catalog paths
 * are joined from the same root.
 */
export function proxyOrigin(proxyUrl: string): string | null {
  const trimmed = proxyUrl.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

function cached(load: () => Promise<ModelInfoResult>): ModelInfoFetcher {
  let hit: { at: number; result: ModelInfoResult } | null = null;
  return async () => {
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.result;
    const result = await load();
    // Failures are not cached, so the next request retries.
    if (result.configured) hit = { at: Date.now(), result };
    else hit = null;
    return result;
  };
}

async function getJson(fetchImpl: FetchLike, url: string, headers: Record<string, string>): Promise<unknown | null> {
  const res = await fetchImpl(url, {
    headers,
    // A slow/unreachable proxy must not hold the dashboard request.
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) return null;
  return res.json();
}

/** `/model/info` wins on shared fields; the public list fills anything it lacks. */
function mergeModel(info: ModelInfo | undefined, listed: ModelInfo | undefined): ModelInfo {
  const base = info ?? listed!;
  const other = info ? listed : undefined;
  if (!other) return base;
  return {
    ...base,
    providers: base.providers.length ? base.providers : other.providers,
    contextWindow: base.contextWindow ?? other.contextWindow,
    maxOutput: base.maxOutput ?? other.maxOutput,
    mode: base.mode ?? other.mode,
  };
}

export function makeModelInfoFetcher(cfg: Config, fetchImpl: FetchLike = fetch): ModelInfoFetcher {
  const origin = proxyOrigin(cfg.proxyUrl);
  if (!origin) return async () => EMPTY;
  const providers = parseProviderSpec(cfg.providerSpec);
  return cached(async () => {
    try {
      // The catalog is public. A failed list means we cannot tell which
      // names were removed, so the whole fetch degrades. The master key is
      // only sent to /model/info, and that failure does not hide the list.
      const listRaw = await getJson(fetchImpl, `${origin}/v1/models`, { accept: "application/json" });
      if (listRaw == null) return EMPTY;
      const listed = parseModels(listRaw, providers);
      let detailed: ModelInfo[] = [];
      if (cfg.proxyToken) {
        const raw = await getJson(fetchImpl, `${origin}/model/info`, {
          accept: "application/json",
          authorization: `Bearer ${cfg.proxyToken}`,
        });
        if (raw) detailed = parseModels(raw, providers);
      }
      const byName = new Map<string, ModelInfo>();
      for (const m of detailed) {
        const cur = byName.get(m.name);
        if (!cur) {
          byName.set(m.name, m);
          continue;
        }
        // Same alias, another deployment: union the serving providers in
        // config order (primary first) and keep the richest metadata.
        cur.providers = [...cur.providers, ...m.providers.filter((p) => !cur.providers.includes(p))];
        cur.contextWindow ??= m.contextWindow;
        cur.maxOutput ??= m.maxOutput;
        cur.mode ??= m.mode;
        cur.vision ||= m.vision;
        cur.tools ||= m.tools;
        cur.reasoning ||= m.reasoning;
        cur.inputCost ??= m.inputCost;
        cur.outputCost ??= m.outputCost;
      }
      const seen = new Set<string>();
      const models: ModelInfo[] = [];
      for (const m of listed) {
        seen.add(m.name);
        models.push(mergeModel(byName.get(m.name), m));
      }
      for (const m of detailed) if (!seen.has(m.name)) models.push(m);
      // Image-generation models often have no token pricing from the proxy
      // (they bill per image, not per token). Inject explicit zero rates so
      // the dashboard shows $0.00 instead of an en dash.
      const IMAGE_MODEL_PRICING: Record<string, { inputCost: number; outputCost: number }> = {
        seedream_v5_pro: { inputCost: 0, outputCost: 0 },
      };
      for (const m of models) {
        const key = m.name.replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
        const pricing = IMAGE_MODEL_PRICING[key];
        if (pricing && m.inputCost == null && m.outputCost == null) {
          m.inputCost = pricing.inputCost;
          m.outputCost = pricing.outputCost;
        }
      }
      return { configured: true, models };
    } catch {
      return EMPTY;
    }
  });
}
