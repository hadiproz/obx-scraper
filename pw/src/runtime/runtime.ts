import { openBrowserPage, type PageLease } from "../acquire/browser";
import { acquireHttp } from "../acquire/http";
import { validateUrl } from "../acquire/network-policy";
import { createConnection } from "../engine/connection";
import type { ActionReceipt } from "../engine/actions";
import { Deadline, ObxError, positive } from "./deadline";
import type { RuntimeConfig, ScrapeRequest } from "./request";
import { outcome, type ScrapeResult } from "./result";
import { project } from "./project";
import { evaluateQuality } from "../content/quality";
import { StateDatabase } from "../state/database";
import { cached, cacheKey, saveResult } from "../state/cache";
import { batch } from "../jobs/batch";
import { searchWeb, type SearchRequest } from "../discovery/search";
import { crawl, resumeCrawl, type CrawlRequest } from "../jobs/crawl";
import type { JobOptions, JobRuntime } from "../jobs/frontier";
import { mapDomain, sitemapUrls, type MapRequest } from "../discovery/sitemaps";

export function createRuntime(config: RuntimeConfig = {}) {
  const connection = createConnection(config);
  const leases = new Set<PageLease>();
  const shutdown = new AbortController();
  const state = new StateDatabase(config.statePath);
  let closing: Promise<void> | undefined;

  function prepare(input: ScrapeRequest, signal?: AbortSignal) {
    if (shutdown.signal.aborted)
      throw new ObxError("RUNTIME_CLOSED", "Runtime is closed");
    connection.assertOpen();
    const deadline = new Deadline(
      input.timeoutMs ?? config.timeoutMs,
      signal ?? shutdown.signal,
    );
    validateUrl(input.url, config.allowPrivateNetwork);
    const request = {
      ...input,
      maxBytes: input.maxBytes ?? config.maxBytes,
      maxNodes: input.maxNodes ?? config.maxNodes,
    };
    if (request.maxBytes !== undefined) positive(request.maxBytes, "maxBytes");
    if (request.maxNodes !== undefined) positive(request.maxNodes, "maxNodes");
    if (
      request.maxAgeMs !== undefined &&
      (!Number.isSafeInteger(request.maxAgeMs) || request.maxAgeMs < 0)
    )
      throw new ObxError("INVALID_OPTION", "Invalid maxAgeMs");
    if (request.maxScrollSteps !== undefined && request.maxScrollSteps !== 0)
      positive(request.maxScrollSteps, "maxScrollSteps");
    return { request, deadline };
  }

  async function open(
    request: ScrapeRequest,
    deadline: Deadline,
    actions: ActionReceipt[],
    recordId?: string,
  ) {
    const lease = await openBrowserPage(
      connection,
      config,
      request,
      deadline,
      actions,
      state,
      recordId,
    );
    if (closing) {
      await lease.close();
      throw new ObxError("RUNTIME_CLOSED", "Runtime is closed");
    }
    const close = lease.close;
    lease.close = () => {
      leases.delete(lease);
      return close();
    };
    leases.add(lease);
    return lease;
  }

  async function execute(
    input: ScrapeRequest,
    signal?: AbortSignal,
    recordId?: string,
  ): Promise<ScrapeResult> {
    const start = performance.now();
    const actions: ActionReceipt[] = [];
    const warnings: string[] = [];
    let deadline: Deadline | undefined;
    try {
      const operation = prepare(input, signal);
      deadline = operation.deadline;
      const { request } = operation;
      const key = cacheKey(request, config);
      if (key) {
        const hit = cached(state, key, request.maxAgeMs!);
        if (hit) return { ...hit, requestedUrl: input.url };
      }
      function finish(result: ScrapeResult) {
        if (key && !shutdown.signal.aborted) saveResult(state, key, result);
        return result;
      }
      const browserOnly =
        request.js ||
        request.actions?.length ||
        request.maxScrollSteps ||
        request.waitUntil ||
        request.page ||
        config.page ||
        config.proxy ||
        config.obeyRobots;
      if (!browserOnly) {
        const needsHtml = !!(
          request.schema ||
          request.includeTables ||
          request.includeMicrodata ||
          request.contentSelector !== undefined
        );
        const options = {
          ...request,
          format: needsHtml ? ("json" as const) : request.format,
          allowPrivateNetwork: config.allowPrivateNetwork,
          probeMarkdownSiblings: needsHtml
            ? false
            : (request.probeMarkdownSiblings ?? config.probeMarkdownSiblings),
        };
        let result = await acquireHttp(request.url, options, deadline);
        if (
          !("escalate" in result) &&
          (result.mode === "md-suffix" || result.mode === "llms-txt") &&
          evaluateQuality({ ...result, stage: "markdown-probe" }).state !== "ok"
        ) {
          result = await acquireHttp(
            request.url,
            { ...options, probeMarkdownSiblings: false },
            deadline,
          );
        }
        deadline.assertNotExpired();
        if (!("escalate" in result)) {
          const source = result;
          return finish(
            outcome(
              request.url,
              start,
              actions,
              warnings,
              await deadline.run(() => project(source, request)),
            ),
          );
        }
        warnings.push(result.reason);
      }
      const lease = await open(request, deadline, actions, recordId);
      try {
        return finish(
          outcome(request.url, start, actions, warnings, await lease.read()),
        );
      } finally {
        await lease.close();
      }
    } catch (error) {
      const failure =
        deadline?.remainingMs() === 0 ||
        (error instanceof Error && error.name === "TimeoutError")
          ? new ObxError("DEADLINE_EXCEEDED", "Operation deadline exceeded")
          : error;
      const requested = URL.parse(input.url);
      return outcome(
        requested?.username || requested?.password ? "[redacted]" : input.url,
        start,
        actions,
        warnings,
        undefined,
        failure,
      );
    }
  }

  async function openPage(input: ScrapeRequest) {
    const { request, deadline } = prepare(input);
    return open(request, deadline, []);
  }

  async function close() {
    shutdown.abort();
    await Promise.all([...leases].map((lease) => lease.close()));
    await connection.close();
    state.close();
  }
  const runtime: JobRuntime = {
    state,
    signal: shutdown.signal,
    execute,
    scrape: (input) => execute(input),
    sitemapUrls: (request, signal) =>
      sitemapUrls(
        { ...request, timeoutMs: request.timeoutMs ?? config.timeoutMs },
        config.allowPrivateNetwork,
        signal ?? shutdown.signal,
      ),
  };
  const api = {
    scrape: runtime.scrape,
    search: (request: SearchRequest) =>
      searchWeb(api, request, shutdown.signal),
    sitemapUrls: runtime.sitemapUrls,
    map: (request: MapRequest) => mapDomain(runtime, request),
    batch: (
      requests: readonly (ScrapeRequest | string)[],
      options?: JobOptions,
    ) => batch(runtime, requests, options),
    crawl: (request: CrawlRequest) => crawl(runtime, request),
    resumeCrawl: (runId: string, options?: Omit<JobOptions, "runId">) =>
      resumeCrawl(runtime, runId, options),
    openPage,
    stats: connection.stats,
    close: () => (closing ??= close()),
  };
  return api;
}

export type Runtime = ReturnType<typeof createRuntime>;
