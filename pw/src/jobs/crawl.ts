import { validateUrl } from "../acquire/network-policy";
import {
  extractLinks,
  normalizeUrl,
  type LinkOptions,
} from "../discovery/links";
import { ObxError, positive } from "../runtime/deadline";
import type { ScrapeRequest } from "../runtime/request";
import type { ScrapeResult } from "../runtime/result";
import { Receipts } from "../state/receipts";
import {
  job,
  validateJobOptions,
  type JobOptions,
  type JobRuntime,
} from "./frontier";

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
      | "js"
      | "httpOnly"
      | "warmup"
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

export function resumeCrawl(
  runtime: JobRuntime,
  runId: string,
  overrides: Omit<JobOptions, "runId"> = {},
) {
  const row = runtime.state.db
    .query<{ config_json: string }, [string]>(
      "SELECT config_json FROM runs WHERE run_id=? AND kind='crawl'",
    )
    .get(runId);
  if (!row) throw new ObxError("INVALID_RUN", "Unknown crawl run ID");
  const { start, options, include, exclude, ...saved } = JSON.parse(
    row.config_json,
  );
  function pattern(value: string) {
    const end = value.lastIndexOf("/");
    return new RegExp(value.slice(1, end), value.slice(end + 1));
  }
  const restore = (value?: string | string[]) =>
    Array.isArray(value)
      ? value.map(pattern)
      : value
        ? pattern(value)
        : undefined;
  return crawl(runtime, {
    ...options,
    ...saved,
    url: start,
    include: restore(include),
    exclude: restore(exclude),
    ...overrides,
    runId,
  });
}

export function crawl(runtime: JobRuntime, request: CrawlRequest) {
  validateJobOptions(request);
  positive(request.maxPages ?? 100, "maxPages");
  const requestedDepth = request.maxDepth ?? 5;
  if (requestedDepth !== 0) positive(requestedDepth, "maxDepth");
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
