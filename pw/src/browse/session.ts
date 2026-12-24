import type { Page, Route } from "playwright-core";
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
import { checkEpoch, observePage } from "../targets/observe";

export interface BrowseSessionOptions extends EngineOptions {
  statePath?: string;
  identityKey?: string;
  timeoutMs?: number;
}

export interface BrowseRef {
  ref: string;
  epoch: string;
  role: Role;
  name: string;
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
  timeoutMs?: number;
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
  | { kind: "eval"; expression: string; timeoutMs?: number };

const MUTATING_STEPS = new Set<BrowseStep["kind"]>([
  "click",
  "fill",
  "press",
  "select",
  "eval",
]);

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

export class BrowseSession {
  private readonly connection: Connection;
  private readonly state: StateDatabase;
  private readonly allowPrivate: boolean;
  private readonly defaultTimeoutMs: number;
  private readonly identityKey?: string;
  private readonly pages: Page[] = [];
  private readonly releases = new Map<Page, () => Promise<void>>();
  private readonly guards = new Map<Page, (route: Route) => Promise<void>>();
  private activeIndex = 0;
  private refs = new Map<string, BrowseRef>();
  private currentStatus: number | null = null;
  private closed = false;

  constructor(private readonly options: BrowseSessionOptions = {}) {
    this.connection = createConnection({ ...options, idleTimeoutMs: 0 });
    this.state = new StateDatabase(options.statePath);
    this.allowPrivate = options.allowPrivateNetwork ?? false;
    this.defaultTimeoutMs = options.timeoutMs ?? 30_000;
    this.identityKey = options.identityKey ?? options.identity;
  }

  private assertOpen() {
    if (this.closed)
      throw new ObxError("SESSION_CLOSED", "Browse session is closed");
    this.connection.assertOpen();
  }

  private budget(timeoutMs?: number) {
    return new Deadline(timeoutMs ?? this.defaultTimeoutMs);
  }

  private async ensurePage(deadline: Deadline): Promise<Page> {
    this.assertOpen();
    const existing = this.pages[this.activeIndex];
    if (existing && !existing.isClosed()) return existing;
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
    await deadline.run(() => page.route("**/*", guard));
    this.pages.push(page);
    this.releases.set(page, release);
    this.guards.set(page, guard);
    this.activeIndex = this.pages.length - 1;
    return page;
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

  async open(
    input: string,
    options: { timeoutMs?: number } = {},
  ): Promise<BrowseOpenResult> {
    const deadline = this.budget(options.timeoutMs);
    const url = validateUrl(input, this.allowPrivate);
    await resolveTarget(url, this.allowPrivate, deadline);
    const page = await this.ensurePage(deadline);
    const response = await deadline.run(() =>
      page.goto(url.href, {
        timeout: deadline.timeout(),
        waitUntil: "load",
      }),
    );
    this.currentStatus = response?.status() ?? null;
    validateUrl(page.url(), this.allowPrivate);
    this.refs.clear();
    const title = await deadline.run(() => page.title());
    return { url: page.url(), title, status: this.currentStatus };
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
        nth,
        scope: recipe.scope,
        frameSelector: recipe.frameSelector,
      };
      nextRefs.set(ref, entry);
      publicRefs.push({
        ref,
        role: recipe.role,
        name: recipe.name,
        nth,
        ...(recipe.scope ? { scope: recipe.scope } : {}),
      });
      compactLines.push(
        recipe.name
          ? `${ref} [${recipe.role}] ${JSON.stringify(recipe.name)}`
          : `${ref} [${recipe.role}]`,
      );
    }

    this.refs = nextRefs;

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
    const entry = this.refs.get(target);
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
      await deadline.run(async () => {
        const opts = { timeout: deadline.timeout() };
        const handle = await locator.elementHandle(opts);
        try {
          checkEpoch(page, entry.epoch);
          switch (kind) {
            case "click":
              await handle.click(opts);
              break;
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
        } finally {
          await handle.dispose().catch(() => {});
        }
      });
    } else {
      assertMainFrame({ scope: target });
      const context =
        options.heal !== false && this.identityKey
          ? { state: this.state, identityKey: this.identityKey }
          : undefined;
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
              : { kind, selector: target, timeoutMs: deadline.timeout() };
      const receipt = await executeAction(page, action, deadline, context);
      if (receipt.status !== "confirmed")
        throw new ObxError(
          receipt.error ?? "ACTION_FAILED",
          `${kind} failed on ${target}`,
        );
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
        await Bun.sleep(Math.min(ms, deadline.timeout()));
        if (ms > deadline.timeout())
          throw new ObxError("DEADLINE_EXCEEDED", "Wait exceeds deadline");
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
    const doc = await capture(page, {}, deadline);
    validateUrl(doc.url, this.allowPrivate);
    return deadline.run(() =>
      project(
        {
          ...doc,
          mode: "browser",
          finalUrl: doc.url,
          status: this.currentStatus,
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

  async act(
    steps: readonly BrowseStep[],
    options: { readOnly?: boolean } = {},
  ) {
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
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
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
          result = await this.hover(step.target, { timeoutMs: step.timeoutMs });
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
        default:
          throw new ObxError(
            "INVALID_OPTION",
            `Unknown step kind at index ${i}`,
          );
      }
      results.push({ step: i, kind: step.kind, result });
    }
    return { ok: true as const, steps: results };
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const page of [...this.pages]) {
      const guard = this.guards.get(page);
      if (guard) await page.unroute("**/*", guard).catch(() => {});
      const release = this.releases.get(page);
      if (release) await release().catch(() => {});
    }
    this.pages.length = 0;
    this.guards.clear();
    this.releases.clear();
    this.refs.clear();
    await this.connection.close();
    this.state.close();
  }
}
