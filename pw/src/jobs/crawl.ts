import { validateUrl } from "../acquire/network-policy";
import {
  extractLinks,
  normalizeUrl,
  type LinkOptions,
} from "../discovery/links";
import { positive } from "../runtime/deadline";
import type { ScrapeRequest } from "../runtime/request";
import type { ScrapeResult } from "../runtime/result";
import { Receipts } from "../state/receipts";
import { job, type JobOptions, type JobRuntime } from "./frontier";

export interface CrawlRequest
  extends
    LinkOptions,
    JobOptions,
    Pick<
      ScrapeRequest,
      | "url"
      | "timeoutMs"
      | "maxAgeMs"
      | "onlyMainContent"
      | "maxBytes"
      | "maxNodes"
      | "format"
      | "query"
    > {
  maxPages?: number;
  maxDepth?: number;
  sitemaps?: boolean;
}
export interface CrawlItemResult {
  recordId: string;
  url: string;
  depth: number;
  result: ScrapeResult;
}

export function crawl(runtime: JobRuntime, request: CrawlRequest) {
  const {
    runId,
    concurrency,
    runTimeoutMs,
    query,
    maxDepth = 5,
    maxPages = 100,
    sitemaps = true,
    include,
    exclude,
    entireDomain,
    url,
    ...options
  } = request;
  const start = normalizeUrl(validateUrl(url, true).href)!;
  positive(maxPages, "maxPages");
  if (maxDepth !== 0) positive(maxDepth, "maxDepth");
  const config = JSON.stringify(
    {
      start,
      maxDepth,
      maxPages,
      query,
      sitemaps,
      include,
      exclude,
      entireDomain,
      options,
    },
    (_, v) => (v instanceof RegExp ? v.toString() : v),
  );
  const store = new Receipts<CrawlItemResult>(
    runtime.state,
    runId ?? crypto.randomUUID(),
    "crawl",
    config,
  );
  return job(runtime, store, {
    concurrency,
    runTimeoutMs,
    ordered: false,
    max: maxPages,
    query,
    async seed(signal) {
      const urls =
        sitemaps && maxDepth && maxPages > 1
          ? await runtime.sitemapUrls(
              {
                ...request,
                maxUrls: Math.min(50000, Math.max(2000, maxPages)),
              },
              signal,
            )
          : [];
      if (!signal.aborted)
        store.seed(() => {
          store.enqueue(start);
          for (const url of urls) store.enqueue(url, 1);
        });
    },
    async process(work, signal) {
      const { url, depth, record_id: recordId } = work;
      const result = await runtime.execute(
        {
          onlyMainContent: false,
          ...options,
          url,
          probeMarkdownSiblings: false,
        },
        signal,
        recordId,
      );
      const links =
        depth < maxDepth && result.content.rawHtml && result.state !== "failed"
          ? extractLinks(
              result.content.rawHtml,
              result.finalUrl ?? url,
              request,
              start,
            )
          : [];
      return {
        item: { url, depth, recordId, result },
        discover: () => {
          for (const link of links)
            store.enqueue(link.url, depth + 1, link.anchor);
        },
      };
    },
  });
}
