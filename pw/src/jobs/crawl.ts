import { validateUrl } from "../acquire/network-policy";
import {
  canonicalSeed,
  discoveryLinks,
  discoveryScope,
  normalizeUrl,
  type LinkOptions,
} from "../discovery/links";
import { optionalSitemaps } from "../discovery/sitemaps";
import { Deadline, ObxError, positive } from "../runtime/deadline";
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
  maxSitemapBytes?: number;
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
  let canonical =
    store.db
      .query<{ origin: string }, [string]>(
        "SELECT origin FROM crawl_seeds WHERE run_id=?",
      )
      .get(store.runId)?.origin ?? start;
  const started = performance.now();
  return job(runtime, store, {
    concurrency,
    runTimeoutMs,
    ordered: false,
    max: maxPages,
    query,
    async seed() {
      store.seed(() => store.enqueue(start));
    },
    async process(work, signal) {
      const { url, depth, record_id: recordId } = work;
      const result = await runtime.execute(
        {
          onlyMainContent: false,
          ...options,
          url,
          probeMarkdownSiblings: false,
          preferHtml: depth < maxDepth && maxPages > 1,
        },
        signal,
        recordId,
      );
      if (!depth && result.state !== "failed")
        canonical = canonicalSeed(start, result.finalUrl, entireDomain);
      const scope = discoveryScope(start, canonical, entireDomain);
      const links =
        depth < maxDepth ? discoveryLinks(result, request, scope) : [];
      let urls: string[] = [];
      if (!depth && sitemaps && maxDepth && maxPages > 1 && !signal.aborted) {
        const remaining =
          runTimeoutMs === undefined
            ? Infinity
            : Math.max(
                1,
                Math.ceil(runTimeoutMs - (performance.now() - started)),
              );
        const deadline = new Deadline(
          Math.min(options.timeoutMs ?? runtime.timeoutMs ?? 30000, remaining),
          signal,
        );
        urls = await optionalSitemaps(
          runtime,
          {
            ...request,
            seed: start,
            url: canonical,
            maxUrls: Math.min(50000, Math.max(2000, maxPages)),
            onWarning: (message) => result.warnings.push(message),
          },
          deadline,
        );
      }
      return {
        item: { url, depth, recordId, result },
        discover: () => {
          if (!depth)
            store.db
              .query("INSERT OR REPLACE INTO crawl_seeds VALUES (?,?)")
              .run(store.runId, new URL(canonical).origin);
          for (const url of urls) store.enqueue(url, 1);
          for (const link of links)
            store.enqueue(link.url, depth + 1, link.anchor);
        },
      };
    },
  });
}
