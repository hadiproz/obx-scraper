import type { Route } from "playwright-core";
import { fetchPinned, resolveTarget, validateUrl } from "./network-policy";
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
import { acquireHttp, collectBody } from "./http";
import { isTextual, sniffMedia } from "./media";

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
  immediateRead = false,
): Promise<PageLease> {
  const allowPrivate = config.allowPrivateNetwork ?? false;
  const url = validateUrl(request.url, allowPrivate);
  const headers = new Headers(request.headers);
  for (const name of headers.keys()) {
    if (
      !/^(?:accept|accept-language|x-[a-z0-9-]+)$/.test(name) ||
      /auth|cookie|key|secret|token|credential|forwarded|proxy/i.test(name)
    )
      throw new ObxError(
        "INVALID_OPTION",
        "Unsupported browser navigation header",
      );
  }
  let sendHeaders = !headers.keys().next().done;
  if (
    sendHeaders &&
    (config.proxy ||
      config.identity ||
      config.storageDir ||
      config.page ||
      config.browser ||
      config.obeyRobots ||
      request.page)
  )
    throw new ObxError(
      "INVALID_OPTION",
      "Custom navigation headers require an unproxied, fresh page without a robots policy",
    );
  let redirect: URL | undefined;
  await resolveTarget(url, allowPrivate, deadline);
  const { page, release } = await connection.acquire(deadline, request.page);
  const owned = !request.page && !config.page;
  let closed: Promise<void> | undefined;
  let status: number | null = null;
  let initialCapture: Awaited<ReturnType<typeof capture>> | undefined;
  let capturedMedia:
    | {
        bytes: Uint8Array;
        contentType: string;
        finalUrl: string;
        status: number | null;
      }
    | undefined;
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
      const address = await resolveTarget(target, allowPrivate, deadline);
      const req = route.request();
      if (
        sendHeaders &&
        req.isNavigationRequest() &&
        req.frame() === page.mainFrame() &&
        target.href === url.href.split("#")[0]
      ) {
        sendHeaders = false;
        // A browser header override can follow redirects without another route event.
        const response = await fetchPinned(
          target,
          address,
          new Headers({
            ...req.headers(),
            ...Object.fromEntries(headers),
            "accept-encoding": "identity",
          }),
          deadline,
        );
        const location = response.headers.get("location");
        if (location && [301, 302, 303, 307, 308].includes(response.status)) {
          await response.body?.cancel();
          redirect = validateUrl(new URL(location, target), allowPrivate);
          return await route.fulfill({
            status: 200,
            contentType: "text/html",
            body: "",
          });
        }
        const body = await collectBody(response, request.maxBytes);
        const outgoing = new Headers(response.headers);
        for (const key of [
          "content-length",
          "content-encoding",
          "transfer-encoding",
          "connection",
        ])
          outgoing.delete(key);
        return await route.fulfill({
          status: response.status,
          headers: Object.fromEntries(outgoing),
          body: Buffer.from(body),
        });
      }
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
      initialCapture = undefined;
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
      if (capturedMedia) {
        const media = capturedMedia;
        return deadline.run(() =>
          project(
            {
              mode: "http-media",
              media: media.bytes,
              finalUrl: media.finalUrl,
              status: media.status,
              contentType: media.contentType,
              transportBytes: media.bytes.length,
              documentBytes: media.bytes.length,
              truncated: false,
              title: "",
              text: "",
            },
            request,
          ),
        );
      }
      const doc =
        initialCapture ??
        (await capture(
          page,
          { ...request, preserveRaw: request.format === "rawHtml" },
          deadline,
        ));
      initialCapture = undefined;
      const { url: finalUrl, bytes, ...document } = doc;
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
    const navigate = (target: URL) =>
      deadline.run(() =>
        page.goto(target.href, {
          timeout: deadline.timeout(),
          waitUntil: request.waitUntil ?? "load",
        }),
      );
    let response = await navigate(url);
    if (redirect) response = await navigate(redirect);
    sendHeaders = false;
    status = response?.status() ?? null;
    const landed = validateUrl(page.url(), allowPrivate);
    const responseContentType = response?.headers()["content-type"] ?? "";
    const maybeMedia =
      response?.ok() &&
      !/html/i.test(responseContentType) &&
      (!isTextual(responseContentType) ||
        /^text\/plain\b/i.test(responseContentType));
    if (maybeMedia) {
      let mediaBytes: Uint8Array | undefined;
      try {
        const raw = new Uint8Array(await deadline.run(() => response!.body()));
        if (raw.length <= (request.maxBytes ?? 5 * 1024 * 1024))
          mediaBytes = raw;
      } catch {
        // Fall through to HTTP binary fallback when CDP response body is unavailable.
      }
      let mediaType = mediaBytes ? sniffMedia(mediaBytes) : null;
      if (
        !mediaType &&
        !isTextual(responseContentType) &&
        !config.proxy &&
        !config.identity &&
        !config.storageDir
      ) {
        const fallback = await acquireHttp(
          landed.href,
          {
            ...request,
            headers: undefined,
            allowPrivateNetwork: allowPrivate,
            probeMarkdownSiblings: false,
          },
          deadline,
        );
        if (!("escalate" in fallback) && fallback.media) {
          mediaBytes = fallback.media;
          mediaType = fallback.contentType;
          status = fallback.status;
        }
      }
      if (mediaType && mediaBytes) {
        capturedMedia = {
          bytes: mediaBytes,
          contentType: mediaType,
          finalUrl: landed.href,
          status,
        };
      } else if (!isTextual(responseContentType)) {
        throw new ObxError("UNSUPPORTED_MEDIA", "Unsupported binary response");
      }
    }
    if (
      !capturedMedia &&
      request.warmup !== false &&
      landed.pathname !== "/" &&
      deadline.remainingMs() > 5000
    ) {
      let blocked = status === 403;
      if (!blocked) {
        initialCapture = await capture(
          page,
          { ...request, preserveRaw: request.format === "rawHtml" },
          deadline,
        );
        blocked = isBotBlock(initialCapture.rawHtml);
      }
      if (blocked && deadline.remainingMs() > 5000) {
        const origin = landed.origin;
        try {
          await deadline.run(() =>
            page.goto(`${origin}/`, {
              timeout: deadline.timeout(),
              waitUntil: "domcontentloaded",
            }),
          );
          validateUrl(page.url(), allowPrivate);
          const requested = request.warmupDelayMs ?? 1500;
          const delay = Number.isFinite(requested)
            ? Math.min(
                Math.max(0, requested),
                Math.max(0, deadline.remainingMs() - 5000),
              )
            : 0;
          if (delay > 0) await deadline.run(() => Bun.sleep(delay));
          const retry = await deadline.run(() =>
            page.goto(landed.href, {
              timeout: deadline.timeout(),
              waitUntil: request.waitUntil ?? "load",
              referer: `${origin}/`,
            }),
          );
          validateUrl(page.url(), allowPrivate);
          status = retry?.status() ?? null;
          initialCapture = undefined;
        } catch {
          if (deadline.signal().aborted)
            throw new ObxError(
              "DEADLINE_EXCEEDED",
              "Operation deadline exceeded",
            );
        }
      }
    }
    if (!immediateRead) initialCapture = undefined;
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
