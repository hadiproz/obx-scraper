import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type {
  BrowserContext,
  ConsoleMessage,
  ElementHandle,
  Frame,
  Page,
  Request,
  Response,
  Route,
} from "playwright-core";
import { resolveTarget, validateUrl } from "../acquire/network-policy";
import { isBotBlock } from "../acquire/bot-block";
import { capture } from "../engine/capture";
import { capturePng } from "../engine/screenshot";
import { createConnection, type Connection } from "../engine/connection";
import { clickBlocked, executeAction } from "../engine/actions";
import { requireTouch, tapElement } from "../engine/touch";
import type { EngineOptions } from "../engine/process";
import { assertMainFrame, byRole, type Role } from "../engine/semantics";
import { Deadline, ObxError } from "../runtime/deadline";
import { project, type PageRead } from "../runtime/project";
import type { ScrapeRequest } from "../runtime/request";
import type { Schema } from "../content/structured";
import type { Snapshot } from "../content/diff";
import { StateDatabase } from "../state/database";
import { lookupHint, saveHint } from "../state/hints";
import { attributes, fingerprint, matches } from "../targets/fingerprint";
import {
  checkEpoch,
  epoch,
  observePage,
  type Observation,
} from "../targets/observe";
import { observeOpenShadow, type ShadowCoverage } from "../targets/shadow";
import type { SanitizeMode } from "../content/sanitize";
import { redactUrlPII } from "../content/projections";
import { annotatePng, type AnnotationBox } from "./annotate";
import { MAX_TELEMETRY, validateCommand, validateSteps } from "./contract";
import {
  capSnapshotRefs,
  clipTreeDepth,
  computeSnapshotDelta,
  filterSnapshotByQuery,
  type SnapshotBaseline,
  type SnapshotDelta,
} from "./delta";

export interface BrowseSessionOptions extends EngineOptions {
  statePath?: string;
  storageStatePath?: string;
  identityKey?: string;
  timeoutMs?: number;
}

export interface BrowseRef {
  ref: string;
  epoch: string;
  role: Role;
  name: string;
  url?: string;
  nth: number;
  scope?: string;
  frameSelector?: string;
  frameUrl?: string;
  frameIndex?: number;
  readOnly?: boolean;
  shadow?: boolean;
  hostPath?: string;
}

export interface BrowseSnapshotOptions {
  scope?: string;
  interactiveOnly?: boolean;
  interactive?: boolean;
  timeout?: number;
  delta?: boolean;
  since?: number;
  find?: string;
  depth?: number;
  maxRefs?: number;
  shadow?: "open" | "none";
}

export interface BrowseSnapshotResult {
  url: string;
  title: string;
  epoch: string;
  revision: number;
  mode: "full" | "unchanged" | "delta";
  baseRevision?: number;
  tree: string;
  refs: Omit<BrowseRef, "epoch" | "frameSelector">[];
  delta?: SnapshotDelta<Omit<BrowseRef, "epoch" | "frameSelector">>;
  omittedRefs?: number;
  shadowCoverage?: ShadowCoverage;
}

export interface BrowseOpenResult {
  url: string;
  title: string;
  status: number | null;
}

export interface BrowseReadOptions {
  query?: string;
  full?: boolean;
  redactPII?: boolean;
  format?: ScrapeRequest["format"];
  contentSelector?: string;
  schema?: Schema;
  baseline?: Snapshot;
  tables?: boolean;
  microdata?: boolean;
  stripDataUri?: boolean;
  sanitize?: SanitizeMode;
  timeoutMs?: number;
}

export interface BrowseWaitOptions {
  ms?: number;
  selector?: string;
  text?: string;
  textGone?: string;
  url?: string;
  timeout?: number;
}

export interface BrowseActionOptions {
  heal?: boolean;
  force?: boolean;
  timeoutMs?: number;
}

export interface BrowseTabInfo {
  id: string;
  index: number;
  url: string;
  title: string;
  status: number | null;
  active: boolean;
}

export interface ReconRequest {
  seq: number;
  url: string;
  method: string;
  resourceType: string;
  status: number | null;
  contentType: string | null;
  ts: number;
}

export interface ReconConsole {
  seq: number;
  type: string;
  text: string;
  ts: number;
}

export interface ReconError {
  seq: number;
  message: string;
  ts: number;
}

export interface BrowseReconOptions {
  limit?: number;
  view?: "all" | "network" | "console" | "errors";
  since?: number;
  clear?: boolean;
  type?: string;
  status?: string;
}

export interface BrowseReconResult {
  url: string;
  requests: ReconRequest[];
  apiEndpoints: ReconRequest[];
  console: ReconConsole[];
  errors: ReconError[];
  nextCursor: number;
  evicted: { requests: number; console: number; errors: number };
}

export interface BrowseShotOptions {
  path?: string;
  fullPage?: boolean;
  ref?: string;
  selector?: string;
  pdf?: boolean;
  annotate?: boolean;
  timeoutMs?: number;
}

export interface BrowseShotResult {
  path: string;
  bytes: number;
  format: "png" | "pdf";
  annotated?: boolean;
  boxesDrawn?: number;
  boxesSkipped?: number;
}

export interface BrowseStateSaveResult {
  path: string;
  mode: "native" | "fallback";
  cookies: number;
  origins: number;
  skippedOrigins: number;
}

export interface BrowseStateInfoResult {
  path: string;
  cookies: number;
  origins: number;
  totalLocalStorageKeys: number;
}

interface StoredStorageState {
  cookies?: Parameters<ReturnType<Page["context"]>["addCookies"]>[0];
  origins?: {
    origin: string;
    localStorage?: { name: string; value: string }[];
  }[];
}

interface PageTelemetry {
  requests: ReconRequest[];
  console: ReconConsole[];
  errors: ReconError[];
  evicted: { requests: number; console: number; errors: number };
  seq: number;
  byRequest: WeakMap<Request, ReconRequest>;
  detach: () => void;
}

export type BrowseStep =
  | { kind: "open"; url: string; timeoutMs?: number; warmup?: boolean }
  | { kind: "back"; timeoutMs?: number }
  | { kind: "forward"; timeoutMs?: number }
  | { kind: "reload"; timeoutMs?: number }
  | ({ kind: "snapshot" } & BrowseSnapshotOptions)
  | ({ kind: "read" } & BrowseReadOptions)
  | ({ kind: "click"; target: string } & BrowseActionOptions)
  | { kind: "tap"; target: string; timeoutMs?: number }
  | ({ kind: "fill"; target: string; value: string } & Omit<
      BrowseActionOptions,
      "force"
    >)
  | {
      kind: "type";
      target: string;
      text: string;
      delay?: number;
      timeoutMs?: number;
    }
  | { kind: "check"; target: string; timeoutMs?: number }
  | { kind: "uncheck"; target: string; timeoutMs?: number }
  | { kind: "press"; target: string; key: string; timeoutMs?: number }
  | {
      kind: "select";
      target: string;
      value: string;
      byLabel?: boolean;
      timeoutMs?: number;
    }
  | { kind: "hover"; target: string; timeoutMs?: number }
  | {
      kind: "scroll";
      direction?: "up" | "down" | "left" | "right";
      amount?: number;
      target?: string;
      timeoutMs?: number;
    }
  | ({ kind: "wait" } & BrowseWaitOptions)
  | { kind: "eval"; expression: string; timeoutMs?: number }
  | ({ kind: "recon" } & BrowseReconOptions);

const STATIC_ASSET_RE =
  /\.(?:js|mjs|cjs|css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|map)(?:$|\?)/i;
const API_PATH_RE = /\/(?:api|graphql|v\d+)\//i;

type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

function toJsonSafe(
  value: unknown,
  ancestors = new WeakSet<object>(),
): JsonValue | undefined {
  if (
    value === undefined ||
    typeof value === "function" ||
    typeof value === "symbol"
  )
    return undefined;
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date)
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (value instanceof ArrayBuffer) return [...new Uint8Array(value)];
  if (ArrayBuffer.isView(value)) {
    if (value instanceof DataView)
      return [
        ...new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
      ];
    return Array.from(
      value as unknown as Iterable<unknown>,
      (item) => toJsonSafe(item, ancestors) ?? null,
    );
  }
  if (typeof value !== "object") return String(value);
  if (ancestors.has(value)) return "[Circular]";
  ancestors.add(value);
  try {
    if (Array.isArray(value))
      return value.map((item) => toJsonSafe(item, ancestors) ?? null);
    const output: { [key: string]: JsonValue } = {};
    for (const [key, item] of Object.entries(value)) {
      const safe = toJsonSafe(item, ancestors);
      if (safe !== undefined) output[key] = safe;
    }
    return output;
  } finally {
    ancestors.delete(value);
  }
}

function pushBounded<T>(list: T[], item: T): number {
  list.push(item);
  if (list.length > MAX_TELEMETRY) {
    const drop = list.length - MAX_TELEMETRY;
    list.splice(0, drop);
    return drop;
  }
  return 0;
}

function matchesStatusFilter(status: number | null, filter?: string): boolean {
  if (!filter) return true;
  if (status === null) return false;
  const f = filter.trim().toLowerCase();
  if (/^[1-5]xx$/.test(f)) {
    return Math.floor(status / 100) === Number(f[0]);
  }
  const exact = Number(f);
  return Number.isInteger(exact) && status === exact;
}

function readStateFile(path: string): StoredStorageState {
  if (!path.trim())
    throw new ObxError("INVALID_OPTION", "Expected storage state file path");
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    throw new ObxError(
      "INVALID_OPTION",
      `Cannot read storage state file: ${path}`,
    );
  }
  try {
    const parsed = JSON.parse(raw) as StoredStorageState;
    const validPair = (item: { name: string; value: string }) =>
      typeof item?.name === "string" && typeof item.value === "string";
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      (parsed.cookies === undefined ||
        (Array.isArray(parsed.cookies) && parsed.cookies.every(validPair))) &&
      (parsed.origins === undefined ||
        (Array.isArray(parsed.origins) &&
          parsed.origins.every(
            (entry) =>
              typeof entry?.origin === "string" &&
              URL.parse(entry.origin)?.origin === entry.origin &&
              /^https?:\/\//.test(entry.origin) &&
              (entry.localStorage === undefined ||
                (Array.isArray(entry.localStorage) &&
                  entry.localStorage.every(validPair))),
          )))
    )
      return parsed;
  } catch {
    // Avoid exposing state values in parser messages.
  }
  throw new ObxError("INVALID_OPTION", `Invalid storage state JSON: ${path}`);
}

export function inspectStateFile(path: string): BrowseStateInfoResult {
  const { cookies = [], origins = [] } = readStateFile(path);
  return {
    path,
    cookies: cookies.length,
    origins: origins.length,
    totalLocalStorageKeys: origins.reduce(
      (sum, entry) => sum + (entry.localStorage?.length ?? 0),
      0,
    ),
  };
}

function isApiEndpoint(req: ReconRequest) {
  if (STATIC_ASSET_RE.test(req.url)) return false;
  if (req.resourceType === "xhr" || req.resourceType === "fetch") return true;
  if (
    req.contentType &&
    /application\/(?:json|graphql|problem\+json)/i.test(req.contentType)
  )
    return true;
  return API_PATH_RE.test(req.url);
}

async function forceClickWithOffscreenFallback(
  page: Page,
  target: {
    scrollIntoViewIfNeeded(opts?: { timeout?: number }): Promise<void>;
    click(opts?: { force?: boolean; timeout?: number }): Promise<void>;
    evaluate<R>(fn: (el: Element) => R): Promise<R>;
  },
  beforeUrl: string,
  beforeEpoch: string,
  deadline: Deadline,
) {
  const navigated = () =>
    page.url() !== beforeUrl || epoch(page) !== beforeEpoch;
  await target
    .evaluate((el) => {
      el.scrollIntoView({
        block: "center",
        inline: "center",
        behavior: "instant",
      });
    })
    .catch(() => {});
  if (navigated()) return;
  await target
    .scrollIntoViewIfNeeded({ timeout: Math.min(2_000, deadline.timeout()) })
    .catch(() => {});
  if (navigated()) return;
  try {
    await target.click({ force: true, timeout: deadline.timeout() });
  } catch (forceErr) {
    if (navigated()) return;
    if (!clickBlocked(forceErr, true)) throw forceErr;
    try {
      await target.evaluate((el) => (el as HTMLElement).click());
      await page
        .waitForLoadState("domcontentloaded", {
          timeout: Math.min(4_000, deadline.timeout()),
        })
        .catch(() => {});
    } catch (domErr) {
      if (navigated()) {
        await page
          .waitForLoadState("domcontentloaded", {
            timeout: Math.min(4_000, deadline.timeout()),
          })
          .catch(() => {});
        return;
      }
      throw domErr;
    }
  }
}

export class BrowseSession {
  private readonly connection: Connection;
  private readonly state: StateDatabase;
  private readonly allowPrivate: boolean;
  private readonly defaultTimeoutMs: number;
  private readonly identityKey: string;
  private readonly initialStorageState?: StoredStorageState;
  private readonly pages: Page[] = [];
  private readonly releases = new Map<Page, () => Promise<void>>();
  private readonly guards = new Map<Page, (route: Route) => Promise<void>>();
  private readonly refsByPage = new WeakMap<Page, Map<string, BrowseRef>>();
  private readonly snapshotRevByPage = new WeakMap<Page, number>();
  private readonly baselinesByPage = new WeakMap<
    Page,
    Map<number, SnapshotBaseline<BrowseSnapshotResult["refs"][number]>>
  >();
  private readonly tabIdByPage = new WeakMap<Page, string>();
  private readonly historyByPage = new WeakMap<
    Page,
    { entries: string[]; index: number }
  >();
  private readonly suppressedHistoryPages = new WeakSet<Page>();
  private tabSequence = 0;
  private refSequence = 0;
  private readonly nodes = new WeakMap<BrowseRef, ElementHandle>();
  private readonly statusByPage = new WeakMap<Page, number | null>();
  private readonly telemetryByPage = new WeakMap<Page, PageTelemetry>();
  private readonly stateApplied = new WeakMap<BrowserContext, Promise<void>>();
  private activeIndex = 0;
  private closed = false;

  constructor(options: BrowseSessionOptions = {}) {
    if (options.storageStatePath !== undefined)
      this.initialStorageState = readStateFile(options.storageStatePath);
    this.connection = createConnection({ ...options, idleTimeoutMs: 0 });
    this.state = new StateDatabase(options.statePath);
    this.allowPrivate = options.allowPrivateNetwork ?? false;
    this.defaultTimeoutMs = options.timeoutMs ?? 30_000;
    this.identityKey = options.identityKey ?? options.identity ?? "default";
  }

  private assertOpen() {
    if (this.closed)
      throw new ObxError("SESSION_CLOSED", "Browse session is closed");
    this.connection.assertOpen();
  }

  private budget(timeoutMs?: number) {
    return new Deadline(timeoutMs ?? this.defaultTimeoutMs);
  }

  private attachTelemetry(page: Page): PageTelemetry {
    const requests: ReconRequest[] = [];
    const consoleLogs: ReconConsole[] = [];
    const errors: ReconError[] = [];
    const evicted = { requests: 0, console: 0, errors: 0 };
    const byRequest = new WeakMap<Request, ReconRequest>();
    let navigation: Request | undefined;
    const telemetry: PageTelemetry = {
      requests,
      console: consoleLogs,
      errors,
      evicted,
      seq: 0,
      byRequest,
      detach: () => {},
    };
    function mainNavigation(req: Request) {
      try {
        return req.isNavigationRequest() && req.frame() === page.mainFrame();
      } catch {
        return false;
      } // Some requests precede frame creation.
    }

    const onRequest = (req: Request) => {
      if (mainNavigation(req)) navigation = req;
      const entry: ReconRequest = {
        seq: ++telemetry.seq,
        url: redactUrlPII(req.url()),
        method: req.method(),
        resourceType: req.resourceType(),
        status: null,
        contentType: null,
        ts: Date.now(),
      };
      byRequest.set(req, entry);
      evicted.requests += pushBounded(requests, entry);
    };
    const onResponse = (res: Response) => {
      const entry = byRequest.get(res.request());
      if (entry) {
        entry.status = res.status();
        entry.contentType = res.headers()["content-type"] ?? null;
      }
      const request = res.request();
      if (mainNavigation(request) && (!navigation || navigation === request))
        this.statusByPage.set(page, res.status());
    };
    const onConsole = (msg: ConsoleMessage) => {
      evicted.console += pushBounded(consoleLogs, {
        seq: ++telemetry.seq,
        type: msg.type(),
        text: msg.text(),
        ts: Date.now(),
      });
    };
    const onPageError = (err: Error) => {
      evicted.errors += pushBounded(errors, {
        seq: ++telemetry.seq,
        message: err.message || String(err),
        ts: Date.now(),
      });
    };

    page.on("request", onRequest);
    page.on("response", onResponse);
    page.on("console", onConsole);
    page.on("pageerror", onPageError);

    telemetry.detach = () => {
      page.off("request", onRequest);
      page.off("response", onResponse);
      page.off("console", onConsole);
      page.off("pageerror", onPageError);
    };
    this.telemetryByPage.set(page, telemetry);
    return telemetry;
  }

  private async applyInitialStorageState(page: Page, deadline: Deadline) {
    if (!this.initialStorageState) return;
    const context = page.context();
    let applied = this.stateApplied.get(context);
    if (!applied) {
      applied = this.seedStorage(context, this.initialStorageState, deadline);
      this.stateApplied.set(context, applied);
      void applied.catch(() => this.stateApplied.delete(context));
    }
    await deadline.run(() => applied);
  }

  private async seedStorage(
    context: BrowserContext,
    state: StoredStorageState,
    deadline: Deadline,
  ) {
    const { cookies, origins } = state;
    if (cookies?.length) await deadline.run(() => context.addCookies(cookies));
    const entries = new Map(
      origins
        ?.filter((o) => o.localStorage?.length)
        .map((o) => [o.origin, o.localStorage!]),
    );
    if (!entries.size) return;
    // Use a disposable, fully intercepted document per origin. No network,
    // persistent marker, or init script that can resurrect deleted keys.
    const seed = await context.newPage();
    try {
      await deadline.run(() =>
        seed.route("**/*", (route) =>
          route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
        ),
      );
      for (const [origin, items] of entries) {
        await seed.goto(origin, { timeout: deadline.timeout() });
        await deadline.run(() =>
          seed.evaluate(
            ({ origin, items }) => {
              if (location.origin !== origin)
                throw new Error("Storage origin mismatch");
              for (const { name, value } of items) {
                if (localStorage.getItem(name) === null)
                  localStorage.setItem(name, value);
              }
            },
            { origin, items },
          ),
        );
      }
    } finally {
      await seed.close().catch(() => {});
    }
  }

  private async createManagedPage(deadline: Deadline): Promise<Page> {
    this.assertOpen();
    const { page, release } = await this.connection.acquire(deadline);
    const guard = async (route: Route) => {
      try {
        const target = validateUrl(route.request().url(), this.allowPrivate);
        await resolveTarget(target, this.allowPrivate, new Deadline(10_000));
        await route.fallback();
      } catch {
        await route.abort().catch(() => {});
      }
    };
    try {
      await this.applyInitialStorageState(page, deadline);
      await deadline.run(() => page.route("**/*", guard));
      this.assertOpen();
      if (page.isClosed())
        throw new ObxError("NO_ACTIVE_PAGE", "Page closed during setup");
      this.wireManagedPage(page);
    } catch (error) {
      await release().catch(() => {});
      throw error;
    }
    this.releases.set(page, release);
    this.guards.set(page, guard);
    this.pages.push(page);
    this.activeIndex = this.pages.length - 1;
    return page;
  }

  private wireManagedPage(page: Page) {
    this.attachTelemetry(page);
    const tabId = "t" + ++this.tabSequence;
    this.tabIdByPage.set(page, tabId);
    this.historyByPage.set(page, { entries: [], index: -1 });
    page.on("framenavigated", (frame) => {
      if (frame !== page.mainFrame() || this.suppressedHistoryPages.has(page))
        return;
      const nextUrl = frame.url();
      if (!/^https?:\/\//i.test(nextUrl)) return;
      try {
        validateUrl(nextUrl, this.allowPrivate);
      } catch {
        return;
      }
      const hist = this.historyByPage.get(page);
      if (!hist || hist.entries[hist.index] === nextUrl) return;
      if (hist.entries[hist.index - 1] === nextUrl) {
        hist.index--;
        return;
      }
      if (hist.entries[hist.index + 1] === nextUrl) {
        hist.index++;
        return;
      }
      hist.entries.splice(hist.index + 1);
      hist.entries.push(nextUrl);
      if (hist.entries.length > 200) hist.entries.shift();
      hist.index = hist.entries.length - 1;
    });
    this.refsByPage.set(page, new Map());
    this.statusByPage.set(page, null);
    page.on("close", () => {
      const idx = this.pages.indexOf(page);
      if (idx !== -1) {
        this.pages.splice(idx, 1);
        if (this.activeIndex >= this.pages.length) {
          this.activeIndex = Math.max(0, this.pages.length - 1);
        } else if (idx < this.activeIndex) {
          this.activeIndex--;
        }
      }
      this.telemetryByPage.get(page)?.detach();
      this.telemetryByPage.delete(page);
      this.disposeRefs(this.pageRefs(page));
      this.refsByPage.delete(page);
      this.statusByPage.delete(page);
      this.baselinesByPage.delete(page);
      this.guards.delete(page);
      void this.releaseLease(page);
    });
  }

  private async releaseLease(page: Page) {
    const release = this.releases.get(page);
    if (!release) return;
    // An explicit release can itself emit close. Claim the bounded lease first.
    this.releases.delete(page);
    await release().catch(() => {});
  }

  private async releaseManagedPage(page: Page) {
    this.telemetryByPage.get(page)?.detach();
    this.telemetryByPage.delete(page);
    this.disposeRefs(this.pageRefs(page));
    this.refsByPage.delete(page);
    this.statusByPage.delete(page);
    const guard = this.guards.get(page);
    if (guard) {
      this.guards.delete(page);
      await page.unroute("**/*", guard).catch(() => {});
    }
    await this.releaseLease(page);
  }

  private async ensurePage(deadline: Deadline): Promise<Page> {
    this.assertOpen();
    const existing = this.pages[this.activeIndex];
    if (existing && !existing.isClosed()) return existing;
    return this.createManagedPage(deadline);
  }

  private activePage(): Page {
    this.assertOpen();
    const page = this.pages[this.activeIndex];
    if (!page || page.isClosed())
      throw new ObxError(
        "NO_ACTIVE_PAGE",
        "No page open. Call open(url) first.",
      );
    return page;
  }

  private pageRefs(page: Page) {
    let map = this.refsByPage.get(page);
    if (!map) {
      map = new Map();
      this.refsByPage.set(page, map);
    }
    return map;
  }

  get url(): string | null {
    const page = this.pages[this.activeIndex];
    return page && !page.isClosed() ? page.url() : null;
  }

  stats() {
    return {
      ...this.connection.stats(),
      pages: this.pages.length,
      activeIndex: this.activeIndex,
      url: this.url,
    };
  }

  private async navigatePage(
    page: Page,
    input: string,
    deadline: Deadline,
    warmup: boolean,
  ): Promise<BrowseOpenResult> {
    const url = validateUrl(input, this.allowPrivate);
    await resolveTarget(url, this.allowPrivate, deadline);
    const response = await deadline.run(() =>
      this.withSuppressedHistory(page, () =>
        page.goto(url.href, {
          timeout: deadline.timeout(),
          waitUntil: "load",
        }),
      ),
    );
    const status = response?.status() ?? null;
    this.statusByPage.set(page, status);
    if (
      warmup &&
      deadline.remainingMs() > 5_000 &&
      url.pathname !== "/" &&
      (status === 403 ||
        isBotBlock(await deadline.run(() => page.content()))) &&
      deadline.remainingMs() > 5000
    ) {
      const origin = url.origin;
      await deadline.run(() =>
        this.withSuppressedHistory(page, () =>
          page.goto(`${origin}/`, {
            timeout: Math.min(3000, deadline.timeout()),
            waitUntil: "domcontentloaded",
          }),
        ),
      );
      await deadline.run(() => Bun.sleep(250));
      const retry = await deadline.run(() =>
        this.withSuppressedHistory(page, () =>
          page.goto(url.href, {
            timeout: deadline.timeout(),
            waitUntil: "load",
            referer: `${origin}/`,
          }),
        ),
      );
      this.statusByPage.set(page, retry?.status() ?? null);
    }
    validateUrl(page.url(), this.allowPrivate);
    const hist = this.historyByPage.get(page) ?? { entries: [], index: -1 };
    hist.entries.splice(hist.index + 1);
    hist.entries.push(page.url());
    hist.index = hist.entries.length - 1;
    this.historyByPage.set(page, hist);
    this.disposeRefs(this.pageRefs(page));
    const title = await deadline.run(() => page.title());
    return {
      url: page.url(),
      title,
      status: this.statusByPage.get(page) ?? null,
    };
  }

  async open(
    input: string,
    options: { timeoutMs?: number; warmup?: boolean } = {},
  ): Promise<BrowseOpenResult> {
    const deadline = this.budget(options.timeoutMs);
    const page = await this.ensurePage(deadline);
    return this.navigatePage(page, input, deadline, options.warmup !== false);
  }

  async back(options: { timeoutMs?: number } = {}) {
    const deadline = this.budget(options.timeoutMs);
    const page = this.activePage();
    const hist = this.historyByPage.get(page) ?? { entries: [], index: -1 };
    if (hist.index <= 0) {
      const title = await deadline.run(() => page.title());
      return {
        ok: true as const,
        navigated: false,
        url: page.url(),
        title,
      };
    }
    const targetUrl = hist.entries[hist.index - 1];
    const url = validateUrl(targetUrl, this.allowPrivate);
    await resolveTarget(url, this.allowPrivate, deadline);
    const response = await deadline.run(() =>
      this.withSuppressedHistory(page, () =>
        page.goto(url.href, { timeout: deadline.timeout(), waitUntil: "load" }),
      ),
    );
    hist.index -= 1;
    const status = response?.status() ?? null;
    this.statusByPage.set(page, status);
    validateUrl(page.url(), this.allowPrivate);
    this.disposeRefs(this.pageRefs(page));
    const title = await deadline.run(() => page.title());
    return {
      ok: true as const,
      navigated: true,
      url: page.url(),
      title,
      status,
    };
  }

  async forward(options: { timeoutMs?: number } = {}) {
    const deadline = this.budget(options.timeoutMs);
    const page = this.activePage();
    const hist = this.historyByPage.get(page) ?? { entries: [], index: -1 };
    if (hist.index + 1 >= hist.entries.length) {
      const title = await deadline.run(() => page.title());
      return {
        ok: true as const,
        navigated: false,
        url: page.url(),
        title,
      };
    }
    const targetUrl = hist.entries[hist.index + 1];
    const url = validateUrl(targetUrl, this.allowPrivate);
    await resolveTarget(url, this.allowPrivate, deadline);
    const response = await deadline.run(() =>
      this.withSuppressedHistory(page, () =>
        page.goto(url.href, { timeout: deadline.timeout(), waitUntil: "load" }),
      ),
    );
    hist.index += 1;
    const status = response?.status() ?? null;
    this.statusByPage.set(page, status);
    validateUrl(page.url(), this.allowPrivate);
    this.disposeRefs(this.pageRefs(page));
    const title = await deadline.run(() => page.title());
    return {
      ok: true as const,
      navigated: true,
      url: page.url(),
      title,
      status,
    };
  }

  async reload(options: { timeoutMs?: number } = {}) {
    const deadline = this.budget(options.timeoutMs);
    const page = this.activePage();
    const response = await deadline.run(() =>
      this.withSuppressedHistory(page, () =>
        page.reload({ timeout: deadline.timeout(), waitUntil: "load" }),
      ),
    );
    const status = response?.status() ?? null;
    this.statusByPage.set(page, status);
    validateUrl(page.url(), this.allowPrivate);
    this.disposeRefs(this.pageRefs(page));
    const title = await deadline.run(() => page.title());
    return {
      ok: true as const,
      navigated: true,
      url: page.url(),
      title,
      status,
    };
  }

  private async withSuppressedHistory<T>(page: Page, action: () => Promise<T>) {
    this.suppressedHistoryPages.add(page);
    try {
      return await action();
    } finally {
      this.suppressedHistoryPages.delete(page);
    }
  }

  private resolveTabIndex(indexOrId: number | string): number {
    if (typeof indexOrId === "string" && /^t[1-9]\d*$/.test(indexOrId)) {
      const idx = this.pages.findIndex(
        (p) => !p.isClosed() && this.tabIdByPage.get(p) === indexOrId,
      );
      if (idx === -1)
        throw new ObxError("INVALID_OPTION", `Unknown tab ID "${indexOrId}"`);
      return idx;
    }
    const num = typeof indexOrId === "number" ? indexOrId : Number(indexOrId);
    if (!Number.isInteger(num) || num < 0 || num >= this.pages.length) {
      throw new ObxError(
        "INVALID_OPTION",
        `Tab index ${indexOrId} out of range (0..${Math.max(0, this.pages.length - 1)})`,
      );
    }
    return num;
  }

  async tabsList(): Promise<{ activeIndex: number; tabs: BrowseTabInfo[] }> {
    this.assertOpen();
    const tabs: BrowseTabInfo[] = [];
    for (let i = 0; i < this.pages.length; i++) {
      const page = this.pages[i];
      if (page.isClosed()) continue;
      const title = await page.title().catch(() => "");
      tabs.push({
        id: this.tabIdByPage.get(page) ?? `t${i + 1}`,
        index: i,
        url: page.url(),
        title,
        status: this.statusByPage.get(page) ?? null,
        active: i === this.activeIndex,
      });
    }
    return { activeIndex: this.activeIndex, tabs };
  }

  async tabsNew(
    url?: string,
    options: { timeoutMs?: number } = {},
  ): Promise<{
    id: string;
    index: number;
    url: string;
    title: string;
    status: number | null;
  }> {
    const deadline = this.budget(options.timeoutMs);
    const previous = this.pages[this.activeIndex];
    const page = await this.createManagedPage(deadline);
    const id = this.tabIdByPage.get(page) ?? `t${this.tabSequence}`;
    if (url) {
      try {
        const nav = await this.navigatePage(page, url, deadline, false);
        return { id, index: this.activeIndex, ...nav };
      } catch (error) {
        const index = this.pages.indexOf(page);
        if (index !== -1) this.pages.splice(index, 1);
        this.activeIndex = Math.max(0, this.pages.indexOf(previous));
        await this.releaseManagedPage(page);
        throw error;
      }
    }
    return {
      id,
      index: this.activeIndex,
      url: page.url(),
      title: "",
      status: null,
    };
  }

  async tabsSwitch(indexOrId: number | string) {
    this.assertOpen();
    const index = this.resolveTabIndex(indexOrId);
    const page = this.pages[index];
    if (page.isClosed())
      throw new ObxError(
        "INVALID_OPTION",
        `Tab ${indexOrId} is already closed`,
      );
    this.activeIndex = index;
    const title = await page.title().catch(() => "");
    return {
      id: this.tabIdByPage.get(page) ?? `t${index + 1}`,
      index,
      url: page.url(),
      title,
    };
  }

  async tabsClose(indexOrId?: number | string) {
    this.assertOpen();
    if (!this.pages.length)
      throw new ObxError("NO_ACTIVE_PAGE", "No tabs open");
    const targetIdx =
      indexOrId === undefined
        ? this.activeIndex
        : this.resolveTabIndex(indexOrId);
    const closedId =
      this.tabIdByPage.get(this.pages[targetIdx]) ?? `t${targetIdx + 1}`;
    const [removed] = this.pages.splice(targetIdx, 1);
    await this.releaseManagedPage(removed);
    if (!this.pages.length) {
      await this.createManagedPage(this.budget());
    } else if (this.activeIndex >= this.pages.length) {
      this.activeIndex = this.pages.length - 1;
    } else if (targetIdx < this.activeIndex) {
      this.activeIndex--;
    }
    const activePage = this.pages[this.activeIndex];
    return {
      closedId,
      closedIndex: targetIdx,
      activeId: activePage ? this.tabIdByPage.get(activePage) : undefined,
      activeIndex: this.activeIndex,
      remaining: this.pages.length,
    };
  }

  async snapshot(
    options: BrowseSnapshotOptions = {},
  ): Promise<BrowseSnapshotResult> {
    if (
      options.interactiveOnly !== undefined &&
      options.interactive !== undefined &&
      options.interactiveOnly !== options.interactive
    ) {
      throw new ObxError(
        "INVALID_OPTION",
        "interactive and interactiveOnly must agree when both are provided",
      );
    }
    const interactiveOnly = Boolean(
      options.interactiveOnly ?? options.interactive,
    );
    const deadline = this.budget(options.timeout);
    const page = this.activePage();
    const observation = await observePage(page, {
      scope: options.scope,
      timeout: deadline.timeout(),
    });
    const title = await deadline.run(() => page.title());
    const previous = this.pageRefs(page);
    const next = new Map<string, BrowseRef>();
    const refs: BrowseSnapshotResult["refs"] = [];
    const sections: string[] = [];
    const key = (r: BrowseRef) =>
      JSON.stringify([r.epoch, r.scope, r.role, r.name, r.nth, r.url]);
    const old = new Map([...previous.values()].map((r) => [key(r), r]));
    const append = async (obs: Observation, frameIndex?: number) => {
      const counts = new Map<string, number>();
      const lines = obs.snapshot.split("\n");
      const compact: string[] = [];
      for (const [i, recipe] of obs.recipes.entries()) {
        const group = JSON.stringify([recipe.role, recipe.name]);
        const nth = counts.get(group) ?? 0;
        counts.set(group, nth + 1);
        const entry: BrowseRef = { ...recipe, ref: "", nth, frameIndex };
        let prior = old.get(key(entry));
        if (!entry.readOnly) {
          const locator = byRole(page, entry.role, entry.name, {
            scope: entry.scope,
          }).nth(nth);
          const node =
            i < 256 && (await deadline.run(() => locator.count()))
              ? await deadline
                  .run(() =>
                    locator.elementHandle({
                      timeout: Math.min(500, deadline.timeout()),
                    }),
                  )
                  .catch(() => null)
              : null;
          const last = prior && this.nodes.get(prior);
          if (
            !node ||
            !last ||
            !(await deadline
              .run(() => node.evaluate((el, old) => el === old, last))
              .catch(() => false))
          )
            prior = undefined;
          if (node) this.nodes.set(entry, node);
        }
        const ref = (entry.ref = prior?.ref ?? "@e" + ++this.refSequence);
        next.set(ref, entry);
        const { epoch: _, frameSelector: __, ...visible } = entry;
        refs.push(visible);
        const { line, offset } = obs.positions[i];
        lines[line] =
          lines[line].slice(0, offset) +
          " [ref=" +
          ref +
          "]" +
          lines[line].slice(offset);
        compact.push(
          ref +
            " [" +
            entry.role +
            "]" +
            (entry.name ? " " + JSON.stringify(entry.name) : "") +
            (entry.url ? " -> " + entry.url : ""),
        );
      }
      sections.push((interactiveOnly ? compact : lines).join("\n"));
    };
    try {
      await append(observation);
      const frames: Frame[] = [];
      function visit(parent: Frame, depth: number) {
        if (depth > 2 || frames.length >= 6) return;
        for (const child of parent.childFrames()) {
          if (frames.length >= 6) break;
          frames.push(child);
          visit(child, depth + 1);
        }
      }
      if (!options.scope) visit(page.mainFrame(), 1);
      for (const [index, frame] of frames.entries()) {
        if (deadline.remainingMs() < 100) break;
        const timeout = Math.min(
          1500,
          Math.floor(deadline.timeout() / (frames.length - index + 1)),
        );
        const child = await observePage(page, { frame, timeout }).catch(
          () => null,
        );
        if (!child || frame.isDetached() || child.epoch !== epoch(page, frame))
          continue;
        sections.push(
          "[frame " + (index + 1) + " read-only: " + frame.url() + "]",
        );
        await append(child, index + 1);
      }
      let shadowCoverage: ShadowCoverage | undefined;
      if (options.shadow === "open") {
        const shadowRes = await observeOpenShadow(page, {
          scope: options.scope,
          timeout: Math.min(2_000, deadline.timeout()),
        });
        shadowCoverage = shadowRes.coverage;
        if (shadowRes.controls.length) {
          const shadowCounts = new Map<string, number>();
          const shadowLines: string[] = [];
          for (const ctrl of shadowRes.controls) {
            const group = JSON.stringify([ctrl.hostPath, ctrl.role, ctrl.name]);
            const nth = shadowCounts.get(group) ?? 0;
            shadowCounts.set(group, nth + 1);
            const entry: BrowseRef = {
              epoch: observation.epoch,
              role: ctrl.role,
              name: ctrl.name,
              ...(ctrl.url ? { url: ctrl.url } : {}),
              scope: options.scope,
              ref: "",
              nth,
              readOnly: true,
              shadow: true,
              hostPath: ctrl.hostPath,
            };
            const shadowKey = JSON.stringify([
              entry.epoch,
              entry.scope,
              entry.role,
              entry.name,
              entry.nth,
              entry.url,
              entry.hostPath,
            ]);
            const prior = [...previous.values()].find(
              (r) =>
                r.shadow &&
                JSON.stringify([
                  r.epoch,
                  r.scope,
                  r.role,
                  r.name,
                  r.nth,
                  r.url,
                  r.hostPath,
                ]) === shadowKey,
            );
            const ref = (entry.ref = prior?.ref ?? "@e" + ++this.refSequence);
            next.set(ref, entry);
            const { epoch: _, frameSelector: __, ...visible } = entry;
            refs.push(visible);
            shadowLines.push(
              ref +
                " [" +
                entry.role +
                "]" +
                (entry.name ? " " + JSON.stringify(entry.name) : "") +
                (entry.url ? " -> " + entry.url : "") +
                ` (shadow: ${ctrl.hostPath})`,
            );
          }
          sections.push(
            `[shadow open: ${shadowCoverage.rootsVisited} root(s), ${shadowCoverage.controlsFound} control(s)]`,
          );
          sections.push(shadowLines.join("\n"));
        }
      }
      checkEpoch(page, observation.epoch);
      deadline.assertNotExpired();
      this.refsByPage.set(page, next);
      this.disposeRefs(previous);

      const fullTree = sections.join("\n");
      const fullRefs = refs;
      const optionsKey = JSON.stringify({
        scope: options.scope ?? null,
        interactiveOnly,
        shadow: options.shadow ?? "none",
      });
      const isPreview =
        options.find !== undefined ||
        options.depth !== undefined ||
        options.maxRefs !== undefined;

      let baselines = this.baselinesByPage.get(page);
      if (!baselines) {
        baselines = new Map();
        this.baselinesByPage.set(page, baselines);
      }

      const wantDelta = Boolean(options.delta) || options.since !== undefined;
      if (wantDelta && !isPreview) {
        let base:
          SnapshotBaseline<BrowseSnapshotResult["refs"][number]> | undefined;
        if (options.since !== undefined) {
          base = baselines.get(options.since);
        } else {
          for (const candidate of [...baselines.values()].reverse()) {
            if (
              candidate.epoch === observation.epoch &&
              candidate.optionsKey === optionsKey
            ) {
              base = candidate;
              break;
            }
          }
        }
        if (
          base &&
          base.epoch === observation.epoch &&
          base.optionsKey === optionsKey
        ) {
          const nextRev = (this.snapshotRevByPage.get(page) ?? 0) + 1;
          const computed = computeSnapshotDelta(base, {
            revision: nextRev,
            tree: fullTree,
            refs: fullRefs,
          });
          if (computed.mode === "unchanged") {
            return {
              url: page.url(),
              title,
              epoch: observation.epoch,
              revision: base.revision,
              baseRevision: base.revision,
              mode: "unchanged",
              tree: "",
              refs: [],
              ...(shadowCoverage ? { shadowCoverage } : {}),
            };
          }
          if (computed.mode === "delta" && computed.delta) {
            this.snapshotRevByPage.set(page, nextRev);
            baselines.set(nextRev, {
              revision: nextRev,
              epoch: observation.epoch,
              optionsKey,
              tree: fullTree,
              refs: fullRefs,
            });
            while (baselines.size > 5) {
              const oldest = baselines.keys().next().value;
              if (oldest !== undefined) baselines.delete(oldest);
            }
            return {
              url: page.url(),
              title,
              epoch: observation.epoch,
              revision: nextRev,
              baseRevision: base.revision,
              mode: "delta",
              tree: computed.delta.treeChange.insertedLines.join("\n"),
              refs: computed.delta.upserts,
              delta: computed.delta,
              ...(shadowCoverage ? { shadowCoverage } : {}),
            };
          }
        }
      }

      let outTree = fullTree;
      let outRefs = fullRefs;
      let omittedRefs: number | undefined;
      if (options.depth !== undefined) {
        outTree = clipTreeDepth(outTree, options.depth);
      }
      if (options.find !== undefined) {
        const filtered = filterSnapshotByQuery(outTree, outRefs, options.find);
        outTree = filtered.tree;
        outRefs = filtered.refs;
      }
      if (options.maxRefs !== undefined) {
        const capped = capSnapshotRefs(outRefs, options.maxRefs);
        outRefs = capped.refs;
        if (capped.omittedRefs > 0) omittedRefs = capped.omittedRefs;
      }

      const revision = isPreview
        ? (this.snapshotRevByPage.get(page) ?? 0)
        : (this.snapshotRevByPage.get(page) ?? 0) + 1;
      if (!isPreview) {
        this.snapshotRevByPage.set(page, revision);
        baselines.set(revision, {
          revision,
          epoch: observation.epoch,
          optionsKey,
          tree: fullTree,
          refs: fullRefs,
        });
        while (baselines.size > 5) {
          const oldest = baselines.keys().next().value;
          if (oldest !== undefined) baselines.delete(oldest);
        }
      }

      return {
        url: page.url(),
        title,
        epoch: observation.epoch,
        revision,
        mode: "full",
        tree: outTree,
        refs: outRefs,
        ...(omittedRefs !== undefined ? { omittedRefs } : {}),
        ...(shadowCoverage ? { shadowCoverage } : {}),
      };
    } catch (error) {
      this.disposeRefs(next);
      throw error;
    }
  }

  private disposeRefs(refs: Map<string, BrowseRef>) {
    for (const entry of refs.values())
      void this.nodes
        .get(entry)
        ?.dispose()
        .catch(() => {});
    refs.clear();
  }

  private resolveRef(page: Page, target: string) {
    const entry = this.pageRefs(page).get(target);
    if (!entry)
      throw new ObxError(
        "STALE_TARGET",
        `Unknown or stale ref ${target}; run snapshot first`,
      );
    if (entry.readOnly) {
      throw new ObxError(
        "CHILD_FRAME_ACTION_UNSUPPORTED",
        "Child-frame refs are read-only; use a main-frame target",
      );
    }
    assertMainFrame({
      scope: entry.scope,
      frameSelector: entry.frameSelector,
    });
    checkEpoch(page, entry.epoch);
    if (!this.nodes.has(entry))
      throw new ObxError(
        "STALE_TARGET",
        "Unable to verify this control; narrow the snapshot scope",
      );
    const locator = byRole(page, entry.role, entry.name, {
      scope: entry.scope,
    }).nth(entry.nth);
    return { entry, locator };
  }

  private async runLocatorAction(
    target: string,
    kind: "click" | "fill" | "press" | "selectOption" | "hover",
    payload: { value?: string; key?: string; byLabel?: boolean },
    options: BrowseActionOptions = {},
  ) {
    const deadline = this.budget(options.timeoutMs);
    const page = this.activePage();
    if (/^@e\d+$/.test(target)) {
      const { entry, locator } = this.resolveRef(page, target);
      const canHeal =
        options.heal !== false && (kind === "click" || kind === "fill");
      const urlObj = canHeal ? URL.parse(page.url()) : null;
      const hintKey =
        canHeal && urlObj && /^https?:$/.test(urlObj.protocol)
          ? {
              origin: urlObj.origin,
              routeKey: urlObj.pathname + urlObj.search,
              actionKind: JSON.stringify([
                kind,
                "ref",
                entry.role,
                entry.name,
                entry.nth,
                entry.scope ?? "",
              ]),
              identityKey: this.identityKey,
            }
          : undefined;
      await deadline.run(async () => {
        const opts = { timeout: deadline.timeout() };
        let activeLocator = locator;
        let usedHint = false;
        if (hintKey && !(await locator.count())) {
          const hint = lookupHint(this.state, hintKey);
          if (hint && /^[a-z][a-z0-9-]*$/.test(hint.tag)) {
            const candidates = page.locator(hint.tag);
            const rows = await candidates.evaluateAll(attributes);
            const indices = rows.flatMap((row, i) =>
              matches(hint, fingerprint(row)) ? [i] : [],
            );
            if (indices.length === 1) {
              activeLocator = candidates.nth(indices[0]);
              usedHint = true;
            }
          }
        }
        const handle = await activeLocator.elementHandle(opts);
        let fp: ReturnType<typeof fingerprint> | undefined;
        try {
          const original = this.nodes.get(entry);
          if (
            original &&
            !(await handle.evaluate((el, old) => el === old, original))
          )
            throw new ObxError("STALE_TARGET", "The control has changed");
          if (hintKey) {
            const [row] = await handle.evaluate(attributes);
            fp = fingerprint(row);
          }
          checkEpoch(page, entry.epoch);
          switch (kind) {
            case "click": {
              const beforeUrl = page.url();
              const beforeEpoch = epoch(page);
              if (options.force) {
                await forceClickWithOffscreenFallback(
                  page,
                  handle,
                  beforeUrl,
                  beforeEpoch,
                  deadline,
                );
              } else {
                const strictTimeout = Math.min(
                  deadline.timeout(),
                  8_000,
                  Math.max(500, Math.floor(deadline.timeout() / 2)),
                );
                try {
                  await handle.click({ timeout: strictTimeout });
                } catch (err) {
                  if (page.url() !== beforeUrl || epoch(page) !== beforeEpoch) {
                    break;
                  }
                  if (
                    deadline.signal().aborted ||
                    deadline.remainingMs() <= 200
                  )
                    throw err;
                  if (!clickBlocked(err)) {
                    throw new ObxError(
                      "ACTION_UNCERTAIN",
                      "Click outcome is uncertain; no retry was dispatched",
                    );
                  }
                  await forceClickWithOffscreenFallback(
                    page,
                    handle,
                    beforeUrl,
                    beforeEpoch,
                    deadline,
                  );
                }
              }
              break;
            }
            case "hover":
              await handle.hover(opts);
              break;
            case "fill":
              await handle.fill(payload.value ?? "", opts);
              break;
            case "press":
              await handle.press(payload.key ?? "", opts);
              break;
            case "selectOption":
              await handle.selectOption(
                payload.byLabel
                  ? { label: payload.value ?? "" }
                  : (payload.value ?? ""),
                opts,
              );
              break;
          }
          if (hintKey && fp && !usedHint) saveHint(this.state, hintKey, fp);
        } finally {
          await handle.dispose().catch(() => {});
        }
      });
    } else {
      assertMainFrame({ scope: target });
      const context =
        options.heal !== false && (kind === "click" || kind === "fill")
          ? { state: this.state, identityKey: this.identityKey }
          : undefined;
      if (kind === "click" && options.force) {
        const locator = page.locator(target).first();
        const beforeUrl = page.url();
        const beforeEpoch = epoch(page);
        await deadline.run(() =>
          forceClickWithOffscreenFallback(
            page,
            locator,
            beforeUrl,
            beforeEpoch,
            deadline,
          ),
        );
      } else {
        const strictClickTimeout =
          kind === "click"
            ? Math.min(
                deadline.timeout(),
                8_000,
                Math.max(500, Math.floor(deadline.timeout() / 2)),
              )
            : deadline.timeout();
        const action =
          kind === "fill"
            ? {
                kind: "fill" as const,
                selector: target,
                value: payload.value ?? "",
                timeoutMs: deadline.timeout(),
              }
            : kind === "press"
              ? {
                  kind: "press" as const,
                  selector: target,
                  key: payload.key ?? "",
                  timeoutMs: deadline.timeout(),
                }
              : kind === "selectOption"
                ? {
                    kind: "selectOption" as const,
                    selector: target,
                    value: payload.byLabel
                      ? { label: payload.value ?? "" }
                      : (payload.value ?? ""),
                    timeoutMs: deadline.timeout(),
                  }
                : { kind, selector: target, timeoutMs: strictClickTimeout };
        const beforeUrl = page.url();
        const beforeEpoch = epoch(page);
        const receipt = await executeAction(page, action, deadline, context);
        if (receipt.status !== "confirmed") {
          if (
            kind === "click" &&
            (page.url() !== beforeUrl || epoch(page) !== beforeEpoch)
          ) {
            // Navigation already succeeded even though the click protocol timed out or detached.
          } else if (
            kind === "click" &&
            !deadline.signal().aborted &&
            deadline.remainingMs() > 200 &&
            receipt.status === "failed" &&
            receipt.error === "CLICK_BLOCKED" &&
            (await page.locator(target).count()) === 1
          ) {
            const locator = page.locator(target).first();
            await deadline.run(() =>
              forceClickWithOffscreenFallback(
                page,
                locator,
                beforeUrl,
                beforeEpoch,
                deadline,
              ),
            );
          } else {
            throw new ObxError(
              receipt.status === "uncertain"
                ? "ACTION_UNCERTAIN"
                : (receipt.error ?? "ACTION_FAILED"),
              `${kind} failed on ${target}`,
            );
          }
        }
      }
    }
    const title = await deadline.run(() => page.title());
    return { ok: true as const, target, url: page.url(), title };
  }

  async click(target: string, options: BrowseActionOptions = {}) {
    return this.runLocatorAction(target, "click", {}, options);
  }

  async tap(target: string, options: { timeoutMs?: number } = {}) {
    validateCommand("tap", { ...options, target });
    const deadline = this.budget(options.timeoutMs);
    const page = this.activePage();
    const expected = epoch(page);
    if (this.pageRefs(page).get(target)?.shadow)
      throw new ObxError(
        "SHADOW_ACTION_UNSUPPORTED",
        "Shadow refs are read-only",
      );
    const ref = target.startsWith("@")
      ? this.resolveRef(page, target)
      : undefined;
    await requireTouch(page, deadline);
    let handle: ElementHandle;
    if (ref) {
      // Snapshot handles belong to the ref table. Never redirect a reordered ref.
      handle = this.nodes.get(ref.entry)!;
      const same = await deadline.run(() =>
        ref.locator.evaluateAll(
          (nodes, original) => nodes[0] === original,
          handle,
        ),
      );
      if (!same) throw new ObxError("STALE_TARGET", "The control has changed");
    } else {
      // Leave time for the pre-dispatch error to get back over the socket.
      const timeout = Math.min(
        1500,
        Math.max(1, Math.floor(deadline.timeout() * 0.75)),
      );
      try {
        handle = await page.locator(target).elementHandle({ timeout });
      } catch (error) {
        if (error instanceof Error && error.name === "TimeoutError")
          throw new ObxError(
            "TARGET_NOT_FOUND",
            "No element matched the tap selector",
          );
        if (
          error instanceof Error &&
          error.message.includes("strict mode violation")
        )
          throw new ObxError(
            "AMBIGUOUS_TARGET",
            "Tap selector matched multiple elements",
          );
        throw error;
      }
    }
    try {
      checkEpoch(page, expected);
      const title = await tapElement(
        page,
        handle,
        expected,
        deadline,
        this.state,
      );
      return { ok: true as const, target, url: page.url(), title };
    } finally {
      if (!ref) void handle.dispose().catch(() => {});
    }
  }

  async fill(target: string, value: string, options: BrowseActionOptions = {}) {
    return this.runLocatorAction(target, "fill", { value }, options);
  }

  async press(
    target: string,
    key: string,
    options: { timeoutMs?: number } = {},
  ) {
    return {
      ...(await this.runLocatorAction(target, "press", { key }, options)),
      key,
    };
  }

  async select(
    target: string,
    value: string,
    options: { byLabel?: boolean; timeoutMs?: number } = {},
  ) {
    return {
      ...(await this.runLocatorAction(
        target,
        "selectOption",
        { value, byLabel: options.byLabel },
        options,
      )),
      value,
    };
  }

  async type(
    target: string,
    text: string,
    options: { delay?: number; timeoutMs?: number } = {},
  ) {
    const deadline = this.budget(options.timeoutMs);
    const page = this.activePage();
    if (/^@e\d+$/.test(target)) {
      const { entry, locator } = this.resolveRef(page, target);
      await deadline.run(async () => {
        const opts = { timeout: deadline.timeout() };
        const handle = await locator.elementHandle(opts);
        try {
          checkEpoch(page, entry.epoch);
          await handle.click(opts);
          await handle.type(text, {
            delay: options.delay,
            timeout: deadline.timeout(),
          });
        } finally {
          await handle.dispose().catch(() => {});
        }
      });
    } else {
      assertMainFrame({ scope: target });
      const locator = page.locator(target).first();
      await deadline.run(async () => {
        await locator.click({ timeout: deadline.timeout() });
        await locator.pressSequentially(text, {
          delay: options.delay,
          timeout: deadline.timeout(),
        });
      });
    }
    const title = await deadline.run(() => page.title());
    return {
      ok: true as const,
      target,
      length: text.length,
      url: page.url(),
      title,
    };
  }

  private async toggleChecked(
    target: string,
    desired: boolean,
    options: { timeoutMs?: number } = {},
  ) {
    const deadline = this.budget(options.timeoutMs);
    const page = this.activePage();
    let before = false;
    let after = false;
    if (/^@e\d+$/.test(target)) {
      const { entry, locator } = this.resolveRef(page, target);
      await deadline.run(async () => {
        const opts = { timeout: deadline.timeout() };
        const handle = await locator.elementHandle(opts);
        try {
          checkEpoch(page, entry.epoch);
          before = await handle.isChecked();
          if (desired) await handle.check(opts);
          else await handle.uncheck(opts);
          after = await handle.isChecked();
        } finally {
          await handle.dispose().catch(() => {});
        }
      });
    } else {
      assertMainFrame({ scope: target });
      const locator = page.locator(target).first();
      await deadline.run(async () => {
        const opts = { timeout: deadline.timeout() };
        before = await locator.isChecked(opts);
        if (desired) await locator.check(opts);
        else await locator.uncheck(opts);
        after = await locator.isChecked(opts);
      });
    }
    const title = await deadline.run(() => page.title());
    return {
      ok: true as const,
      target,
      before,
      after,
      changed: before !== after,
      url: page.url(),
      title,
    };
  }

  async check(target: string, options: { timeoutMs?: number } = {}) {
    return this.toggleChecked(target, true, options);
  }

  async uncheck(target: string, options: { timeoutMs?: number } = {}) {
    return this.toggleChecked(target, false, options);
  }

  async hover(target: string, options: { timeoutMs?: number } = {}) {
    return this.runLocatorAction(target, "hover", {}, options);
  }

  async scroll(
    direction: "up" | "down" | "left" | "right" = "down",
    amount = 600,
    options: { target?: string; timeoutMs?: number } = {},
  ) {
    if (
      direction !== "up" &&
      direction !== "down" &&
      direction !== "left" &&
      direction !== "right"
    )
      throw new ObxError(
        "INVALID_OPTION",
        "direction must be 'up', 'down', 'left', or 'right'",
      );
    if (!Number.isFinite(amount) || amount < 0)
      throw new ObxError("INVALID_OPTION", "amount must be non-negative");
    const deadline = this.budget(options.timeoutMs);
    const page = this.activePage();
    const reqX =
      direction === "left" ? -amount : direction === "right" ? amount : 0;
    const reqY =
      direction === "up" ? -amount : direction === "down" ? amount : 0;

    let targetHandle: ElementHandle | null = null;
    if (options.target) {
      if (/^@e\d+$/.test(options.target)) {
        const { entry, locator } = this.resolveRef(page, options.target);
        targetHandle = await deadline.run(() =>
          locator.elementHandle({ timeout: deadline.timeout() }),
        );
        checkEpoch(page, entry.epoch);
      } else {
        assertMainFrame({ scope: options.target });
        targetHandle = await deadline.run(() =>
          page
            .locator(options.target!)
            .first()
            .elementHandle({ timeout: deadline.timeout() }),
        );
      }
      if (!targetHandle)
        throw new ObxError(
          "TARGET_MISS",
          `Scroll target not found: ${options.target}`,
        );
    }

    const measure = async () =>
      deadline.run(() =>
        page.evaluate(
          ({ el }) => {
            const chain: {
              x: number;
              y: number;
              maxX: number;
              maxY: number;
            }[] = [];
            let cur: Element | null =
              (el as Element | null) ?? document.scrollingElement;
            const seen = new Set<Element>();
            while (cur && !seen.has(cur)) {
              seen.add(cur);
              chain.push({
                x: Math.round(cur.scrollLeft),
                y: Math.round(cur.scrollTop),
                maxX: Math.max(
                  0,
                  Math.round(cur.scrollWidth - cur.clientWidth),
                ),
                maxY: Math.max(
                  0,
                  Math.round(cur.scrollHeight - cur.clientHeight),
                ),
              });
              cur = cur.parentElement;
            }
            const root = document.scrollingElement;
            if (root && !seen.has(root)) {
              chain.push({
                x: Math.round(root.scrollLeft),
                y: Math.round(root.scrollTop),
                maxX: Math.max(
                  0,
                  Math.round(root.scrollWidth - root.clientWidth),
                ),
                maxY: Math.max(
                  0,
                  Math.round(root.scrollHeight - root.clientHeight),
                ),
              });
            }
            return chain;
          },
          { el: targetHandle },
        ),
      );

    try {
      const before = await measure();
      if (targetHandle) {
        const box = await deadline.run(() => targetHandle!.boundingBox());
        if (box) {
          await deadline.run(() =>
            page.mouse.move(box.x + box.width / 2, box.y + box.height / 2),
          );
        }
      }
      await deadline.run(() => page.mouse.wheel(reqX, reqY));
      await deadline.run(() => Bun.sleep(40));
      const after = await measure();

      let deltaX = 0;
      let deltaY = 0;
      let atBoundary = false;
      const count = Math.min(before.length, after.length);
      for (let i = 0; i < count; i++) {
        const dx = after[i].x - before[i].x;
        const dy = after[i].y - before[i].y;
        if (Math.abs(dx) > Math.abs(deltaX)) deltaX = dx;
        if (Math.abs(dy) > Math.abs(deltaY)) deltaY = dy;
      }
      const primary = after[0];
      if (primary) {
        if (direction === "up") atBoundary = primary.y <= 0;
        else if (direction === "down") atBoundary = primary.y >= primary.maxY;
        else if (direction === "left") atBoundary = primary.x <= 0;
        else if (direction === "right") atBoundary = primary.x >= primary.maxX;
      }
      return {
        ok: true as const,
        direction,
        amount,
        deltaX,
        deltaY,
        moved: deltaX !== 0 || deltaY !== 0,
        atBoundary,
      };
    } finally {
      await targetHandle?.dispose().catch(() => {});
    }
  }

  async wait(options: BrowseWaitOptions) {
    const { ms, selector, text, textGone, url, timeout } = options;
    if (
      ms === undefined &&
      selector === undefined &&
      text === undefined &&
      textGone === undefined &&
      url === undefined
    ) {
      throw new ObxError(
        "INVALID_OPTION",
        "wait requires one of ms, selector, text, textGone, or url",
      );
    }
    const deadline = this.budget(timeout);
    const page = this.activePage();
    await deadline.run(async () => {
      if (ms !== undefined) {
        if (!Number.isFinite(ms) || ms < 0)
          throw new ObxError("INVALID_OPTION", "Invalid wait duration");
        if (ms >= deadline.timeout())
          throw new ObxError("DEADLINE_EXCEEDED", "Wait exceeds deadline");
        await Bun.sleep(ms);
      }
      if (selector !== undefined) {
        assertMainFrame({ scope: selector });
        await page
          .locator(selector)
          .first()
          .waitFor({ state: "visible", timeout: deadline.timeout() });
      }
      if (text !== undefined) {
        await page
          .getByText(text)
          .visible()
          .first()
          .waitFor({ state: "visible", timeout: deadline.timeout() });
      }
      if (textGone !== undefined) {
        await page
          .getByText(textGone)
          .visible()
          .first()
          .waitFor({ state: "hidden", timeout: deadline.timeout() });
      }
      if (url !== undefined) {
        await page.waitForURL(
          url.includes("*")
            ? url
            : (candidate) =>
                candidate.href === url || candidate.href.includes(url),
          { timeout: deadline.timeout() },
        );
      }
    });
    return { ok: true as const, url: page.url() };
  }

  async eval(expression: string, options: { timeoutMs?: number } = {}) {
    if (!expression.trim())
      throw new ObxError("INVALID_OPTION", "Expected JavaScript expression");
    const deadline = this.budget(options.timeoutMs);
    const page = this.activePage();
    const raw = await deadline.run(() => page.evaluate(expression));
    const value = toJsonSafe(raw) ?? null;
    return { ok: true as const, value };
  }

  async read(options: BrowseReadOptions = {}): Promise<PageRead> {
    if (options.stripDataUri && options.format === "rawHtml") {
      throw new ObxError(
        "INVALID_OPTION",
        "Cannot combine --strip-data-uri with --format rawHtml",
      );
    }
    const deadline = this.budget(options.timeoutMs);
    const page = this.activePage();
    const captureOpts = {
      preserveRaw: options.format === "rawHtml",
      stripDataUri: options.stripDataUri,
    };
    let doc: Awaited<ReturnType<typeof capture>>;
    try {
      doc = await capture(page, captureOpts, deadline);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        !/execution context was destroyed|cannot find context/i.test(msg) ||
        deadline.signal().aborted ||
        deadline.remainingMs() <= 500
      )
        throw err;
      await page
        .waitForLoadState("domcontentloaded", {
          timeout: Math.min(5_000, deadline.timeout()),
        })
        .catch(() => {});
      doc = await capture(page, captureOpts, deadline);
    }
    validateUrl(doc.url, this.allowPrivate);
    return deadline.run(() =>
      project(
        {
          ...doc,
          mode: "browser",
          finalUrl: doc.url,
          status: this.statusByPage.get(page) ?? null,
          contentType: "text/html",
          transportBytes: null,
          documentBytes: doc.bytes,
        },
        {
          url: doc.url,
          query: options.query,
          onlyMainContent: !options.full,
          contentSelector: options.contentSelector,
          schema: options.schema,
          baseline: options.baseline,
          redactPII: options.redactPII,
          sanitize: options.sanitize,
          format: options.format,
          includeTables: options.tables,
          includeMicrodata: options.microdata,
        },
      ),
    );
  }

  async recon(options: BrowseReconOptions = {}): Promise<BrowseReconResult> {
    const page = this.activePage();
    const limit = options.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TELEMETRY) {
      throw new ObxError(
        "INVALID_OPTION",
        `limit must be an integer between 1 and ${MAX_TELEMETRY}`,
      );
    }
    const view = options.view ?? "all";
    const since = options.since ?? 0;
    const typeFilter = options.type?.trim().toLowerCase();
    const statusFilter = options.status?.trim();
    const telemetry = this.telemetryByPage.get(page);

    const rawRequests = telemetry?.requests ?? [];
    const rawConsole = telemetry?.console ?? [];
    const rawErrors = telemetry?.errors ?? [];
    const evicted = telemetry
      ? { ...telemetry.evicted }
      : { requests: 0, console: 0, errors: 0 };
    const nextCursor = telemetry?.seq ?? 0;

    // Filter BEFORE limiting.
    const filteredRequests =
      view === "all" || view === "network"
        ? rawRequests
            .filter(
              (r) =>
                r.seq > since &&
                (!typeFilter || r.resourceType.toLowerCase() === typeFilter) &&
                matchesStatusFilter(r.status, statusFilter),
            )
            .slice(-limit)
        : [];
    const apiEndpoints = filteredRequests.filter(isApiEndpoint);
    const filteredConsole =
      view === "all" || view === "console"
        ? rawConsole.filter((c) => c.seq > since).slice(-limit)
        : [];
    const filteredErrors =
      view === "all" || view === "errors"
        ? rawErrors.filter((e) => e.seq > since).slice(-limit)
        : [];

    if (options.clear && telemetry) {
      telemetry.requests.length = 0;
      telemetry.console.length = 0;
      telemetry.errors.length = 0;
    }

    return {
      url: redactUrlPII(page.url()),
      requests: filteredRequests,
      apiEndpoints,
      console: filteredConsole,
      errors: filteredErrors,
      nextCursor,
      evicted,
    };
  }

  async shot(options: BrowseShotOptions = {}): Promise<BrowseShotResult> {
    if (options.ref && options.selector) {
      throw new ObxError(
        "INVALID_OPTION",
        "Cannot combine --ref and --selector",
      );
    }
    if (
      (options.ref || options.selector) &&
      (options.fullPage || options.pdf)
    ) {
      throw new ObxError(
        "INVALID_OPTION",
        "Element capture cannot combine with --full-page or --pdf",
      );
    }
    if (options.annotate && (options.pdf || options.ref || options.selector)) {
      throw new ObxError(
        "INVALID_OPTION",
        "Cannot combine --annotate with --pdf, --ref, or --selector",
      );
    }
    const deadline = this.budget(options.timeoutMs);
    const page = this.activePage();
    const format: "png" | "pdf" = options.pdf ? "pdf" : "png";
    const outPath =
      options.path ||
      join(
        Bun.env.OBX_RUN_DIR || join(tmpdir(), "obx/runs"),
        `${Date.now()}-shot.${format}`,
      );

    let bytes: Uint8Array;
    let boxesDrawn: number | undefined;
    let boxesSkipped: number | undefined;

    if (options.pdf) {
      bytes = new Uint8Array(
        await deadline.run(() => page.pdf({ printBackground: true })),
      );
    } else if (options.ref) {
      const { entry } = this.resolveRef(page, options.ref);
      bytes = new Uint8Array(
        await deadline.run(async () => {
          checkEpoch(page, entry.epoch);
          return this.nodes.get(entry)!.screenshot({
            type: "png",
            timeout: deadline.timeout(),
          });
        }),
      );
    } else if (options.selector) {
      assertMainFrame({ scope: options.selector });
      bytes = new Uint8Array(
        await deadline.run(() =>
          page
            .locator(options.selector!)
            .first()
            .screenshot({ type: "png", timeout: deadline.timeout() }),
        ),
      );
    } else if (options.annotate) {
      const existingRefs = this.pageRefs(page);
      if (!existingRefs.size) {
        await this.snapshot({
          interactiveOnly: true,
          timeout: deadline.timeout(),
        });
      }
      const currentRefs = [...this.pageRefs(page).values()]
        .filter((r) => !r.readOnly && r.frameIndex === undefined && !r.shadow)
        .slice(0, 64);
      const before = epoch(page);
      const boxes: AnnotationBox[] = [];
      for (const entry of currentRefs) {
        if (entry.epoch !== before || epoch(page) !== before) continue;
        const handle = this.nodes.get(entry);
        if (!handle) continue;
        const box = await deadline
          .run(() => handle.boundingBox())
          .catch(() => null);
        if (box) boxes.push({ label: entry.ref, ...box });
      }
      const shot = await capturePng(page, deadline, options);
      if (shot.geometry && epoch(page) === before && boxes.length) {
        const annotated = await deadline.run(() =>
          annotatePng(shot.bytes, boxes, shot.geometry),
        );
        bytes = annotated.bytes;
        boxesDrawn = annotated.boxesDrawn;
      } else {
        bytes = shot.bytes;
        boxesDrawn = 0;
      }
      boxesSkipped = currentRefs.length - boxesDrawn;
    } else {
      bytes = (await capturePng(page, deadline, options)).bytes;
    }

    await Bun.write(outPath, bytes, { createPath: true });
    return {
      path: outPath,
      bytes: bytes.length,
      format,
      ...(options.annotate
        ? { annotated: true, boxesDrawn, boxesSkipped }
        : {}),
    };
  }

  async stateSave(
    path: string,
    options: { timeoutMs?: number } = {},
  ): Promise<BrowseStateSaveResult> {
    if (!path.trim())
      throw new ObxError("INVALID_OPTION", "Expected output path for state");
    try {
      if (lstatSync(path).isSymbolicLink()) {
        throw new ObxError(
          "INVALID_OPTION",
          `Refusing to write storage state through symlink: ${path}`,
        );
      }
    } catch (err) {
      if (err instanceof ObxError) throw err;
      // File does not exist yet — safe to create.
    }

    const deadline = this.budget(options.timeoutMs);
    const page = this.activePage();
    let mode: "native" | "fallback" = "native";
    let skippedOrigins = 0;

    const storage: StoredStorageState = await deadline.run(async () => {
      try {
        return await page.context().storageState();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (
          !/setBypassServiceWorker|Unknown Network method|not implemented/i.test(
            msg,
          )
        )
          throw err;
        mode = "fallback";
        const cookies = await page.context().cookies();
        const originMap = new Map<
          string,
          Array<{ name: string; value: string }>
        >();
        for (const p of this.pages) {
          const parsed = URL.parse(p.url());
          if (!parsed || !/^https?:$/.test(parsed.protocol)) {
            skippedOrigins++;
            continue;
          }
          if (originMap.has(parsed.origin)) continue;
          try {
            const entries = await p.evaluate(() => {
              const items: Array<{ name: string; value: string }> = [];
              for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (k !== null)
                  items.push({ name: k, value: localStorage.getItem(k) ?? "" });
              }
              return items;
            });
            originMap.set(parsed.origin, entries);
          } catch {
            skippedOrigins++;
          }
        }
        return {
          cookies,
          origins: [...originMap.entries()].map(([origin, localStorage]) => ({
            origin,
            localStorage,
          })),
        };
      }
    });

    const dir = dirname(path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = join(
      dir,
      `.obx-state-${process.pid}-${crypto.randomUUID()}.tmp`,
    );
    try {
      writeFileSync(tmpPath, JSON.stringify(storage, null, 2) + "\n", {
        mode: 0o600,
      });
      renameSync(tmpPath, path);
    } catch (err) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure.
      }
      throw err;
    }

    return {
      path,
      mode,
      cookies: (storage.cookies ?? []).length,
      origins: (storage.origins ?? []).length,
      skippedOrigins,
    };
  }

  async act(
    steps: readonly BrowseStep[],
    options: { readOnly?: boolean; timeoutMs?: number } = {},
  ) {
    const deadline = this.budget(options.timeoutMs);
    validateSteps(steps, options.readOnly);
    const plan = steps.map((step) => ({ ...step }));
    const results: {
      step: number;
      kind: BrowseStep["kind"];
      result: unknown;
    }[] = [];
    try {
      for (const [i, input] of plan.entries()) {
        const remaining = deadline.timeout();
        const step = {
          ...input,
          timeoutMs: Math.min(
            ("timeoutMs" in input && input.timeoutMs) || remaining,
            remaining,
          ),
          timeout: Math.min(
            ("timeout" in input && input.timeout) || remaining,
            remaining,
          ),
        };
        let result: unknown;
        switch (step.kind) {
          case "open":
            result = await this.open(step.url, step);
            break;
          case "back":
            result = await this.back({ timeoutMs: step.timeoutMs });
            break;
          case "forward":
            result = await this.forward({ timeoutMs: step.timeoutMs });
            break;
          case "reload":
            result = await this.reload({ timeoutMs: step.timeoutMs });
            break;
          case "snapshot":
            result = await this.snapshot(step);
            break;
          case "read":
            result = await this.read(step);
            break;
          case "click":
            result = await this.click(step.target, {
              heal: step.heal,
              force: step.force,
              timeoutMs: step.timeoutMs,
            });
            break;
          case "tap":
            result = await this.tap(step.target, { timeoutMs: step.timeoutMs });
            break;
          case "fill":
            result = await this.fill(step.target, step.value, {
              heal: step.heal,
              timeoutMs: step.timeoutMs,
            });
            break;
          case "type":
            result = await this.type(step.target, step.text, {
              delay: step.delay,
              timeoutMs: step.timeoutMs,
            });
            break;
          case "check":
            result = await this.check(step.target, {
              timeoutMs: step.timeoutMs,
            });
            break;
          case "uncheck":
            result = await this.uncheck(step.target, {
              timeoutMs: step.timeoutMs,
            });
            break;
          case "press":
            result = await this.press(step.target, step.key, {
              timeoutMs: step.timeoutMs,
            });
            break;
          case "select":
            result = await this.select(step.target, step.value, {
              byLabel: step.byLabel,
              timeoutMs: step.timeoutMs,
            });
            break;
          case "hover":
            result = await this.hover(step.target, {
              timeoutMs: step.timeoutMs,
            });
            break;
          case "scroll":
            result = await this.scroll(step.direction, step.amount, {
              target: step.target,
              timeoutMs: step.timeoutMs,
            });
            break;
          case "wait":
            result = await this.wait(step);
            break;
          case "eval":
            result = await this.eval(step.expression, {
              timeoutMs: step.timeoutMs,
            });
            break;
          case "recon":
            result = await this.recon(step);
            break;
          default:
            throw new ObxError(
              "INVALID_OPTION",
              `Unknown step kind at index ${i}`,
            );
        }
        results.push({ step: i, kind: step.kind, result });
      }
      deadline.assertNotExpired();
    } catch (error) {
      if (error instanceof ObxError && error.code === "ACTION_UNCERTAIN")
        throw error;
      if (
        !deadline.remainingMs() ||
        (error instanceof ObxError && error.code === "DEADLINE_EXCEEDED") ||
        (error instanceof Error && error.name === "TimeoutError")
      )
        throw new ObxError(
          "DEADLINE_EXCEEDED",
          `Recipe deadline exceeded after ${results.length}/${steps.length} completed steps`,
        );
      throw error;
    }
    return { ok: true as const, steps: results };
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const page of [...this.pages]) {
      await this.releaseManagedPage(page);
    }
    this.pages.length = 0;
    await this.connection.close();
    this.state.close();
  }
}
