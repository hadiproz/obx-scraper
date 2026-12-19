import { afterAll, beforeEach, expect, test } from "bun:test";
import { createRuntime, parseMcpResponse } from "../src";

const calls: {
  level: string;
  headers: Headers;
  method: string;
  name: string;
  args: Record<string, unknown>;
  protocolVersion?: string;
  meta?: Record<string, unknown>;
}[] = [];
let respond: (call: (typeof calls)[number]) => Response | Promise<Response>;
const runtime = createRuntime({
  statePath: ":memory:",
  allowPrivateNetwork: true,
});
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname.startsWith("/page"))
      return new Response(
        `<html><body><main>${"Local content for this page. ".repeat(8)}</main></body></html>`,
        { headers: { "content-type": "text/html" } },
      );
    const provider = pathname.slice(1);
    const headers = req.headers;
    const body = req.method === "POST" ? await req.json() : {};
    const keyed = headers.has("authorization") || headers.has("x-api-key");
    const level =
      req.method === "POST"
        ? `${provider}-${keyed ? "keyed" : "keyless"}`
        : provider;
    const call = {
      level,
      headers,
      method: body.method,
      name: body.params?.name,
      args: body.params?.arguments,
      protocolVersion: body.params?.protocolVersion,
      meta: body.params?._meta,
    };
    calls.push(call);
    if (body.method === "initialize")
      return Response.json(
        { id: 1, result: {} },
        { headers: { "Mcp-Session-Id": "local-session" } },
      );
    return respond(call);
  },
});
const base = `http://127.0.0.1:${server.port}`;
const env: Record<string, string> = {
  EXA_MCP_URL: base + "/exa",
  FIRECRAWL_MCP_URL: base + "/firecrawl",
  TINYFISH_MCP_URL: base + "/tinyfish",
  DDG_SEARCH_URL: base + "/ddg",
  SEARXNG_URL: base + "/searxng",
  EXA_API_KEY: "test-exa",
  FIRECRAWL_API_KEY: "test-fire",
  TINYFISH_API_KEY: "test-fish",
};
const original = Object.fromEntries(
  Object.keys(env).map((k) => [k, Bun.env[k]]),
);
const levels = () =>
  calls.filter((c) => c.method !== "initialize").map((c) => c.level);
const fail = () =>
  new Response("You've hit Exa's free MCP rate limit", { status: 429 });
const rpc = (text: string, meta = {}) =>
  Response.json({
    jsonrpc: "2.0",
    id: 1,
    result: { _meta: meta, content: [{ type: "text", text }] },
  });
beforeEach(() => {
  Object.assign(Bun.env, env);
  calls.length = 0;
  respond = fail;
});
afterAll(async () => {
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete Bun.env[key];
    else Bun.env[key] = value;
  }
  await runtime.close();
  server.stop(true);
});

test("MCP accepts only the response with id 1, including multi-line SSE", () => {
  expect(parseMcpResponse('{"id":1,"error":{"code":100}}')).toEqual({
    id: 1,
    error: { code: 100 },
  });
  expect(parseMcpResponse('{"id":9,"result":{}}')).toBeUndefined();
  expect(
    parseMcpResponse(
      'event: message\r\ndata: {"method":"ping","id":1}\r\n\r\ndata: {"method":"progress"}\n\ndata: {"id":4,"result":{}}\n\ndata:{"id":1,\r\ndata: "result":{"ok":true}}\r\n\r\n',
    ),
  ).toEqual({ id: 1, result: { ok: true } });
});
test("exhausts every free MCP before spending keys, then DDG and SearXNG", async () => {
  respond = (c) =>
    c.level === "searxng"
      ? Response.json({ results: [{ url: base, content: "last" }] })
      : fail();
  const result = await runtime.search({ query: "local" });
  expect(result.level).toBe("searxng");
  expect(result.results[0].snippet).toBe("last");
  expect(result.warnings[0]).toContain("RATE_LIMITED");
  expect(levels()).toEqual([
    "exa-keyless",
    "firecrawl-keyless",
    "tinyfish-keyless",
    "exa-keyed",
    "firecrawl-keyed",
    "tinyfish-keyed",
    "ddg",
    "searxng",
  ]);
  expect(calls[2].headers.get("X-TinyFish-Access-Mode")).toBe("keyless");
  expect(calls[3].headers.get("x-api-key")).toBe("test-exa");
  expect(calls[4].headers.get("Authorization")).toBe("Bearer test-fire");
  expect(calls[5].headers.get("x-api-key")).toBe("test-fish");
  for (const call of calls) {
    const version = call.headers.get("MCP-Protocol-Version");
    if (call.level.startsWith("firecrawl-")) {
      expect(version).toBe("2026-07-28");
      expect(call.headers.get("Mcp-Method")).toBe("tools/call");
      expect(call.headers.get("Mcp-Name")).toBe("firecrawl_search");
      expect(call.meta?.["io.modelcontextprotocol/protocolVersion"]).toBe(
        "2026-07-28",
      );
    } else if (/^(exa|tinyfish)-/.test(call.level)) {
      expect(version).toBe("2025-11-25");
    }
  }
});
test("Exa metadata rejects plausible hits before Firecrawl search-only parsing", async () => {
  respond = (c) =>
    c.level.startsWith("exa")
      ? rpc(`Title: wrong\nURL: ${base}`, { "ai.exa/rateLimited": true })
      : rpc(
          JSON.stringify({
            data: {
              web: [{ title: "A", url: base + "/a", description: "Good" }],
            },
          }),
        );
  const data = await runtime.search({ query: "local" });
  expect(data.level).toBe("firecrawl-keyless");
  expect(data.results).toEqual([
    { title: "A", url: base + "/a", snippet: "Good" },
  ]);
  expect(calls.map((c) => c.name)).toEqual([
    "web_search_exa",
    "firecrawl_search",
  ]);
  expect(calls[1].args).toEqual({ query: "local" });
});
test("pinning and noFallback respect level boundaries, skipping unset keys", async () => {
  respond = (c) =>
    c.level === "exa-keyless"
      ? rpc(`You've hit Exa's free MCP rate limit\nURL: ${base}`)
      : rpc(`Title: Good\nURL: ${base}\nHighlights:\nPage snippet`);
  const result = await runtime.search({ query: "local", engine: "exa" });
  expect(result.level).toBe("exa-keyed");
  expect(result.results[0].snippet).toBe("Page snippet");
  expect(levels()).toEqual(["exa-keyless", "exa-keyed"]);
  calls.length = 0;
  await expect(
    runtime.search({ query: "local", noFallback: true }),
  ).rejects.toThrow("RATE_LIMITED");
  expect(levels()).toEqual(["exa-keyless"]);
  calls.length = 0;
  delete Bun.env.EXA_API_KEY;
  await expect(
    runtime.search({ query: "local", engine: "exa" }),
  ).rejects.toThrow();
  expect(levels()).toEqual(["exa-keyless"]);
});
test("TinyFish initializes once, paginates in session and caps at 100", async () => {
  respond = (c) =>
    c.level.endsWith("keyless")
      ? fail()
      : rpc(
          JSON.stringify({
            results: Array.from({ length: 10 }, (_, i) => ({
              url: `${base}/page${c.args.page}-${i}`,
              title: "Page",
            })),
          }),
        );
  const result = await runtime.search({
    query: "local",
    engine: "tinyfish",
    top: 150,
    lang: "us-en",
    freshness: "day",
    news: true,
    site: ["a.com", "b.com"],
  });
  expect(result.results.length).toBe(100);
  expect(calls[1].method).toBe("initialize");
  expect(calls[1].level).toBe("tinyfish-keyed");
  expect(calls[1].protocolVersion).toBe("2025-11-25");
  expect(calls.slice(2).map((c) => c.args.page)).toEqual([
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9,
  ]);
  expect(calls[2].args).toMatchObject({
    language: "en",
    recency_minutes: 1440,
    include_domains: "a.com,b.com",
    domain_type: "news",
  });
  expect(
    calls
      .slice(2)
      .every((c) => c.headers.get("Mcp-Session-Id") === "local-session"),
  ).toBe(true);
});
test("BM25 CJK sorting, URL dedup and ordered local batch for always and auto", async () => {
  respond = () =>
    rpc(
      JSON.stringify([
        { title: "First", url: base + "/page1", description: "x".repeat(100) },
        { title: "日本語", url: base + "/page2#top" },
        { title: "Duplicate", url: base + "/page2" },
      ]),
    );
  const original = runtime.batch;
  const batches: unknown[] = [];
  runtime.batch = (requests, options) => {
    batches.push(requests);
    return original(requests, options);
  };
  try {
    const result = await runtime.search({ query: "日本", fetch: "always" });
    expect(result.results.map((row) => row.title)).toEqual(["日本語", "First"]);
    expect(result.results[0].content).toContain("Local content");
    await runtime.search({ query: "日本", fetch: "auto" });
    expect(batches).toEqual([
      [base + "/page2", base + "/page1"],
      [base + "/page2"],
    ]);
  } finally {
    runtime.batch = original;
  }
});
test("DDG HTML and lite links unwrap redirects", async () => {
  respond = () =>
    new Response(
      `<a class="result-link" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(base + "/page1")}">Article</a><div class="result-snippet">Summary</div>`,
    );
  expect(
    (await runtime.search({ query: "local", engine: "ddg" })).results,
  ).toEqual([{ title: "Article", snippet: "Summary", url: base + "/page1" }]);
});

test("search provider chains share the configured timeout budget", async () => {
  respond = async (call) => {
    if (call.level === "exa-keyless") await Bun.sleep(100);
    return rpc(`Title: Good\nURL: ${base}\nSnippet: result`);
  };
  const started = performance.now();
  await expect(
    runtime.search({ query: "local", engine: "exa", timeoutMs: 30 }),
  ).rejects.toMatchObject({ code: "DEADLINE_EXCEEDED" });
  expect(performance.now() - started).toBeLessThan(250);
  expect(levels()).toEqual(["exa-keyless"]);
  calls.length = 0;
  const configured = createRuntime({ timeoutMs: 30 });
  try {
    await expect(
      configured.search({ query: "local", engine: "exa" }),
    ).rejects.toMatchObject({ code: "DEADLINE_EXCEEDED" });
    expect(levels()).toEqual(["exa-keyless"]);
  } finally {
    await configured.close();
  }
});

test("search response bodies enforce the configured byte cap", async () => {
  respond = () => new Response("x".repeat(1024));
  await expect(
    runtime.search({
      query: "local",
      engine: "ddg",
      maxBytes: 128,
    }),
  ).rejects.toMatchObject({ code: "BODY_TOO_LARGE" });
  expect(levels()).toEqual(["ddg"]);
  calls.length = 0;
  respond = () =>
    new Response(`data: {"id":1,"result":{}}\n\n${"x".repeat(1024)}`, {
      headers: { "content-type": "text/event-stream" },
    });
  await expect(
    runtime.search({ query: "local", engine: "exa", maxBytes: 128 }),
  ).rejects.toMatchObject({ code: "BODY_TOO_LARGE" });
  expect(levels()).toEqual(["exa-keyless"]);
});
