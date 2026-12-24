import { parseHTML } from "linkedom";
import { rankByBM25 } from "../content/bm25";
import type { BatchItemResult } from "../jobs/batch";
import type { JobHandle } from "../jobs/frontier";
import { Deadline, ObxError, positive } from "../runtime/deadline";
import { normalizeUrl } from "./links";

const providers = ["exa", "firecrawl", "tinyfish"] as const;
type Provider = (typeof providers)[number];
export type SearchEngine = Provider | "ddg" | "searxng";
export type SearchLevel =
  `${Provider}-${"keyless" | "keyed"}` | "ddg" | "searxng";
const days = { day: 1, week: 7, month: 30, year: 365 };
export interface SearchRequest {
  query: string;
  engine?: SearchEngine;
  noFallback?: boolean;
  top?: number;
  site?: string[];
  exclude?: string[];
  lang?: string;
  freshness?: keyof typeof days;
  news?: boolean;
  fetch?: "never" | "auto" | "always";
  minSnippet?: number;
  timeoutMs?: number;
  maxBytes?: number;
  /** Called before contacting each provider. Rejection stops the whole search. */
  authorize?: (endpoint: string) => Promise<void>;
}
export interface SearchHit {
  url: string;
  title: string;
  snippet: string;
  content?: string;
  fetchError?: string;
}
export interface SearchResult {
  engine: SearchEngine;
  level: SearchLevel;
  results: SearchHit[];
  warnings: string[];
}
interface RpcResponse {
  id: 1;
  error?: { code?: number; message?: string; data?: unknown };
  result?: {
    [key: string]: unknown;
    content?: { text?: string }[];
    structuredContent?: unknown;
    isError?: boolean;
    _meta?: Record<string, unknown>;
  };
}

function response(payload: string): RpcResponse | undefined {
  if (!payload.trimStart().startsWith("{")) return;
  try {
    const value = JSON.parse(payload);
    if (
      value.id === 1 &&
      !("method" in value) &&
      ("result" in value || "error" in value)
    )
      return value;
  } catch {
    /* Ignore non-JSON events. */
  }
}

export function parseMcpResponse(body: string): RpcResponse | undefined {
  const direct = response(body);
  if (direct) return direct;
  for (const event of body.replace(/\r\n?/g, "\n").split("\n\n")) {
    const lines = event
      .split(/\r\n?|\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart());
    const joined = response(lines.join("\n"));
    if (joined) return joined;
    for (const line of lines) {
      const message = response(line);
      if (message) return message;
    }
  }
}

// A Streamable HTTP server can keep the connection alive after our response.
async function readBoundedText(res: Response, maxBytes: number) {
  const declared = Number(res.headers.get("content-length"));
  if (declared > maxBytes) {
    await res.body?.cancel();
    throw new ObxError(
      "BODY_TOO_LARGE",
      `Search response exceeds ${maxBytes} bytes`,
    );
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new ObxError(
          "BODY_TOO_LARGE",
          `Search response exceeds ${maxBytes} bytes`,
        );
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

async function readRpc(res: Response, maxBytes: number) {
  if (
    !res.headers.get("content-type")?.includes("text/event-stream") ||
    !res.body
  )
    return parseMcpResponse(await readBoundedText(res, maxBytes));
  const decoder = new TextDecoder();
  let pending = "";
  let total = 0;
  const reader = res.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return parseMcpResponse(pending + decoder.decode());
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new ObxError(
          "BODY_TOO_LARGE",
          `Search response exceeds ${maxBytes} bytes`,
        );
      }
      pending += decoder.decode(value, { stream: true });
      const events = pending.split(/\r?\n\r?\n|\r\r/);
      pending = events.pop()!;
      for (const event of events) {
        const message = parseMcpResponse(event);
        if (message) {
          void reader.cancel().catch(() => {});
          return message;
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

const clean = (value: unknown) =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
function entries(value: unknown): SearchHit[] {
  if (Array.isArray(value)) return value.flatMap(entries);
  if (!value || typeof value !== "object") return [];
  const row = value as Record<string, unknown>;
  if (typeof row.url === "string")
    return [
      {
        title: clean(row.title),
        url: row.url,
        snippet: clean(
          row.snippet ?? row.description ?? row.content ?? row.text,
        ),
      },
    ];
  return [row.data, row.results, row.web, row.news].flatMap(entries);
}

function textEntries(text: string): SearchHit[] {
  try {
    return entries(JSON.parse(text));
  } catch {
    /* Exa and Firecrawl also return labelled text. */
  }
  return text
    .split(/\r?\n---+\s*\n|\n(?=(?:\d+\.\s*)?Title:)/i)
    .flatMap((block) => {
      const link = /\[([^\]]+)\]\((https?:\/\/[^)]+)\)/.exec(block);
      const url = /^\s*URL:\s*(\S+)/im.exec(block)?.[1] ?? link?.[2];
      if (!url) return [];
      const title = /Title:[ \t]*(.*)/i.exec(block)?.[1] ?? link?.[1];
      const snippet =
        /^(?:Highlights|Description|Snippet|Text):\s*([\s\S]*)/im.exec(
          block,
        )?.[1] ?? (link ? block.slice(link.index + link[0].length) : "");
      return [{ url, title: clean(title), snippet: clean(snippet) }];
    });
}

function keywords(r: SearchRequest) {
  const sites = r.site?.map((s) => `site:${s}`).join(" OR ");
  return [
    r.query,
    sites && (r.site!.length > 1 ? `(${sites})` : sites),
    ...(r.exclude?.map((s) => `-site:${s}`) ?? []),
  ]
    .filter(Boolean)
    .join(" ");
}
function argsFor(provider: Provider, r: SearchRequest, page: number) {
  const { query, top, freshness, news, lang, site, exclude } = r;
  if (provider === "tinyfish")
    return {
      query,
      page,
      language: lang?.toLowerCase().split(/[-_]/).at(-1),
      include_domains: site?.join(","),
      exclude_domains: exclude?.join(","),
      recency_minutes: freshness && days[freshness] * 1440,
      domain_type: news ? "news" : undefined,
    };
  if (provider === "firecrawl")
    return {
      query,
      limit: top,
      lang,
      includeDomains: site,
      excludeDomains: exclude,
      sources: news ? ["news"] : undefined,
      tbs: freshness && `qdr:${freshness[0]}`,
    };
  const after =
    freshness &&
    new Date(Date.now() - days[freshness] * 86400000)
      .toISOString()
      .slice(0, 10);
  return {
    query: [
      keywords(r),
      news && "news",
      lang && `lang:${lang}`,
      after && `after:${after}`,
    ]
      .filter(Boolean)
      .join(" "),
    numResults: top,
  };
}

const MCP_V2_VERSION = "2026-07-28";
const MCP_V1_LATEST = "2025-11-25";
const CLIENT_INFO = { name: "obx", version: "0.1.0" };

const tool = {
  exa: "web_search_exa",
  firecrawl: "firecrawl_search",
  tinyfish: "search",
};
const notice = "You've hit Exa's free MCP rate limit";
async function mcp(
  endpoint: string,
  provider: Provider,
  key: string | undefined,
  request: SearchRequest,
  signal: AbortSignal,
  maxBytes: number,
) {
  const isV2 = provider === "firecrawl";
  const headers = new Headers({
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    "MCP-Protocol-Version": isV2 ? MCP_V2_VERSION : MCP_V1_LATEST,
  });
  if (key) {
    if (provider === "firecrawl") headers.set("Authorization", `Bearer ${key}`);
    else headers.set("x-api-key", key);
  } else if (provider === "tinyfish")
    headers.set("X-TinyFish-Access-Mode", "keyless");
  async function post(
    method: string,
    params: Record<string, unknown>,
    extraHeaders?: Record<string, string>,
  ) {
    const reqHeaders = new Headers(headers);
    if (extraHeaders) {
      for (const [k, v] of Object.entries(extraHeaders)) reqHeaders.set(k, v);
    }
    const payloadParams = isV2
      ? {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MCP_V2_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": CLIENT_INFO,
          },
        }
      : params;
    const res = await fetch(endpoint, {
      method: "POST",
      headers: reqHeaders,
      signal,
      redirect: "error",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: payloadParams,
      }),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new ObxError(
        res.status === 429 ? "RATE_LIMITED" : "HTTP_ERROR",
        `HTTP ${res.status}`,
      );
    }
    return res;
  }
  if (provider === "tinyfish" && key) {
    const res = await post("initialize", {
      protocolVersion: MCP_V1_LATEST,
      capabilities: {},
      clientInfo: CLIENT_INFO,
    });
    const session = res.headers.get("Mcp-Session-Id");
    await res.body?.cancel();
    if (!session) throw new ObxError("MCP_SESSION", "Missing session");
    headers.set("Mcp-Session-Id", session);
  }
  const hits = new Map<string, SearchHit>();
  const lastPage = provider === "tinyfish" && request.top ? 10 : 0;
  for (let page = 0; page <= lastPage; page++) {
    const res = await post(
      "tools/call",
      {
        name: tool[provider],
        arguments: argsFor(provider, request, page),
      },
      isV2
        ? { "Mcp-Method": "tools/call", "Mcp-Name": tool[provider] }
        : undefined,
    );
    const message = await readRpc(res, maxBytes);
    const result = message?.result;
    const texts =
      result?.content?.flatMap((item) =>
        typeof item?.text === "string" ? [item.text] : [],
      ) ?? [];
    if (
      provider === "exa" &&
      (message?.error?.message?.includes(notice) ||
        result?._meta?.["ai.exa/rateLimited"] === true ||
        texts.some((t) => t.trimStart().startsWith(notice)))
    )
      throw new ObxError("RATE_LIMITED", "Exa rate limited");
    if (!result || result.isError || message.error)
      throw new ObxError("MCP_ERROR", "Search request failed");
    const rows = [
      ...entries(result.structuredContent),
      ...texts.flatMap(textEntries),
    ];
    for (const row of rows) {
      const url = normalizeUrl(row.url);
      if (url && !hits.has(url)) hits.set(url, { ...row, url });
    }
    if (!rows.length || hits.size >= Math.min(100, request.top ?? 100)) break;
  }
  return [...hits.values()];
}

async function localSearch(
  endpoint: string,
  engine: "ddg" | "searxng",
  r: SearchRequest,
  signal: AbortSignal,
  maxBytes: number,
) {
  const url = new URL(endpoint);
  const ddg = engine === "ddg";
  if (!ddg && url.pathname === "/") url.pathname = "/search";
  const params = url.searchParams;
  params.set("q", keywords(r));
  if (!ddg) params.set("format", "json");
  if (r.lang) params.set(ddg ? "kl" : "language", r.lang);
  if (r.freshness)
    params.set(ddg ? "df" : "time_range", ddg ? r.freshness[0] : r.freshness);
  if (r.news) params.set(ddg ? "ia" : "categories", "news");
  const res = await fetch(url, { signal });
  if (!res.ok) {
    await res.body?.cancel();
    return [];
  }
  const text = await readBoundedText(res, maxBytes);
  if (!ddg) return entries(JSON.parse(text));
  const { document } = parseHTML(text);
  const links = Array.from(
    document.querySelectorAll("a.result__a, a.result-link"),
  );
  const snippets = document.querySelectorAll(
    ".result__snippet, .result-snippet",
  );
  return links.flatMap((a, i) => {
    const href = a.getAttribute("href");
    const link = href && URL.parse(href, url);
    if (!link) return [];
    return [
      {
        url: link.searchParams.get("uddg") || link.href,
        title: clean(a.textContent),
        snippet: clean(snippets[i]?.textContent),
      },
    ];
  });
}

interface SearchRuntime {
  batch(urls: string[]): JobHandle<BatchItemResult>;
}
export async function searchWeb(
  runtime: SearchRuntime,
  request: SearchRequest,
  signal = new AbortController().signal,
): Promise<SearchResult> {
  const {
    query,
    engine,
    fetch: mode = "never",
    minSnippet = 100,
    freshness,
  } = request;
  const limit = positive(request.top ?? 10, "top");
  const deadline = new Deadline(request.timeoutMs, signal);
  const maxBytes = positive(request.maxBytes ?? 4 * 1024 * 1024, "maxBytes");
  if (
    !query?.trim() ||
    (engine !== undefined &&
      ![...providers, "ddg", "searxng"].includes(engine)) ||
    !["never", "always", "auto"].includes(mode) ||
    !Number.isSafeInteger(minSnippet) ||
    minSnippet < 0 ||
    (freshness !== undefined && !Object.hasOwn(days, freshness))
  )
    throw new ObxError("INVALID_OPTION", "Invalid search query or options");
  const env = Bun.env;
  const endpoints = {
    exa: env.EXA_MCP_URL || "https://mcp.exa.ai/mcp",
    firecrawl: env.FIRECRAWL_MCP_URL || "https://mcp.firecrawl.dev/v2/mcp",
    tinyfish: env.TINYFISH_MCP_URL || "https://agent.tinyfish.ai/mcp",
    ddg: env.DDG_SEARCH_URL || "https://html.duckduckgo.com/html/",
    searxng: env.SEARXNG_URL,
  };
  const chain: { provider: SearchEngine; level: SearchLevel; key?: string }[] =
    [];
  for (const provider of providers)
    chain.push({ provider, level: `${provider}-keyless` });
  for (const provider of providers) {
    const key = env[`${provider.toUpperCase()}_API_KEY`];
    if (key) chain.push({ provider, level: `${provider}-keyed`, key });
  }
  chain.push(
    { provider: "ddg", level: "ddg" },
    { provider: "searxng", level: "searxng" },
  );
  const warnings: string[] = [];
  for (const { provider, level, key } of chain) {
    const endpoint = endpoints[provider];
    if (!endpoint || (engine && engine !== provider)) continue;
    deadline.assertNotExpired();
    await request.authorize?.(endpoint);
    const timeout = deadline.signal();
    const unique = new Map<string, SearchHit>();
    try {
      const rows =
        provider === "ddg" || provider === "searxng"
          ? await localSearch(endpoint, provider, request, timeout, maxBytes)
          : await mcp(endpoint, provider, key, request, timeout, maxBytes);
      for (const row of rows) {
        const url = normalizeUrl(row.url);
        if (url && !unique.has(url)) unique.set(url, { ...row, url });
      }
      if (!unique.size) warnings.push(`${level}: NO_RESULTS`);
    } catch (error) {
      if (deadline.remainingMs() === 0)
        throw new ObxError("DEADLINE_EXCEEDED", "Search deadline exceeded");
      if (error instanceof ObxError && error.code === "BODY_TOO_LARGE")
        throw error;
      signal.throwIfAborted();
      warnings.push(
        `${level}: ${error instanceof ObxError ? error.code : "SEARCH_FAILED"}`,
      );
    }
    if (!unique.size) {
      if (request.noFallback) break;
      continue;
    }
    const hits = [...unique.values()];
    const ranked = rankByBM25(
      query,
      hits.map((hit) => `${hit.title} ${hit.snippet}`),
    );
    const results = [
      ...new Set([...ranked.map((row) => hits[row.index]), ...hits]),
    ].slice(0, provider === "tinyfish" ? Math.min(limit, 100) : limit);
    const pages = results.filter(
      (hit) =>
        mode === "always" ||
        (mode === "auto" && hit.snippet.length < minSnippet),
    );
    if (pages.length) {
      const job = runtime.batch(pages.map((hit) => hit.url));
      for await (const { index, result, recordId } of job) {
        const hit = pages[index];
        if (result.ok)
          hit.content = result.content.markdown ?? result.content.text;
        else
          hit.fetchError =
            result.errors[0]?.code ?? result.quality?.reason ?? "FETCH_FAILED";
        job.ack(recordId);
      }
      signal.throwIfAborted();
    }
    return { engine: provider, level, results, warnings };
  }
  throw new ObxError(
    "SEARCH_FAILED",
    warnings.join(", ") || "No configured search provider",
  );
}
