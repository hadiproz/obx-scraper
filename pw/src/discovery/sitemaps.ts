import { Parser } from "htmlparser2";
import { rankByBM25 } from "../content/bm25";
import { Deadline, ObxError, positive } from "../runtime/deadline";
import {
  validateUrl,
  followRedirects,
  type HostCooldowns,
} from "../acquire/network-policy";
import { collectBody } from "../acquire/http";
import type { ScrapeRequest } from "../runtime/request";
import type { ScrapeResult } from "../runtime/result";
import {
  canonicalSeed,
  discoveryLinks,
  discoveryScope,
  linkFilter,
  normalizeUrl,
  type LinkOptions,
} from "./links";

export interface MapRequest extends LinkOptions {
  onWarning?: (message: string) => void;
  url: string;
  query?: string;
  maxUrls?: number;
  maxSitemapDepth?: number;
  maxSitemapBytes?: number;
  timeoutMs?: number;
  js?: boolean;
  httpOnly?: boolean;
  warmup?: boolean;
}
interface SitemapRequest extends MapRequest {
  seed?: string;
}
export interface MapRuntime {
  timeoutMs?: number;
  scrape(input: ScrapeRequest, signal?: AbortSignal): Promise<ScrapeResult>;
  sitemapUrls(input: SitemapRequest, signal?: AbortSignal): Promise<string[]>;
}

export function parseSitemap(xml: string, limit = 50000) {
  const urls: string[] = [];
  const stack: string[] = [];
  let index = false,
    loc = "";
  new Parser(
    {
      onopentag(name) {
        const tag = name.split(":").at(-1)!;
        if (!stack.length) index = tag === "sitemapindex";
        stack.push(tag);
        if (tag === "loc") loc = "";
      },
      ontext(text) {
        if (stack.at(-1) === "loc" && loc.length <= 8192) loc += text;
      },
      onclosetag() {
        const tag = stack.pop();
        if (
          tag === "loc" &&
          stack.length === 2 &&
          stack[0] === (index ? "sitemapindex" : "urlset") &&
          stack[1] === (index ? "sitemap" : "url") &&
          urls.length < limit &&
          loc.trim() &&
          loc.length <= 8192
        )
          urls.push(loc.trim());
      },
    },
    { xmlMode: true },
  ).end(xml.trimStart());
  return { index, urls };
}

export async function sitemapUrls(
  request: SitemapRequest,
  allowPrivate = false,
  signal?: AbortSignal,
  cooldowns?: HostCooldowns,
) {
  const root = validateUrl(request.url, allowPrivate);
  const deadline = new Deadline(request.timeoutMs, signal);
  const cap = positive(request.maxUrls ?? 5000, "maxUrls");
  const maxBytes = positive(
    request.maxSitemapBytes ?? 50 * 1024 * 1024,
    "maxSitemapBytes",
  );
  const maxDepth = request.maxSitemapDepth ?? 3;
  if (maxDepth !== 0) positive(maxDepth, "maxSitemapDepth");
  const start = discoveryScope(
    request.seed ?? root.href,
    root.href,
    request.entireDomain,
  );
  const scope = linkFilter(start, { entireDomain: request.entireDomain });
  const allowed = linkFilter(start, request);
  async function read(url: string, limit = maxBytes) {
    try {
      const hop = await followRedirects(
        new URL(url),
        { allowPrivateNetwork: allowPrivate, cooldowns },
        deadline,
        {},
        true,
      );
      if (!hop.response.ok) {
        await hop.response.body?.cancel();
        if (hop.response.status !== 404)
          request.onWarning?.(
            `Discovery request failed: HTTP ${hop.response.status}`,
          );
        return "";
      }
      let bytes = await collectBody(hop.response, limit);
      // HTTP content coding is already decoded; a gzip file still has its magic bytes.
      if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
        const decoded = new Blob([bytes])
          .stream()
          .pipeThrough(new DecompressionStream("gzip"));
        bytes = await deadline.run(() =>
          collectBody(new Response(decoded), limit, deadline.signal()),
        );
      }
      return new TextDecoder().decode(bytes);
    } catch (error) {
      deadline.assertNotExpired();
      request.onWarning?.(
        error instanceof ObxError && error.code === "BODY_TOO_LARGE"
          ? `Discovery response exceeds ${limit} bytes`
          : "Discovery request failed or invalid compressed body",
      );
      return "";
    }
  }
  const queue: { url: string; depth: number }[] = [];
  const seen = new Set<string>(),
    found = new Set<string>();
  function enqueue(value: string, base: string, depth: number) {
    const url = normalizeUrl(value, base);
    if (
      !url ||
      seen.has(url) ||
      !scope(url) ||
      seen.size >= 64 ||
      depth > maxDepth
    )
      return;
    seen.add(url);
    queue.push({ url, depth });
  }
  const robots = await read(root.origin + "/robots.txt", 2 * 1024 * 1024);
  for (const [, value] of robots.matchAll(/^[ \t]*sitemap:[ \t]*([^\s#]+)/gim))
    enqueue(value, root.origin, 0);
  enqueue("/sitemap.xml", root.origin, 0);
  for (const { url, depth } of queue) {
    deadline.assertNotExpired();
    const xml = await read(url);
    if (!xml) continue;
    const parsed = parseSitemap(xml);
    deadline.assertNotExpired();
    if (
      !parsed.urls.length &&
      !/<(?:[\w.-]+:)?(?:urlset|sitemapindex)\b[^>]*\/>/i.test(xml)
    )
      request.onWarning?.("No readable sitemap entries");
    for (const value of parsed.urls) {
      if (parsed.index) enqueue(value, url, depth + 1);
      else {
        const page = normalizeUrl(value, url);
        if (page && allowed(page)) found.add(page);
        if (found.size >= cap) return [...found];
      }
    }
  }
  return [...found];
}

export async function optionalSitemaps(
  runtime: MapRuntime,
  request: SitemapRequest,
  deadline: Deadline,
) {
  const timeoutMs = Math.max(
    1,
    Math.min(5000, Math.floor(deadline.timeout() / 3)),
  );
  const budget = new Deadline(timeoutMs, deadline.signal());
  try {
    return await budget.run(() =>
      runtime.sitemapUrls({ ...request, timeoutMs }, budget.signal()),
    );
  } catch (error) {
    deadline.assertNotExpired();
    if (error instanceof ObxError && error.code === "INVALID_OPTION")
      throw error;
    request.onWarning?.(
      budget.remainingMs()
        ? "Sitemap discovery failed"
        : "Sitemap discovery timed out",
    );
    return [];
  }
}

export async function mapDomain(
  runtime: MapRuntime,
  request: MapRequest,
  signal?: AbortSignal,
) {
  const limit = positive(request.maxUrls ?? 5000, "maxUrls");
  const seed = normalizeUrl(validateUrl(request.url, true).href)!;
  const deadline = new Deadline(request.timeoutMs ?? runtime.timeoutMs, signal);
  const page = await runtime.scrape(
    {
      url: request.url,
      timeoutMs: request.timeoutMs,
      onlyMainContent: false,
      probeMarkdownSiblings: false,
      preferHtml: true,
      js: request.js,
      httpOnly: request.httpOnly,
      warmup: request.warmup,
    },
    deadline.signal(),
  );
  const start = canonicalSeed(
    seed,
    page.state !== "failed" ? page.finalUrl : null,
    request.entireDomain,
  );
  const urls = await optionalSitemaps(
    runtime,
    {
      ...request,
      seed,
      url: start,
      onWarning: request.onWarning ?? console.warn,
    },
    deadline,
  );
  deadline.assertNotExpired();
  if (page.state === "failed" && !urls.length) {
    const issue = page.errors[0];
    throw new ObxError(
      issue?.code ?? "MAP_FAILED",
      issue?.message ?? "No reachable discovery source",
    );
  }
  const links = new Map<string, string>();
  if (linkFilter(start, request)(start)) links.set(start, "");
  for (const { url, anchor } of discoveryLinks(
    page,
    request,
    discoveryScope(seed, start, request.entireDomain),
  ))
    links.set(url, anchor);
  for (const url of urls) if (!links.has(url)) links.set(url, "");
  const keys = [...links.keys()];
  if (!request.query) return keys.slice(0, limit);
  const ranked = rankByBM25(
    request.query,
    keys.map((url) => `${new URL(url).pathname} ${links.get(url)}`),
  );
  return [...new Set([...ranked.map((row) => keys[row.index]), ...keys])].slice(
    0,
    limit,
  );
}
