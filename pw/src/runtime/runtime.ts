import { openBrowserPage, type PageLease } from "../acquire/browser";
import { acquireHttp } from "../acquire/http";
import {
  validateUrl,
  HostCooldowns,
  RateLimited,
} from "../acquire/network-policy";
import { createConnection } from "../engine/connection";
import { validatePlatform } from "../engine/process";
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
import { RuntimeAdmission } from "./admission";

export function createRuntime(options: RuntimeConfig = {}) {
  // Keep cache keys aligned with the launch profile for the runtime's lifetime.
  const config = { ...options };
  validatePlatform(config);
  const maxHttpConcurrency =
    config.maxHttpConcurrency === undefined
      ? 16
      : positive(config.maxHttpConcurrency, "maxHttpConcurrency");
  const maxBrowserConcurrency =
    config.maxBrowserConcurrency === undefined
      ? 4
      : positive(config.maxBrowserConcurrency, "maxBrowserConcurrency");
  const maxHostConcurrency =
    config.maxHostConcurrency === undefined
      ? 4
      : positive(config.maxHostConcurrency, "maxHostConcurrency");
  const admission = new RuntimeAdmission(
    maxHttpConcurrency,
    maxBrowserConcurrency,
    maxHostConcurrency,
  );
  const cooldowns = new HostCooldowns();
  const connection = createConnection(config);
  const leases = new Set<PageLease>();
  const shutdown = new AbortController();
  const state = new StateDatabase(config.statePath);
  const active = new Set<Promise<unknown>>();
  let closing: Promise<void> | undefined;

  function combine(signal?: AbortSignal) {
    return signal
      ? AbortSignal.any([shutdown.signal, signal])
      : shutdown.signal;
  }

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
    if (request.js && request.httpOnly)
      throw new ObxError(
        "INVALID_OPTION",
        "Conflicting js and httpOnly options",
      );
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

  function hostKey(url: string) {
    return validateUrl(url, config.allowPrivateNetwork)
      .hostname.toLowerCase()
      .replace(/\.$/, "");
  }

  async function open(
    request: ScrapeRequest,
    deadline: Deadline,
    actions: ActionReceipt[],
    recordId?: string,
    immediateRead = false,
  ) {
    await cooldowns.wait(new URL(request.url), deadline);
    const release = await admission.acquireBrowser(
      hostKey(request.url),
      deadline.signal(),
    );
    let lease: PageLease;
    try {
      lease = await openBrowserPage(
        connection,
        config,
        request,
        deadline,
        actions,
        state,
        recordId,
        immediateRead,
      );
    } catch (error) {
      release();
      throw error;
    }
    if (closing) {
      await lease.close();
      release();
      throw new ObxError("RUNTIME_CLOSED", "Runtime is closed");
    }
    const close = lease.close;
    lease.close = () => {
      leases.delete(lease);
      return close().finally(release);
    };
    leases.add(lease);
    return lease;
  }

  async function executeWork(
    input: ScrapeRequest,
    signal?: AbortSignal,
    recordId?: string,
  ): Promise<ScrapeResult> {
    const start = performance.now();
    const actions: ActionReceipt[] = [];
    const warnings: string[] = [];
    let deadline: Deadline | undefined;
    let attemptedBrowser = false;
    let escalatedMeta: { status?: number; finalUrl?: string } | undefined;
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
        !request.httpOnly &&
        (request.js ||
          request.actions?.length ||
          request.maxScrollSteps ||
          request.waitUntil ||
          request.page ||
          config.page ||
          config.proxy ||
          config.identity ||
          config.storageDir ||
          config.obeyRobots);
      if (!browserOnly) {
        const needsHtml = !!(
          request.schema ||
          request.includeTables ||
          request.includeMicrodata ||
          request.contentSelector !== undefined
        );
        const options = {
          ...request,
          cooldowns,
          preferHtml: needsHtml || request.preferHtml,
          structuredExtraction: needsHtml,
          allowPrivateNetwork: config.allowPrivateNetwork,
          probeMarkdownSiblings: needsHtml
            ? false
            : (request.probeMarkdownSiblings ?? config.probeMarkdownSiblings),
        };
        let result;
        const target = new URL(request.url);
        for (let attempt = 0; ; attempt++) {
          await cooldowns.wait(target, deadline);
          const release = await admission.acquireHttp(
            hostKey(request.url),
            deadline.signal(),
          );

          try {
            result = await acquireHttp(request.url, options, deadline);
            if (
              !("escalate" in result) &&
              (result.mode === "md-suffix" || result.mode === "llms-txt") &&
              evaluateQuality({ ...result, stage: "markdown-probe" }).state !==
                "ok"
            ) {
              result = await acquireHttp(
                request.url,
                { ...options, probeMarkdownSiblings: false },
                deadline,
              );
            }
            if (attempt && result.status === 429) throw new RateLimited(target);
            break;
          } catch (error) {
            if (
              !(error instanceof RateLimited) ||
              attempt ||
              error.url.origin !== target.origin
            )
              throw error;
            options.probeMarkdownSiblings = false;
          } finally {
            release();
          }
        }
        deadline.assertNotExpired();
        const source = "escalate" in result ? result.candidate : result;
        if (source) {
          const page = await deadline
            .run(() => project(source, request))
            .catch((error) => {
              if (
                "escalate" in result &&
                error instanceof ObxError &&
                error.code === "SELECTOR_MISS"
              )
                return;
              throw error;
            });
          if (
            page &&
            (!("escalate" in result) ||
              ((!request.schema || page.quality.state === "ok") &&
                (!request.includeTables || page.tables?.length) &&
                (!request.includeMicrodata || page.microdata?.items.length) &&
                (request.contentSelector === undefined || page.text.trim())))
          )
            return finish(
              outcome(
                request.url,
                start,
                actions,
                warnings,
                page,
                undefined,
                !!request.redactPII,
              ),
            );
        }
        if ("escalate" in result) {
          warnings.push(result.reason);
          escalatedMeta = { status: result.status, finalUrl: result.finalUrl };
        }
      }
      attemptedBrowser = true;
      const lease = await open(request, deadline, actions, recordId, true);
      try {
        return finish(
          outcome(
            request.url,
            start,
            actions,
            warnings,
            await lease.read(),
            undefined,
            !!request.redactPII,
          ),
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
        !!input.redactPII,
        failure instanceof RateLimited
          ? { status: 429, finalUrl: failure.url.href }
          : attemptedBrowser
            ? {
                acquisitionMode: "browser",
                status: escalatedMeta?.status ?? null,
                finalUrl: escalatedMeta?.finalUrl ?? null,
              }
            : undefined,
      );
    }
  }

  function execute(
    input: ScrapeRequest,
    signal?: AbortSignal,
    recordId?: string,
  ) {
    const task = executeWork(input, combine(signal), recordId);
    active.add(task);
    void task.finally(() => active.delete(task));
    return task;
  }

  async function openPage(input: ScrapeRequest) {
    const { request, deadline } = prepare(input);
    if (request.httpOnly)
      throw new ObxError("INVALID_OPTION", "openPage requires a browser");
    return open(request, deadline, []);
  }

  async function close() {
    shutdown.abort();
    await Promise.all([...leases].map((lease) => lease.close()));
    await connection.close();
    const drain = Promise.allSettled([...active]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      drain,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 2000);
      }),
    ]);
    clearTimeout(timer);
    state.close();
  }
  const runtime: JobRuntime = {
    timeoutMs: config.timeoutMs,
    state,
    signal: shutdown.signal,
    execute,
    scrape: (input, signal) => execute(input, signal),
    sitemapUrls: (request, signal) =>
      sitemapUrls(
        { ...request, timeoutMs: request.timeoutMs ?? config.timeoutMs },
        config.allowPrivateNetwork,
        combine(signal),
        cooldowns,
      ),
  };
  const api = {
    scrape: runtime.scrape,
    search: (request: SearchRequest, signal?: AbortSignal) =>
      searchWeb(
        api,
        {
          ...request,
          timeoutMs: request.timeoutMs ?? config.timeoutMs,
          maxBytes: request.maxBytes ?? config.maxBytes,
        },
        combine(signal),
      ),
    sitemapUrls: runtime.sitemapUrls,
    map: (request: MapRequest, signal?: AbortSignal) =>
      mapDomain(runtime, request, combine(signal)),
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
