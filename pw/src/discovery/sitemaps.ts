import { Parser } from "htmlparser2";
import { rankByBM25 } from "../content/bm25";
import { Deadline, ObxError, positive } from "../runtime/deadline";
import { validateUrl, followRedirects } from "../acquire/network-policy";
import { collectBody } from "../acquire/http";
import type { ScrapeRequest } from "../runtime/request";
import type { ScrapeResult } from "../runtime/result";
import {
  extractLinks,
  linkFilter,
  normalizeUrl,
  type LinkOptions,
} from "./links";

export interface MapRequest extends LinkOptions {
  url: string;
  query?: string;
  maxUrls?: number;
  maxSitemapDepth?: number;
  timeoutMs?: number;
  js?: boolean;
  httpOnly?: boolean;
  warmup?: boolean;
}
export interface MapRuntime {
  scrape(input: ScrapeRequest, signal?: AbortSignal): Promise<ScrapeResult>;
  sitemapUrls(input: MapRequest, signal?: AbortSignal): Promise<string[]>;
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
  request: MapRequest,
  allowPrivate = false,
  signal?: AbortSignal,
) {
  const root = validateUrl(request.url, allowPrivate);
  const deadline = new Deadline(request.timeoutMs, signal);
  const cap = positive(request.maxUrls ?? 5000, "maxUrls");
  const maxDepth = request.maxSitemapDepth ?? 3;
  if (maxDepth !== 0) positive(maxDepth, "maxSitemapDepth");
  const scope = linkFilter(root.href, { entireDomain: request.entireDomain });
  const allowed = linkFilter(root.href, request);
  async function read(url: string) {
    try {
      const hop = await followRedirects(
        new URL(url),
        { allowPrivateNetwork: allowPrivate },
        deadline,
        {},
        true,
      );
      if (!hop.response.ok) {
        await hop.response.body?.cancel();
        return "";
      }
      return new TextDecoder().decode(
        await collectBody(hop.response, 2 * 1024 * 1024),
      );
    } catch {
      deadline.assertNotExpired();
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
  const robots = await read(root.origin + "/robots.txt");
  for (const [, value] of robots.matchAll(/^[ \t]*sitemap:[ \t]*([^\s#]+)/gim))
    enqueue(value, root.origin, 0);
  enqueue("/sitemap.xml", root.origin, 0);
  for (const { url, depth } of queue) {
    deadline.assertNotExpired();
    const parsed = parseSitemap(await read(url));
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

export async function mapDomain(
  runtime: MapRuntime,
  request: MapRequest,
  signal?: AbortSignal,
) {
  const limit = positive(request.maxUrls ?? 5000, "maxUrls");
  const [page, urls] = await Promise.all([
    runtime.scrape(
      {
        url: request.url,
        timeoutMs: request.timeoutMs,
        onlyMainContent: false,
        probeMarkdownSiblings: false,
        js: request.js,
        httpOnly: request.httpOnly,
        warmup: request.warmup,
      },
      signal,
    ),
    runtime.sitemapUrls(request, signal),
  ]);
  if (page.state === "failed" && !urls.length) {
    const issue = page.errors[0];
    throw new ObxError(
      issue?.code ?? "MAP_FAILED",
      issue?.message ?? "No reachable discovery source",
    );
  }
  const links = new Map<string, string>();
  const start = normalizeUrl(request.url)!;
  if (linkFilter(start, request)(start)) links.set(start, "");
  for (const { url, anchor } of extractLinks(
    page.content.rawHtml ?? "",
    page.finalUrl ?? start,
    request,
    start,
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
