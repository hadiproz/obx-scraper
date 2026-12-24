import type { Route } from "playwright-core";
import { resolveTarget, validateUrl } from "./network-policy";
import { project, type PageRead } from "../runtime/project";
import type { Connection } from "../engine/connection";
import {
  executeAction,
  type Action,
  type ActionReceipt,
} from "../engine/actions";
import { capture } from "../engine/capture";
import type { SemanticOptions } from "../engine/semantics";
import { observePage, type Observation } from "../targets/observe";
import type { StateDatabase } from "../state/database";
import { Deadline, ObxError } from "../runtime/deadline";
import type { RuntimeConfig, ScrapeRequest } from "../runtime/request";
import { isBotBlock } from "./bot-block";

export interface PageLease {
  shot(options: {
    pdf?: boolean;
    fullPage?: boolean;
    waitMs?: number;
  }): Promise<Uint8Array>;
  read(): Promise<PageRead>;
  observe<T extends boolean = false>(
    options?: SemanticOptions & { recipes?: T },
  ): Promise<T extends true ? Observation : string>;
  act(action: Action): Promise<ActionReceipt>;
  readonly actions: readonly ActionReceipt[];
  close(): Promise<void>;
}

const tracker =
  /(^|\.)(?:doubleclick\.net|google-analytics\.com|googletagmanager\.com|connect\.facebook\.net|hotjar\.com|segment\.io)$/i;

export async function openBrowserPage(
  connection: Connection,
  config: RuntimeConfig,
  request: ScrapeRequest,
  deadline: Deadline,
  actions: ActionReceipt[],
  state: StateDatabase,
  recordId?: string,
): Promise<PageLease> {
  const allowPrivate = config.allowPrivateNetwork ?? false;
  const url = validateUrl(request.url, allowPrivate);
  await resolveTarget(url, allowPrivate, deadline);
  const { page, release } = await connection.acquire(deadline, request.page);
  const owned = !request.page && !config.page;
  let closed: Promise<void> | undefined;
  let status: number | null = null;
  function check() {
    connection.assertOpen();
    if (closed) throw new ObxError("LEASE_CLOSED", "Page lease is closed");
    deadline.assertNotExpired();
  }
  async function guard(route: Route) {
    try {
      const target = validateUrl(route.request().url(), allowPrivate);
      if (
        (request.blockTrackers ?? config.blockTrackers) &&
        tracker.test(target.hostname)
      )
        return await route.abort();
      await resolveTarget(target, allowPrivate, deadline);
      await route.fallback();
    } catch {
      await route.abort().catch(() => {});
    }
  }
  async function bounded(task: Promise<unknown>, timeoutMs = 250) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      task.catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
    clearTimeout(timer);
  }
  const cancelPage = () => {
    if (owned) void bounded(page.close(), 150);
  };
  deadline.signal().addEventListener("abort", cancelPage, { once: true });
  async function cleanup() {
    deadline.signal().removeEventListener("abort", cancelPage);
    await bounded(page.unroute("**/*", guard));
    await bounded(release());
  }
  const lease: PageLease = {
    async shot({ pdf, fullPage, waitMs }) {
      check();
      if (waitMs)
        await deadline.run(() =>
          Bun.sleep(Math.min(waitMs, deadline.timeout())),
        );
      return deadline.run(() =>
        pdf
          ? page.pdf({ printBackground: true })
          : page.screenshot({
              type: "png",
              fullPage,
              timeout: deadline.timeout(),
            }),
      );
    },
    actions,
    close: () => (closed ??= cleanup()),
    async act(action) {
      check();
      const receipt = await executeAction(page, action, deadline, {
        state,
        identityKey: request.identityKey ?? config.identityKey,
        ticketId: recordId && `${recordId}/${actions.length}`,
      });
      actions.push(receipt);
      return receipt;
    },
    async observe<T extends boolean = false>(
      options: SemanticOptions & { recipes?: T } = {},
    ) {
      check();
      const result = await deadline.run(() =>
        observePage(page, {
          ...options,
          timeout: Math.min(options.timeout ?? Infinity, deadline.timeout()),
        }),
      );
      return (options.recipes ? result : result.snapshot) as T extends true
        ? Observation
        : string;
    },
    async read() {
      check();
      const {
        url: finalUrl,
        bytes,
        ...document
      } = await capture(page, request, deadline);
      validateUrl(finalUrl, allowPrivate);
      return deadline.run(() =>
        project(
          {
            ...document,
            mode: "browser",
            finalUrl,
            status,
            contentType: "text/html",
            transportBytes: null,
            documentBytes: bytes,
          },
          request,
        ),
      );
    },
  };
  try {
    await deadline.run(() => page.route("**/*", guard));
    if (request.viewport)
      await deadline.run(() => page.setViewportSize(request.viewport!));
    const response = await deadline.run(() =>
      page.goto(url.href, {
        timeout: deadline.timeout(),
        waitUntil: request.waitUntil ?? "load",
      }),
    );
    status = response?.status() ?? null;
    validateUrl(page.url(), allowPrivate);
    if (
      request.warmup !== false &&
      url.pathname !== "/" &&
      deadline.remainingMs() > 5000
    ) {
      const blocked =
        status === 403 ||
        isBotBlock((await capture(page, request, deadline)).rawHtml);
      if (blocked && deadline.remainingMs() > 5000) {
        const origin = url.origin;
        await deadline.run(() =>
          page.goto(`${origin}/`, {
            timeout: deadline.timeout(),
            waitUntil: "domcontentloaded",
          }),
        );
        const requested = request.warmupDelayMs ?? 1500;
        const delay = Number.isFinite(requested)
          ? Math.min(
              1500,
              Math.max(0, requested),
              Math.max(0, deadline.remainingMs() - 5000),
            )
          : 0;
        if (delay > 0) await deadline.run(() => Bun.sleep(delay));
        const retry = await deadline.run(() =>
          page.goto(url.href, {
            timeout: deadline.timeout(),
            waitUntil: request.waitUntil ?? "load",
            referer: `${origin}/`,
          }),
        );
        status = retry?.status() ?? status;
        validateUrl(page.url(), allowPrivate);
      }
    }
    for (const action of request.actions ?? []) {
      if ((await lease.act(action)).status !== "confirmed") return lease;
    }
    for (let i = 0; i < (request.maxScrollSteps ?? 0); i++) {
      if (
        (await lease.act({ kind: "scroll", deltaY: 800 })).status !==
        "confirmed"
      )
        break;
      await deadline.run(() => Bun.sleep(100));
    }
    return lease;
  } catch (error) {
    await lease.close();
    throw error;
  }
}
