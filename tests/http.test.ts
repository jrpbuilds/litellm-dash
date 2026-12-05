import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { RateLimiter } from "../src/auth";
import { makeModelInfoFetcher, parseModels, parseProviderSpec, proxyOrigin, type FetchLike } from "../src/modelinfo";
import { iso, startServer, stubModelInfo, tempUsageDb, testConfig } from "./helpers";

let data: ReturnType<typeof tempUsageDb>;

beforeAll(() => {
  data = tempUsageDb();
  data.seed({ ts: iso(Date.now()), model: "alpha", prompt_tokens: 5, completion_tokens: 5 });
});
afterAll(() => data.cleanup());

const API = [
  "/api/summary?days=7",
  "/api/chart?days=7&group=model",
  "/api/latency?days=7&group=provider",
  "/api/recent?limit=5",
  "/api/export.csv?days=7",
];

const login = (
  srv: Awaited<ReturnType<typeof startServer>>,
  fields: Record<string, string>,
  headers: Record<string, string> = {},
) => srv.get("/api/login", { method: "POST", body: new URLSearchParams(fields), headers });

const cookieOf = (res: Response) => res.headers.get("set-cookie")?.split(";")[0] ?? "";

describe("open mode", () => {
  let srv: Awaited<ReturnType<typeof startServer>>;
  beforeAll(async () => (srv = await startServer(testConfig(), { db: data.db })));
  afterAll(() => srv.stop());

  test.each(API)("GET %s is public", async (path) => {
    expect((await srv.get(path)).status).toBe(200);
  });

  test("summary returns the seeded data", async () => {
    expect(await (await srv.get("/api/summary?days=1")).json()).toMatchObject({ requests: 1, tokens: 10 });
  });

  test("session reports open mode", async () => {
    expect(await (await srv.get("/api/session")).json()).toEqual({ authenticated: true, mode: "open" });
  });

  test("palette ranks models by all-time tokens, biggest first", async () => {
    expect(await (await srv.get("/api/palette")).json()).toEqual([{ name: "alpha", tokens: 10 }]);
  });

  test("models and summary accept days=all", async () => {
    const m = await (await srv.get("/api/models?days=all")).json();
    expect(m.days).toBe("all");
    expect(m.models).toEqual([expect.objectContaining({ name: "alpha", requests: 1, tokens: 10 })]);
    const s = await (await srv.get("/api/summary?days=all")).json();
    expect(s).toMatchObject({ days: "all", requests: 1, tokens: 10 });
  });

  test("login is not available", async () => {
    expect((await login(srv, { username: "a", password: "b" })).status).toBe(404);
  });

  test("HTML pages are served", async () => {
    for (const path of ["/", "/login"]) {
      const res = await srv.get(path);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
    }
  });

  test("CSV export is a download", async () => {
    const res = await srv.get("/api/export.csv?days=30");
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(res.headers.get("content-disposition")).toContain("litellm-usage-30d.csv");
  });

  test("API responses are uncacheable and carry security headers", async () => {
    const res = await srv.get("/api/summary?days=1");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });

  test("HTML shells bundle the client and carry a CSP meta tag", async () => {
    const res = await srv.get("/");
    const html = await res.text();
    expect(html).toContain('http-equiv="Content-Security-Policy"');
    expect(html).toContain("frame-ancestors 'none'");
    expect(html).toMatch(/<script type="module"[^>]+src="\/[^"]+\.js"/);
    expect(html).not.toContain('src="./app.ts"');
  });

  test("wrong method is 405 with Allow, unknown path is 404", async () => {
    const res = await srv.get("/api/summary", { method: "POST" });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET");
    expect((await srv.get("/api/login")).headers.get("allow")).toBe("POST");
    expect((await srv.get("/nope")).status).toBe(404);
  });
});

describe("models endpoint", () => {
  // Raw /model/info payloads, like the proxy actually returns.
  const advertised = [
    {
      model_name: "alpha",
      litellm_params: { model: "openai/alpha-v2" },
      model_info: { max_model_len: 128_000, max_output_tokens: 16_000, supports_vision: true },
      input_cost_per_token: 1.1e-7,
      output_cost_per_token: 4.4e-7,
    },
    {
      model_name: "never-called",
      litellm_params: { model: "vertex/gemini" },
      mode: "chat",
      supports_function_calling: true,
    },
  ];
  const info = () => stubModelInfo({ configured: true, models: parseModels(advertised) });

  test("merges /model/info with usage from the DB", async () => {
    const srv = await startServer(testConfig(), { db: data.db, modelInfo: info() });
    try {
      const body = await (await srv.get("/api/models?days=7")).json();
      expect(body.dbAvailable).toBe(true);
      expect(body.proxyConfigured).toBe(true);
      expect(body.models).toEqual([
        {
          name: "alpha",
          providers: ["openai"],
          upstream: "openai/alpha-v2",
          contextWindow: 128_000,
          maxOutput: 16_000,
          mode: null,
          vision: true,
          tools: false,
          reasoning: false,
          inputCost: 1.1e-7,
          outputCost: 4.4e-7,
          requests: 1,
          tokens: 10,
          outputTokPerSec: 5,
          failures: 0,
          logProviders: [],
          logUpstreams: [],
          retired: false,
        },
        {
          name: "never-called",
          providers: ["vertex"],
          upstream: "vertex/gemini",
          contextWindow: null,
          maxOutput: null,
          mode: "chat",
          vision: false,
          tools: true,
          reasoning: false,
          inputCost: null,
          outputCost: null,
          requests: 0,
          tokens: 0,
          outputTokPerSec: null,
          failures: 0,
          logProviders: [],
          logUpstreams: [],
          retired: false,
        },
      ]);
    } finally {
      srv.stop();
    }
  });

  test("a called-but-unadvertised model is retired when the catalog was fetched", async () => {
    const srv = await startServer(testConfig(), {
      db: data.db,
      modelInfo: stubModelInfo({ configured: true, models: [] }),
    });
    try {
      const body = await (await srv.get("/api/models?days=7")).json();
      expect(body.proxyConfigured).toBe(true);
      expect(body.models).toEqual([
        expect.objectContaining({ name: "alpha", requests: 1, tokens: 10, retired: true }),
      ]);
    } finally {
      srv.stop();
    }
  });

  test("an advertised variant folds into its parent card", async () => {
    // Variant traffic logs under the parent's group (usage_logger _MODEL_CLASS):
    // parent card keeps the class totals, variant rides along with its share.
    const db = tempUsageDb();
    db.seed(
      { ts: iso(Date.now()), model: "flash", provider: "zai-coding", upstream_model: "zai/flash", prompt_tokens: 5, completion_tokens: 5 },
      { ts: iso(Date.now()), model: "flash", provider: "routeway", upstream_model: "openai/flash-uncensored", prompt_tokens: 3, completion_tokens: 9 },
      { ts: iso(Date.now()), model: "flash", provider: "routeway", upstream_model: "openai/flash-uncensored", status: "failure", error: "boom" },
    );
    const advertised = [
      { model_name: "flash", litellm_params: { model: "zai/flash" } },
      {
        model_name: "flash-uncensored",
        litellm_params: { model: "openai/flash-uncensored", api_base: "https://api.routeway.ai/v1" },
        model_info: { max_model_len: 262_144 },
        input_cost_per_token: 3.5e-7,
        output_cost_per_token: 1.4e-6,
      },
    ];
    const srv = await startServer(testConfig(), {
      db: db.db,
      modelInfo: stubModelInfo({ configured: true, models: parseModels(advertised) }),
    });
    try {
      const body = await (await srv.get("/api/models?days=7")).json();
      expect(body.models.map((m: { name: string }) => m.name)).toEqual(["flash"]);
      const flash = body.models[0];
      expect(flash.requests).toBe(3);
      expect(flash.variants).toHaveLength(1);
      expect(flash.variants[0]).toMatchObject({
        name: "flash-uncensored",
        provider: "routeway",
        requests: 2,
        tokens: 12,
        contextWindow: 262_144,
        inputCost: 3.5e-7,
      });
      // biggest provider first; the failure row stays in the group totals
      expect(flash.split).toEqual([
        { provider: "routeway", requests: 2, tokens: 12 },
        { provider: "zai-coding", requests: 1, tokens: 10 },
      ]);
    } finally {
      srv.stop();
      db.cleanup();
    }
  });

  test("a flavor alias that logs under its own name folds into its parent with its own stats", async () => {
    // glm-5.3-vibe treatment: the alias is requested directly (own group
    // rows) but is a deployment flavor of the parent — the parent card keeps
    // its own totals and gains a variant strip with the flavor's stats.
    const db = tempUsageDb();
    db.seed(
      { ts: iso(Date.now()), model: "flash", provider: "zai-coding", upstream_model: "zai/flash", prompt_tokens: 5, completion_tokens: 5 },
      { ts: iso(Date.now()), model: "flash-uncensored", provider: "routeway", upstream_model: "openai/flash-uncensored", prompt_tokens: 5, completion_tokens: 9 },
      { ts: iso(Date.now()), model: "flash-uncensored", provider: "routeway", upstream_model: "openai/flash-uncensored", prompt_tokens: 5, completion_tokens: 9 },
    );
    const advertised = [
      { model_name: "flash", litellm_params: { model: "zai/flash" } },
      {
        model_name: "flash-uncensored",
        litellm_params: { model: "openai/flash-uncensored", api_base: "https://api.routeway.ai/v1" },
        model_info: { max_model_len: 262_144 },
        input_cost_per_token: 3.5e-7,
        output_cost_per_token: 1.4e-6,
      },
    ];
    const srv = await startServer(testConfig(), {
      db: db.db,
      modelInfo: stubModelInfo({ configured: true, models: parseModels(advertised) }),
    });
    try {
      const body = await (await srv.get("/api/models?days=7")).json();
      expect(body.models.map((m: { name: string }) => m.name)).toEqual(["flash"]);
      const flash = body.models[0];
      // parent card keeps ONLY its own traffic; the flavor rides below it
      expect(flash.requests).toBe(1);
      expect(flash.tokens).toBe(10);
      expect(flash.split).toBeUndefined(); // single-provider traffic, no bar
      expect(flash.variants).toHaveLength(1);
      expect(flash.variants[0]).toMatchObject({
        name: "flash-uncensored",
        provider: "routeway",
        requests: 2,
        tokens: 28,
        contextWindow: 262_144,
        inputCost: 3.5e-7,
      });
    } finally {
      srv.stop();
      db.cleanup();
    }
  });

  test("a suffixed alias with its own upstream stays standalone", async () => {
    // generation-style suffixes (mini/flash/pro...) are different models:
    // same-upstream evidence is absent and the suffix is not a flavor word.
    const db = tempUsageDb();
    db.seed(
      { ts: iso(Date.now()), model: "flash", provider: "zai-coding", upstream_model: "zai/flash", prompt_tokens: 5, completion_tokens: 5 },
      { ts: iso(Date.now()), model: "flash-mini", provider: "zai-coding", upstream_model: "zai/flash-mini", prompt_tokens: 4, completion_tokens: 4 },
    );
    const advertised = [
      { model_name: "flash", litellm_params: { model: "zai/flash" } },
      { model_name: "flash-mini", litellm_params: { model: "zai/flash-mini" } },
    ];
    const srv = await startServer(testConfig(), {
      db: db.db,
      modelInfo: stubModelInfo({ configured: true, models: parseModels(advertised) }),
    });
    try {
      const body = await (await srv.get("/api/models?days=7")).json();
      expect(body.models.map((m: { name: string }) => m.name)).toEqual(["flash", "flash-mini"]);
      expect(body.models[0].variants).toBeUndefined();
      expect(body.models[1].requests).toBe(1);
    } finally {
      srv.stop();
      db.cleanup();
    }
  });

  test("a same-upstream alias merges into its parent fully", async () => {
    // the glm-5.3-vibe shape: own alias, but the SAME upstream model as the
    // parent — one model behind two pipelines merges into the parent card:
    // topline totals combine, the flavor joins the provider split, and no
    // variant strip remains.
    const db = tempUsageDb();
    db.seed(
      { ts: iso(Date.now()), model: "flash", provider: "zai-coding", upstream_model: "zai/flash", prompt_tokens: 5, completion_tokens: 5 },
      { ts: iso(Date.now()), model: "flash-edge", provider: "mistral", upstream_model: "mistral/flash", prompt_tokens: 6, completion_tokens: 7 },
    );
    const advertised = [
      { model_name: "flash", litellm_params: { model: "zai/flash" } },
      { model_name: "flash-edge", litellm_params: { model: "mistral/flash" } },
    ];
    const srv = await startServer(testConfig(), {
      db: db.db,
      modelInfo: stubModelInfo({ configured: true, models: parseModels(advertised) }),
    });
    try {
      const body = await (await srv.get("/api/models?days=7")).json();
      expect(body.models.map((m: { name: string }) => m.name)).toEqual(["flash"]);
      const flash = body.models[0];
      expect(flash.requests).toBe(2);
      expect(flash.tokens).toBe(23);
      expect(flash.variants).toBeUndefined();
      // the flavor's provider joins the parent's split bar (2+ providers)
      expect(flash.split.map((s: { provider: string }) => s.provider).sort()).toEqual(["mistral", "zai-coding"]);
    } finally {
      srv.stop();
      db.cleanup();
    }
  });

  test("the chart merges same-upstream flavors by model but not by provider", async () => {
    const db = tempUsageDb();
    db.seed(
      { ts: iso(Date.now()), model: "glm-5.3", provider: "zai-coding", upstream_model: "zai/glm-5-3", prompt_tokens: 10, completion_tokens: 20 },
      { ts: iso(Date.now()), model: "glm-5.3-vibe", provider: "mistral-vibe", upstream_model: "openai/glm-5-3", prompt_tokens: 1, completion_tokens: 4 },
    );
    const advertised = [
      { model_name: "glm-5.3", litellm_params: { model: "zai/glm-5-3" } },
      { model_name: "glm-5.3-vibe", litellm_params: { model: "openai/glm-5-3" } },
    ];
    const srv = await startServer(testConfig(), {
      db: db.db,
      modelInfo: stubModelInfo({ configured: true, models: parseModels(advertised) }),
    });
    try {
      const model = await (await srv.get("/api/chart?days=7&group=model")).json();
      expect(model.rows.map((r: { name: string }) => r.name)).toEqual(["glm-5.3"]);
      expect(model.rows[0]).toMatchObject({ tokens: 35, requests: 2 });
      const provider = await (await srv.get("/api/chart?days=7&group=provider")).json();
      expect(provider.rows.map((r: { name: string }) => r.name).sort()).toEqual(["mistral-vibe", "zai-coding"]);
    } finally {
      srv.stop();
      db.cleanup();
    }
  });

  test("a never-called flavor alias stays standalone with zero stats", async () => {
    // no rows → no evidence it is used; hiding catalog entries would be wrong
    const db = tempUsageDb();
    db.seed({ ts: iso(Date.now()), model: "flash", provider: "zai-coding", upstream_model: "zai/flash", prompt_tokens: 5, completion_tokens: 5 });
    const advertised = [
      { model_name: "flash", litellm_params: { model: "zai/flash" } },
      { model_name: "flash-vibe", litellm_params: { model: "openai/flash" } },
    ];
    const srv = await startServer(testConfig(), {
      db: db.db,
      modelInfo: stubModelInfo({ configured: true, models: parseModels(advertised) }),
    });
    try {
      const body = await (await srv.get("/api/models?days=7")).json();
      expect(body.models.map((m: { name: string }) => m.name)).toEqual(["flash", "flash-vibe"]);
      expect(body.models[0].variants).toBeUndefined();
    } finally {
      srv.stop();
      db.cleanup();
    }
  });

  test("proxy failure degrades to usage-only", async () => {
    const srv = await startServer(testConfig(), {
      db: data.db,
      // Raw fetcher that throws, like an unreachable proxy does in production.
      modelInfo: stubModelInfo(() => Promise.reject(new Error("connection refused"))),
    });
    try {
      const res = await srv.get("/api/models?days=7");
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.proxyConfigured).toBe(false);
      expect(body.models).toEqual([expect.objectContaining({ name: "alpha", retired: false })]);
    } finally {
      srv.stop();
    }
  });

  test("the endpoint is gated in token mode", async () => {
    const srv = await startServer(testConfig({ token: "t" }), { db: data.db, modelInfo: info() });
    try {
      expect((await srv.get("/api/models")).status).toBe(401);
      expect((await srv.get("/api/models?token=t")).status).toBe(401);
      expect((await srv.get("/api/models", { headers: { Authorization: "Bearer t" } })).status).toBe(200);
    } finally {
      srv.stop();
    }
  });

  test("the palette is gated in token mode", async () => {
    const srv = await startServer(testConfig({ token: "t" }), { db: data.db, modelInfo: info() });
    try {
      expect((await srv.get("/api/palette")).status).toBe(401);
      expect(
        (await srv.get("/api/palette", { headers: { Authorization: "Bearer t" } })).status,
      ).toBe(200);
    } finally {
      srv.stop();
    }
  });
});

describe("model info fetcher", () => {
  const payload = {
    data: [
      { model_name: "kept", litellm_params: { model: "openai/kept", custom_llm_provider: "custom" }, max_model_len: 4096 },
      { model_name: "reasoner", model_info: { supports_reasoning: true } },
      { litellm_params: { model: "openai/skipped" } },
      "not-an-object",
    ],
  };

  test("parseModels keeps the useful rows and ignores the rest", () => {
    expect(parseModels("nope")).toEqual([]);
    expect(parseModels(null)).toEqual([]);
    const models = parseModels(payload);
    expect(models.map((m) => m.name)).toEqual(["kept", "reasoner"]);
    expect(models[0]).toMatchObject({ providers: ["custom"], contextWindow: 4096, upstream: "openai/kept" });
    expect(models[1]).toMatchObject({ reasoning: true, providers: [] });
  });

  test("provider naming mirrors the callback: spec, brand hosts, hostname, then prefix", () => {
    const unknown = {
      data: [{ model_name: "chat", litellm_params: { model: "openai/deepseek-chat", api_base: "https://api.deepseek.com/v1" } }],
    };
    // an unknown upstream shows its hostname — same as the log table — never the wire prefix
    expect(parseModels(unknown)[0]?.providers).toEqual(["api.deepseek.com"]);
    // LITELLM_DASH_PROVIDERS brands by api_base prefix and wins over everything
    expect(parseModels(unknown, parseProviderSpec("https://api.deepseek.com=deepseek"))[0]?.providers).toEqual(["deepseek"]);
    // www. is stripped, matching the callback's hostname fallback
    const www = { data: [{ model_name: "chat", litellm_params: { model: "openai/x", api_base: "https://www.example.host/v1" } }] };
    expect(parseModels(www)[0]?.providers).toEqual(["example.host"]);
    // known brand hosts still win over the bare hostname
    const branded = {
      data: [
        { model_name: "v", litellm_params: { model: "openai/v", api_base: "https://api.routeway.ai/v1" } },
        { model_name: "w", litellm_params: { model: "openai/w", api_base: "http://vibe-native:8080/v1" } },
      ],
    };
    expect(parseModels(branded).map((m) => m.providers)).toEqual([["routeway"], ["mistral-vibe"]]);
    // without a parsable api_base: known prefix brand, raw wire prefix, prefix fallback
    const native = {
      data: [
        { model_name: "a", litellm_params: { model: "zai/a" } },
        { model_name: "b", litellm_params: { model: "openai/b" } },
        { model_name: "c", litellm_params: { model: "openai/c", api_base: "not a url" } },
      ],
    };
    expect(parseModels(native).map((m) => m.providers)).toEqual([["zai-coding"], ["openai"], ["openai"]]);
  });

  test("parseProviderSpec keeps base=name pairs and drops junk", () => {
    expect(parseProviderSpec("https://a=x, b=y ,, =z, nope")).toEqual([
      ["https://a", "x"],
      ["b", "y"],
    ]);
    expect(parseProviderSpec("")).toEqual([]);
  });

  test("image-generation models without proxy pricing get explicit zeros", async () => {
    const fetchImpl: FetchLike = async (input) => {
      if (String(input).endsWith("/v1/models")) {
        return Response.json({
          data: [
            { id: "seedream-v5-pro", mode: "image_generation" },
            { id: "chat-model", mode: "chat" },
          ],
        });
      }
      return Response.json({ data: [] });
    };
    const cfg = testConfig({ proxyUrl: "https://litellm.example/v1", proxyToken: "master" });
    const ok = await makeModelInfoFetcher(cfg, fetchImpl)();
    // image modes bill per image: zeros instead of an en dash; chat stays null
    expect(ok.models.find((m) => m.name === "seedream-v5-pro")).toMatchObject({
      mode: "image_generation",
      inputCost: 0,
      outputCost: 0,
    });
    expect(ok.models.find((m) => m.name === "chat-model")).toMatchObject({ mode: "chat", inputCost: null, outputCost: null });
  });

  test("parses the public /v1/models list without treating owned_by as the provider", () => {
    const models = parseModels({
      data: [
        { id: "glm-5.3", owned_by: "openai", mode: "chat", max_input_tokens: 1_000_000, max_output_tokens: 128_000 },
        { id: "unused" },
      ],
    });
    expect(models).toEqual([
      expect.objectContaining({
        name: "glm-5.3",
        providers: [],
        mode: "chat",
        contextWindow: 1_000_000,
        maxOutput: 128_000,
      }),
      expect.objectContaining({ name: "unused", contextWindow: null, maxOutput: null }),
    ]);
  });

  test("multi-deployment aliases union serving providers in config order", async () => {
    const fetchImpl: FetchLike = async (input) => {
      if (String(input).endsWith("/v1/models")) {
        return Response.json({ data: [{ id: "glm-5.3" }] });
      }
      return Response.json({
        data: [
          { model_name: "glm-5.3", litellm_params: { model: "zai/glm-5.3" } },
          { model_name: "glm-5.3", litellm_params: { model: "openai/glm-5.3", api_base: "https://opencode.ai/zen/go/v1" } },
          { model_name: "q", litellm_params: { model: "openai/q", api_base: "https://api.routeway.ai/v1" } },
        ],
      });
    };
    const cfg = testConfig({ proxyUrl: "https://litellm.example/v1", proxyToken: "master" });
    const ok = await makeModelInfoFetcher(cfg, fetchImpl)();
    const glm = ok.models.find((m) => m.name === "glm-5.3");
    // primary deployment (zai prefix brand) first, fallback (host brand) second
    expect(glm?.providers).toEqual(["zai-coding", "opencode-go"]);
    expect(ok.models.find((m) => m.name === "q")?.providers).toEqual(["routeway"]);
  });

  test("only http(s) proxy URLs are fetched", () => {
    expect(proxyOrigin("")).toBeNull();
    expect(proxyOrigin("file:///etc/passwd")).toBeNull();
    expect(proxyOrigin("http://litellm:4000/")).toBe("http://litellm:4000");
    expect(proxyOrigin("https://litellm.example/v1")).toBe("https://litellm.example");
  });

  test("the public list is fetched without a token; /model/info failure still returns it", async () => {
    const calls: { url: string; authorization: string | null }[] = [];
    const fetchImpl: FetchLike = async (input, init) => {
      const headers = new Headers(init?.headers);
      const url = String(input);
      calls.push({ url, authorization: headers.get("authorization") });
      if (url.endsWith("/v1/models")) {
        return Response.json({
          data: [{ id: "listed", mode: "chat", max_input_tokens: 8000 }, { id: "enriched" }],
        });
      }
      return new Response("nope", { status: 401 });
    };
    const cfg = testConfig({ proxyUrl: "https://litellm.example/v1", proxyToken: "master" });
    const fetcher = makeModelInfoFetcher(cfg, fetchImpl);

    const ok = await fetcher();
    expect(ok.configured).toBe(true);
    expect(ok.models.map((m) => m.name)).toEqual(["listed", "enriched"]);
    expect(ok.models[0]).toMatchObject({ contextWindow: 8000, mode: "chat", providers: [] });
    expect(await fetcher()).toEqual(ok);
    expect(calls).toEqual([
      { url: "https://litellm.example/v1/models", authorization: null },
      { url: "https://litellm.example/model/info", authorization: "Bearer master" },
    ]);
  });

  test("a non-http proxy URL never calls fetch", async () => {
    let called = false;
    const fetcher = makeModelInfoFetcher(testConfig({ proxyUrl: "file:///tmp/x", proxyToken: "master" }), async () => {
      called = true;
      return new Response("no");
    });
    expect(await fetcher()).toEqual({ configured: false, models: [] });
    expect(called).toBe(false);
  });
});

describe("token mode", () => {
  let srv: Awaited<ReturnType<typeof startServer>>;
  beforeAll(async () => (srv = await startServer(testConfig({ token: "s3cret" }), { db: data.db })));
  afterAll(() => srv.stop());

  test.each(API)("GET %s requires the token", async (path) => {
    expect((await srv.get(path)).status).toBe(401);
    expect((await srv.get(`${path}&token=s3cret`)).status).toBe(401);
    expect((await srv.get(path, { headers: { Authorization: "Bearer s3cret" } })).status).toBe(200);
    expect((await srv.get(path, { headers: { Authorization: "Bearer wrong" } })).status).toBe(401);
  });

  test("HTML shells stay public", async () => {
    expect((await srv.get("/")).status).toBe(200);
  });
});

describe("login mode", () => {
  const cfg = testConfig({ user: "admin", password: "hunter2", token: "tok", trustProxy: true });
  let srv: Awaited<ReturnType<typeof startServer>>;
  beforeAll(async () => (srv = await startServer(cfg, { db: data.db, limiter: new RateLimiter(3) })));
  afterAll(() => srv.stop());

  test("anonymous API requests are rejected", async () => {
    for (const path of API) expect((await srv.get(path)).status).toBe(401);
    expect((await srv.get("/api/palette")).status).toBe(401);
    const s = await srv.get("/api/session");
    expect(s.status).toBe(401);
    expect(await s.json()).toEqual({ authenticated: false, mode: "login" });
  });

  test("bad credentials are 401", async () => {
    const h = { "X-Forwarded-For": "10.0.0.1" };
    expect((await login(srv, { username: "admin", password: "nope" }, h)).status).toBe(401);
    expect((await login(srv, { username: "root", password: "hunter2" }, h)).status).toBe(401);
  });

  test("login sets a browser-session cookie that authorizes the API", async () => {
    const res = await login(srv, { username: "admin", password: "hunter2" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/");
    const setCookie = res.headers.get("set-cookie")!;
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).not.toContain("Max-Age");
    expect(setCookie).not.toContain("Secure");
    const cookie = cookieOf(res);
    for (const path of API) expect((await srv.get(path, { headers: { Cookie: cookie } })).status).toBe(200);
  });

  test("remember me sets Max-Age; X-Forwarded-Proto https sets Secure", async () => {
    const res = await login(
      srv,
      { username: "admin", password: "hunter2", remember: "on" },
      { "X-Forwarded-Proto": "https" },
    );
    const setCookie = res.headers.get("set-cookie")!;
    expect(setCookie).toContain(`Max-Age=${30 * 86400}`);
    expect(setCookie).toContain("Secure");
  });

  test("repeated forwarding headers use the first value", async () => {
    const res = await login(
      srv,
      { username: "admin", password: "hunter2" },
      { "X-Forwarded-Proto": "https, http", "CF-Connecting-IP": "192.0.2.7, 10.0.0.1" },
    );
    expect(res.status).toBe(303);
    expect(res.headers.get("set-cookie")).toContain("Secure");
  });

  test("a forged cookie is rejected", async () => {
    const res = await srv.get("/api/summary", { headers: { Cookie: `dash_session=1.9999999999999.${"A".repeat(43)}` } });
    expect(res.status).toBe(401);
  });

  test("the bearer token works alongside login; a query token does not", async () => {
    expect((await srv.get("/api/summary?token=tok")).status).toBe(401);
    expect((await srv.get("/api/summary", { headers: { Authorization: "Bearer tok" } })).status).toBe(200);
  });

  test("a foreign Origin is rejected; a missing Origin is allowed", async () => {
    const foreign = await login(srv, { username: "admin", password: "hunter2" }, { Origin: "https://evil.example" });
    expect(foreign.status).toBe(403);
    const noOrigin = await login(srv, { username: "admin", password: "hunter2" });
    expect(noOrigin.status).toBe(303);
  });

  test("behind a trusted proxy, an https-Origin over a plain-http hop matches", async () => {
    const host = srv.server.url.host; // same host the proxy forwards
    const https = await login(srv, { username: "admin", password: "hunter2" }, {
      Origin: `https://${host}`,
      "X-Forwarded-Proto": "https",
    });
    expect(https.status).toBe(303);
    expect(https.headers.get("set-cookie")).toContain("Secure");
    const wrongScheme = await login(srv, { username: "admin", password: "hunter2" }, {
      Origin: `http://${host}`,
      "X-Forwarded-Proto": "https",
    });
    expect(wrongScheme.status).toBe(403);
  });

  test("a foreign Referer is rejected on logout", async () => {
    const logout = await srv.get("/api/logout", {
      method: "POST",
      headers: { Referer: "https://evil.example/phish" },
    });
    expect(logout.status).toBe(403);
  });

  test("an oversized login body is rejected before it is parsed", async () => {
    const res = await srv.get("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "username=admin&password=hunter2&pad=" + "x".repeat(9 * 1024),
    });
    expect(res.status).toBe(413);
  });

  test("logout clears the cookie", async () => {
    const res = await srv.get("/api/logout", { method: "POST" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/login");
    expect(res.headers.get("set-cookie")).toMatch(/dash_session=;.*(Max-Age=0|Expires=)/);
  });

  test("rate limiting is per forwarded client IP", async () => {
    const attacker = { "CF-Connecting-IP": "203.0.113.9" };
    for (let i = 0; i < 3; i++) {
      expect((await login(srv, { username: "admin", password: "x" }, attacker)).status).toBe(401);
    }
    expect((await login(srv, { username: "admin", password: "hunter2" }, attacker)).status).toBe(429);
    // another client behind the same proxy is unaffected
    const other = { "CF-Connecting-IP": "198.51.100.1" };
    expect((await login(srv, { username: "admin", password: "hunter2" }, other)).status).toBe(303);
  });
});

describe("session secret", () => {
  test("an explicit secret keeps sessions valid across password changes", async () => {
    const base = { user: "admin", sessionSecret: "fixed" };
    const a = await startServer(testConfig({ ...base, password: "one" }), { db: data.db });
    const cookie = cookieOf(await login(a, { username: "admin", password: "one" }));
    a.stop();
    const b = await startServer(testConfig({ ...base, password: "two" }), { db: data.db });
    expect((await b.get("/api/summary", { headers: { Cookie: cookie } })).status).toBe(200);
    b.stop();
  });

  test("a derived secret signs everyone out when the password changes", async () => {
    const a = await startServer(testConfig({ user: "admin", password: "one" }), { db: data.db });
    const cookie = cookieOf(await login(a, { username: "admin", password: "one" }));
    a.stop();
    const b = await startServer(testConfig({ user: "admin", password: "two" }), { db: data.db });
    expect((await b.get("/api/summary", { headers: { Cookie: cookie } })).status).toBe(401);
    b.stop();
  });
});

describe("events stream", () => {
  test("SSE streams a retry hint and is uncacheable", async () => {
    const srv = await startServer(testConfig(), { db: data.db });
    try {
      const res = await srv.get("/api/events");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      expect(res.headers.get("cache-control")).toContain("no-store");
      // read the first chunk, then close — the open stream must not hang the test
      const reader = res.body!.getReader();
      const { value, done } = await reader.read();
      expect(done).toBe(false);
      expect(new TextDecoder().decode(value!)).toContain("retry");
      await reader.cancel();
    } finally {
      srv.stop();
    }
  });

  test("an insert ticks the stream with the new id", async () => {
    const db = tempUsageDb();
    const srv = await startServer(testConfig(), { db: db.db });
    try {
      const res = await srv.get("/api/events");
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      // first chunk is the retry hint; the next is the change event for the seed row
      await reader.read();
      db.seed({ ts: iso(Date.now()), model: "alpha", prompt_tokens: 5, completion_tokens: 5 });
      let framed = "";
      for (let i = 0; i < 5 && !framed.includes("event: change"); i++) {
        const { value } = await reader.read();
        framed += dec.decode(value);
      }
      expect(framed).toContain("event: change");
      expect(framed).toContain('"id":');
      await reader.cancel();
    } finally {
      srv.stop();
      db.cleanup();
    }
  });

  test("events are gated in token mode", async () => {
    const srv = await startServer(testConfig({ token: "t" }), { db: data.db });
    try {
      expect((await srv.get("/api/events")).status).toBe(401);
    } finally {
      srv.stop();
    }
  });
});

describe("static brand assets", () => {
  let srv: Awaited<ReturnType<typeof startServer>>;
  beforeAll(async () => (srv = await startServer(testConfig(), { db: data.db })));
  afterAll(() => srv.stop());

  test("favicon, touch icon, og image and manifest are public", async () => {
    const cases: [string, string][] = [
      ["/favicon.svg", "image/svg+xml"],
      ["/apple-touch-icon.png", "image/png"],
      ["/og.png", "image/png"],
      ["/site.webmanifest", "application/manifest+json"],
    ];
    for (const [path, type] of cases) {
      const res = await srv.get(path);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain(type);
      expect(res.headers.get("cache-control")).toContain("max-age");
      expect((await res.text()).length).toBeGreaterThan(0);
    }
  });

  test("legacy /favicon.ico redirects to the svg", async () => {
    const res = await srv.get("/favicon.ico");
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe("/favicon.svg");
  });

  test("shells link the brand assets and the dashboard carries unfurl tags", async () => {
    const html = await (await srv.get("/")).text();
    // the bundler copies <link> assets to hashed chunk paths — match loosely
    expect(html).toMatch(/rel="icon" href="[^"]*favicon[^"]*\.svg"/);
    expect(html).toMatch(/rel="manifest" href="[^"]*webmanifest"/);
    expect(html).toContain('name="theme-color"');
    expect(html).toContain('property="og:image" content="https://');
    expect(html).toContain('name="twitter:card" content="summary_large_image"');
    const login = await (await srv.get("/login")).text();
    expect(login).toMatch(/rel="icon" href="[^"]*favicon[^"]*\.svg"/);
    expect(login).toContain("loginlogo");
    // the unfurl card lives on the dashboard shell only; login needs no og:url
    expect(login).not.toContain('property="og:');
  });
});
