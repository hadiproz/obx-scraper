import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type {
  ConsoleMessage,
  Page,
  Request,
  Response,
  Route,
} from "playwright-core";
import { resolveTarget, validateUrl } from "../acquire/network-policy";
import { capture } from "../engine/capture";
import { createConnection, type Connection } from "../engine/connection";
import { executeAction } from "../engine/actions";
import type { EngineOptions } from "../engine/process";
import { assertMainFrame, byRole, type Role } from "../engine/semantics";
import { Deadline, ObxError } from "../runtime/deadline";
import { project, type PageRead } from "../runtime/project";
import type { ScrapeRequest } from "../runtime/request";
import { StateDatabase } from "../state/database";
import { lookupHint, saveHint } from "../state/hints";
import { attributes, fingerprint, matches } from "../targets/fingerprint";
import { checkEpoch, epoch, observePage } from "../targets/observe";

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
}

export interface BrowseSnapshotOptions {
  scope?: string;
  interactiveOnly?: boolean;
  timeout?: number;
}

export interface BrowseSnapshotResult {
  url: string;
  title: string;
  epoch: string;
  tree: string;
  refs: Omit<BrowseRef, "epoch" | "frameSelector">[];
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
  tables?: boolean;
  microdata?: boolean;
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
  index: number;
  url: string;
  title: string;
  active: boolean;
}

export interface ReconRequest {
  url: string;
  method: string;
  resourceType: string;
  status: number | null;
  contentType: string | null;
  ts: number;
}

export interface ReconConsole {
  type: string;
  text: string;
  ts: number;
}

export interface ReconError {
  message: string;
  ts: number;
}

export interface BrowseReconResult {
  url: string;
  requests: ReconRequest[];
  apiEndpoints: ReconRequest[];
  console: ReconConsole[];
  errors: ReconError[];
}

export interface BrowseShotOptions {
  path?: string;
  fullPage?: boolean;
  ref?: string;
  selector?: string;
  pdf?: boolean;
  timeoutMs?: number;
}

export interface BrowseShotResult {
  path: string;
  bytes: number;
  format: "png" | "pdf";
}

export interface BrowseStateSaveResult {
  path: string;
  cookies: number;
  origins: number;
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
  byRequest: WeakMap<Request, ReconRequest>;
  detach: () => void;
}

export type BrowseStep =
  | { kind: "open"; url: string; timeoutMs?: number }
  | ({ kind: "snapshot" } & BrowseSnapshotOptions)
  | ({ kind: "read" } & BrowseReadOptions)
  | ({ kind: "click"; target: string } & BrowseActionOptions)
  | ({ kind: "fill"; target: string; value: string } & BrowseActionOptions)
  | { kind: "press"; target: string; key: string; timeoutMs?: number }
  | { kind: "select"; target: string; value: string; timeoutMs?: number }
  | { kind: "hover"; target: string; timeoutMs?: number }
  | {
      kind: "scroll";
      direction?: "up" | "down";
      amount?: number;
      timeoutMs?: number;
    }
  | ({ kind: "wait" } & BrowseWaitOptions)
  | { kind: "eval"; expression: string; timeoutMs?: number }
  | { kind: "recon"; limit?: number };

const MUTATING_STEPS = new Set<BrowseStep["kind"]>([
  "click",
  "fill",
  "press",
  "select",
  "eval",
]);

const MAX_TELEMETRY = 200;
const STATIC_ASSET_RE =
  /\.(?:js|mjs|cjs|css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|map)(?:$|\?)/i;
const API_PATH_RE = /\/(?:api|graphql|v\d+)\//i;

const INTERACTIVE_LINE_RE =
  /^(\s*- (button|link|checkbox|combobox|radio|textbox|searchbox|option|switch|menuitem|tab|slider|spinbutton)(?: ("(?:[^"\\\n]|\\.)*"))?)(?=[: \n]|$)/;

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

function pushBounded<T>(list: T[], item: T) {
  list.push(item);
  if (list.length > MAX_TELEMETRY) list.splice(0, list.length - MAX_TELEMETRY);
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

const OFFSCREEN_CLICK_RE =
  /outside of the viewport|not visible|could not be scrolled/i;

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
    const msg = forceErr instanceof Error ? forceErr.message : String(forceErr);
    if (!OFFSCREEN_CLICK_RE.test(msg)) throw forceErr;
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
  private readonly statusByPage = new WeakMap<Page, number | null>();
  private readonly telemetryByPage = new WeakMap<Page, PageTelemetry>();
  private stateApplied = false;
  private activeIndex = 0;
  private closed = false;

  constructor(options: BrowseSessionOptions = {}) {
    if (options.storageStatePath) {
      let raw: string;
      try {
        raw = readFileSync(options.storageStatePath, "utf8");
      } catch {
        throw new ObxError(
          "INVALID_OPTION",
          `Cannot read storage state file: ${options.storageStatePath}`,
        );
      }
      try {
        this.initialStorageState = JSON.parse(raw) as StoredStorageState;
      } catch {
        throw new ObxError(
          "INVALID_OPTION",
          `Invalid storage state JSON: ${options.storageStatePath}`,
        );
      }
    }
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
    const byRequest = new WeakMap<Request, ReconRequest>();

    const onRequest = (req: Request) => {
      const entry: ReconRequest = {
        url: req.url(),
        method: req.method(),
        resourceType: req.resourceType(),
        status: null,
        contentType: null,
        ts: Date.now(),
      };
      byRequest.set(req, entry);
      pushBounded(requests, entry);
    };
    const onResponse = (res: Response) => {
      const entry = byRequest.get(res.request());
      if (entry) {
        entry.status = res.status();
        entry.contentType = res.headers()["content-type"] ?? null;
      }
    };
    const onConsole = (msg: ConsoleMessage) => {
      pushBounded(consoleLogs, {
        type: msg.type(),
        text: msg.text(),
        ts: Date.now(),
      });
    };
    const onPageError = (err: Error) => {
      pushBounded(errors, {
        message: err.message || String(err),
        ts: Date.now(),
      });
    };

    page.on("request", onRequest);
    page.on("response", onResponse);
    page.on("console", onConsole);
    page.on("pageerror", onPageError);

    const telemetry: PageTelemetry = {
      requests,
      console: consoleLogs,
      errors,
      byRequest,
      detach: () => {
        page.off("request", onRequest);
        page.off("response", onResponse);
        page.off("console", onConsole);
        page.off("pageerror", onPageError);
      },
    };
    this.telemetryByPage.set(page, telemetry);
    return telemetry;
  }

  private async applyInitialStorageState(page: Page, deadline: Deadline) {
    if (this.stateApplied || !this.initialStorageState) return;
    this.stateApplied = true;
    const context = page.context();
    const { cookies, origins } = this.initialStorageState;
    if (cookies?.length) {
      await deadline.run(() => context.addCookies(cookies));
    }
    if (origins?.length) {
      const map: Record<string, { name: string; value: string }[]> = {};
      for (const entry of origins) {
        if (entry?.origin && entry.localStorage?.length) {
          map[entry.origin] = entry.localStorage;
        }
      }
      if (Object.keys(map).length) {
        await deadline.run(() =>
          context.addInitScript((originMap) => {
            const entries = originMap[window.location.origin];
            if (!entries) return;
            for (const item of entries) {
              try {
                if (window.localStorage.getItem(item.name) === null) {
                  window.localStorage.setItem(item.name, item.value);
                }
              } catch {
                // Ignore storage errors on opaque origins.
              }
            }
          }, map),
        );
      }
    }
  }

  private async createManagedPage(deadline: Deadline): Promise<Page> {
    this.assertOpen();
    const { page, release } = await this.connection.acquire(deadline);
    await this.applyInitialStorageState(page, deadline);
    const guard = async (route: Route) => {
      try {
        const target = validateUrl(route.request().url(), this.allowPrivate);
        await resolveTarget(target, this.allowPrivate, new Deadline(10_000));
        await route.fallback();
      } catch {
        await route.abort().catch(() => {});
      }
    };
    await deadline.run(() => page.route("**/*", guard));
    this.attachTelemetry(page);
    this.refsByPage.set(page, new Map());
    this.statusByPage.set(page, null);
    this.pages.push(page);
    this.releases.set(page, release);
    this.guards.set(page, guard);
    this.activeIndex = this.pages.length - 1;
    return page;
  }

  private async releaseManagedPage(page: Page) {
    this.telemetryByPage.get(page)?.detach();
    this.telemetryByPage.delete(page);
    this.refsByPage.delete(page);
    this.statusByPage.delete(page);
    const guard = this.guards.get(page);
    if (guard) {
      this.guards.delete(page);
      await page.unroute("**/*", guard).catch(() => {});
    }
    const release = this.releases.get(page);
    if (release) {
      this.releases.delete(page);
      await release().catch(() => {});
    }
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
  ): Promise<BrowseOpenResult> {
    const url = validateUrl(input, this.allowPrivate);
    await resolveTarget(url, this.allowPrivate, deadline);
    const response = await deadline.run(() =>
      page.goto(url.href, {
        timeout: deadline.timeout(),
        waitUntil: "load",
      }),
    );
    const status = response?.status() ?? null;
    this.statusByPage.set(page, status);
    validateUrl(page.url(), this.allowPrivate);
    this.pageRefs(page).clear();
    const title = await deadline.run(() => page.title());
    return { url: page.url(), title, status };
  }

  async open(
    input: string,
    options: { timeoutMs?: number } = {},
  ): Promise<BrowseOpenResult> {
    const deadline = this.budget(options.timeoutMs);
    const page = await this.ensurePage(deadline);
    return this.navigatePage(page, input, deadline);
  }

  async tabsList(): Promise<{ activeIndex: number; tabs: BrowseTabInfo[] }> {
    this.assertOpen();
    const tabs: BrowseTabInfo[] = [];
    for (let i = 0; i < this.pages.length; i++) {
      const page = this.pages[i];
      if (page.isClosed()) continue;
      const title = await page.title().catch(() => "");
      tabs.push({
        index: i,
        url: page.url(),
        title,
        active: i === this.activeIndex,
      });
    }
    return { activeIndex: this.activeIndex, tabs };
  }

  async tabsNew(
    url?: string,
    options: { timeoutMs?: number } = {},
  ): Promise<{
    index: number;
    url: string;
    title: string;
    status: number | null;
  }> {
    const deadline = this.budget(options.timeoutMs);
    const page = await this.createManagedPage(deadline);
    if (url) {
      const nav = await this.navigatePage(page, url, deadline);
      return { index: this.activeIndex, ...nav };
    }
    return {
      index: this.activeIndex,
      url: page.url(),
      title: "",
      status: null,
    };
  }

  async tabsSwitch(index: number) {
    this.assertOpen();
    if (!Number.isInteger(index) || index < 0 || index >= this.pages.length) {
      throw new ObxError(
        "INVALID_OPTION",
        `Tab index ${index} out of range (0..${Math.max(0, this.pages.length - 1)})`,
      );
    }
    const page = this.pages[index];
    if (page.isClosed())
      throw new ObxError("INVALID_OPTION", `Tab ${index} is already closed`);
    this.activeIndex = index;
    const title = await page.title().catch(() => "");
    return { index, url: page.url(), title };
  }

  async tabsClose(index?: number) {
    this.assertOpen();
    if (!this.pages.length)
      throw new ObxError("NO_ACTIVE_PAGE", "No tabs open");
    const targetIdx = index ?? this.activeIndex;
    if (
      !Number.isInteger(targetIdx) ||
      targetIdx < 0 ||
      targetIdx >= this.pages.length
    ) {
      throw new ObxError(
        "INVALID_OPTION",
        `Tab index ${targetIdx} out of range (0..${this.pages.length - 1})`,
      );
    }
    const [removed] = this.pages.splice(targetIdx, 1);
    await this.releaseManagedPage(removed);
    if (!this.pages.length) {
      await this.createManagedPage(this.budget());
    } else if (this.activeIndex >= this.pages.length) {
      this.activeIndex = this.pages.length - 1;
    } else if (targetIdx < this.activeIndex) {
      this.activeIndex--;
    }
    return {
      closedIndex: targetIdx,
      activeIndex: this.activeIndex,
      remaining: this.pages.length,
    };
  }

  async snapshot(
    options: BrowseSnapshotOptions = {},
  ): Promise<BrowseSnapshotResult> {
    const deadline = this.budget(options.timeout);
    const page = this.activePage();
    const observation = await observePage(page, {
      scope: options.scope,
      timeout: deadline.timeout(),
    });
    const nextRefs = new Map<string, BrowseRef>();
    const counts = new Map<string, number>();
    const publicRefs: Omit<BrowseRef, "epoch" | "frameSelector">[] = [];
    const compactLines: string[] = [];

    for (let i = 0; i < observation.recipes.length; i++) {
      const recipe = observation.recipes[i];
      const ref = `@e${i + 1}`;
      const key = `${recipe.role}\0${recipe.name}`;
      const nth = counts.get(key) ?? 0;
      counts.set(key, nth + 1);
      const entry: BrowseRef = {
        ref,
        epoch: recipe.epoch,
        role: recipe.role,
        name: recipe.name,
        ...(recipe.url ? { url: recipe.url } : {}),
        nth,
        scope: recipe.scope,
        frameSelector: recipe.frameSelector,
      };
      nextRefs.set(ref, entry);
      publicRefs.push({
        ref,
        role: recipe.role,
        name: recipe.name,
        ...(recipe.url ? { url: recipe.url } : {}),
        nth,
        ...(recipe.scope ? { scope: recipe.scope } : {}),
      });
      const baseLine = recipe.name
        ? `${ref} [${recipe.role}] ${JSON.stringify(recipe.name)}`
        : `${ref} [${recipe.role}]`;
      compactLines.push(recipe.url ? `${baseLine} -> ${recipe.url}` : baseLine);
    }

    this.refsByPage.set(page, nextRefs);

    let tree: string;
    if (options.interactiveOnly) {
      tree = compactLines.join("\n");
    } else {
      let refIdx = 0;
      tree = observation.snapshot
        .split("\n")
        .map((line) => {
          const match = INTERACTIVE_LINE_RE.exec(line);
          if (!match) return line;
          const quoted = match[3];
          if (quoted) {
            try {
              JSON.parse(quoted);
            } catch {
              return line;
            }
          }
          const ref = `@e${++refIdx}`;
          const prefix = match[1];
          return `${prefix} [ref=${ref}]${line.slice(prefix.length)}`;
        })
        .join("\n");
    }

    const title = await deadline.run(() => page.title());
    return {
      url: page.url(),
      title,
      epoch: observation.epoch,
      tree,
      refs: publicRefs,
    };
  }

  private resolveRef(page: Page, target: string) {
    const entry = this.pageRefs(page).get(target);
    if (!entry)
      throw new ObxError(
        "STALE_TARGET",
        `Unknown or stale ref ${target}; run snapshot first`,
      );
    assertMainFrame({
      scope: entry.scope,
      frameSelector: entry.frameSelector,
    });
    checkEpoch(page, entry.epoch);
    const locator = byRole(page, entry.role, entry.name, {
      scope: entry.scope,
    }).nth(entry.nth);
    return { entry, locator };
  }

  private async runLocatorAction(
    target: string,
    kind: "click" | "fill" | "press" | "selectOption" | "hover",
    payload: { value?: string; key?: string },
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
              await handle.selectOption(payload.value ?? "", opts);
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
            ? Math.min(8_000, Math.max(500, Math.floor(deadline.timeout() / 2)))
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
                    value: payload.value ?? "",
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
            (await page.locator(target).count()) > 0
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
              receipt.error ?? "ACTION_FAILED",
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
    options: { timeoutMs?: number } = {},
  ) {
    return {
      ...(await this.runLocatorAction(
        target,
        "selectOption",
        { value },
        options,
      )),
      value,
    };
  }

  async hover(target: string, options: { timeoutMs?: number } = {}) {
    return this.runLocatorAction(target, "hover", {}, options);
  }

  async scroll(
    direction: "up" | "down" = "down",
    amount = 600,
    options: { timeoutMs?: number } = {},
  ) {
    if (direction !== "up" && direction !== "down")
      throw new ObxError("INVALID_OPTION", "direction must be 'up' or 'down'");
    if (!Number.isFinite(amount) || amount < 0)
      throw new ObxError("INVALID_OPTION", "amount must be non-negative");
    const deadline = this.budget(options.timeoutMs);
    const page = this.activePage();
    const deltaY = direction === "up" ? -amount : amount;
    await deadline.run(() => page.mouse.wheel(0, deltaY));
    return { ok: true as const, direction, amount };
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
          .first()
          .waitFor({ state: "visible", timeout: deadline.timeout() });
      }
      if (textGone !== undefined) {
        await page
          .getByText(textGone)
          .first()
          .waitFor({ state: "hidden", timeout: deadline.timeout() });
      }
      if (url !== undefined) {
        await page.waitForURL(url, { timeout: deadline.timeout() });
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
    const deadline = this.budget(options.timeoutMs);
    const page = this.activePage();
    let doc: Awaited<ReturnType<typeof capture>>;
    try {
      doc = await capture(
        page,
        { preserveRaw: options.format === "rawHtml" },
        deadline,
      );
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
      doc = await capture(
        page,
        { preserveRaw: options.format === "rawHtml" },
        deadline,
      );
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
          redactPII: options.redactPII,
          format: options.format,
          includeTables: options.tables,
          includeMicrodata: options.microdata,
        },
      ),
    );
  }

  async recon(options: { limit?: number } = {}): Promise<BrowseReconResult> {
    const page = this.activePage();
    const limit = options.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TELEMETRY) {
      throw new ObxError(
        "INVALID_OPTION",
        `limit must be an integer between 1 and ${MAX_TELEMETRY}`,
      );
    }
    const telemetry = this.telemetryByPage.get(page);
    const requests = (telemetry?.requests ?? []).slice(-limit);
    const apiEndpoints = requests.filter(isApiEndpoint);
    const consoleLogs = (telemetry?.console ?? []).slice(-limit);
    const errors = (telemetry?.errors ?? []).slice(-limit);
    return {
      url: page.url(),
      requests,
      apiEndpoints,
      console: consoleLogs,
      errors,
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
    if (options.pdf) {
      bytes = new Uint8Array(
        await deadline.run(() => page.pdf({ printBackground: true })),
      );
    } else if (options.ref) {
      const { entry, locator } = this.resolveRef(page, options.ref);
      bytes = new Uint8Array(
        await deadline.run(async () => {
          checkEpoch(page, entry.epoch);
          return locator.screenshot({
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
    } else {
      bytes = new Uint8Array(
        await deadline.run(() =>
          page.screenshot({
            type: "png",
            fullPage: Boolean(options.fullPage),
            timeout: deadline.timeout(),
          }),
        ),
      );
    }

    await Bun.write(outPath, bytes, { createPath: true });
    return { path: outPath, bytes: bytes.length, format };
  }

  async stateSave(
    path: string,
    options: { timeoutMs?: number } = {},
  ): Promise<BrowseStateSaveResult> {
    if (!path.trim())
      throw new ObxError("INVALID_OPTION", "Expected output path for state");
    const deadline = this.budget(options.timeoutMs);
    const page = this.activePage();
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
        const cookies = await page.context().cookies();
        const originMap = new Map<
          string,
          Array<{ name: string; value: string }>
        >();
        for (const p of this.pages) {
          const parsed = URL.parse(p.url());
          if (!parsed || !/^https?:$/.test(parsed.protocol)) continue;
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
            // Skip inaccessible/navigating pages.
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
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify(storage, null, 2) + "\n", {
      mode: 0o600,
    });
    return {
      path,
      cookies: (storage.cookies ?? []).length,
      origins: (storage.origins ?? []).length,
    };
  }

  async act(
    steps: readonly BrowseStep[],
    options: { readOnly?: boolean; timeoutMs?: number } = {},
  ) {
    const deadline = this.budget(options.timeoutMs);
    if (!Array.isArray(steps) || !steps.length)
      throw new ObxError(
        "INVALID_OPTION",
        "act requires a non-empty array of steps",
      );
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      if (!step || typeof step !== "object" || typeof step.kind !== "string")
        throw new ObxError("INVALID_OPTION", `Invalid step at index ${i}`);
      if (options.readOnly && MUTATING_STEPS.has(step.kind)) {
        throw new ObxError(
          "READ_ONLY",
          `Step ${i} (${step.kind}) is blocked in read-only mode`,
        );
      }
    }
    const results: {
      step: number;
      kind: BrowseStep["kind"];
      result: unknown;
    }[] = [];
    try {
      for (let i = 0; i < steps.length; i++) {
        const input = steps[i];
        const remaining = deadline.timeout();
        const step = {
          ...input,
          timeoutMs: Math.min(input.timeoutMs ?? remaining, remaining),
          timeout: Math.min(input.timeout ?? remaining, remaining),
        };
        let result: unknown;
        switch (step.kind) {
          case "open":
            result = await this.open(step.url, { timeoutMs: step.timeoutMs });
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
          case "fill":
            result = await this.fill(step.target, step.value, {
              heal: step.heal,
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
            result = await this.recon({ limit: step.limit });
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
