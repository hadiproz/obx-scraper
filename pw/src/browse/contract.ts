import { validateUrl } from "../acquire/network-policy";
import { STEALTH_PLATFORMS, validatePlatform } from "../engine/process";
import { ObxError } from "../runtime/deadline";
import type { BrowseStep } from "./session";

export const MAX_TELEMETRY = 200;
type Rule = (value: unknown) => boolean;
type Fields = Record<string, Rule>;
const optional =
  (rule: Rule): Rule =>
  (value) =>
    value === undefined || rule(value);
const string = (v: unknown) => typeof v === "string";
const text = (v: unknown) => typeof v === "string" && !!v.trim();
const bool = optional((v) => typeof v === "boolean");
const integer =
  (min: number, max = 0x7fffffff): Rule =>
  (v) =>
    typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
const timeout = optional(integer(1));
const choice = (...items: string[]) =>
  optional((v) => typeof v === "string" && items.includes(v));
const url: Rule = (v) => {
  if (!text(v)) return false;
  try {
    validateUrl(String(v), true);
    return true;
  } catch {
    return false;
  }
};
const ref = (v: unknown) => typeof v === "string" && /^@e[1-9]\d*$/.test(v);
const target = (v: unknown) =>
  typeof v === "string" && !!v.trim() && (!v.startsWith("@") || ref(v));
const tabRef = (v: unknown) =>
  (typeof v === "number" && Number.isInteger(v) && v >= 0) ||
  (typeof v === "string" && /^t[1-9]\d*$/.test(v));
const plainObject = (v: unknown) =>
  !!v && typeof v === "object" && !Array.isArray(v);
const waitKeys = ["ms", "selector", "text", "textGone", "url"];
const steps = {
  open: { url, timeoutMs: timeout, warmup: bool },
  back: { timeoutMs: timeout },
  forward: { timeoutMs: timeout },
  reload: { timeoutMs: timeout },
  snapshot: {
    scope: optional(text),
    interactiveOnly: bool,
    interactive: bool,
    timeout,
    delta: bool,
    since: optional(integer(1)),
    find: optional(text),
    depth: optional(integer(0, 64)),
    maxRefs: optional(integer(1, 10_000)),
    shadow: choice("open", "none"),
  },
  read: {
    query: optional(text),
    full: bool,
    redactPII: bool,
    format: choice("markdown", "text", "html", "rawHtml", "json"),
    contentSelector: optional(text),
    schema: optional(plainObject),
    baseline: optional(plainObject),
    tables: bool,
    microdata: bool,
    stripDataUri: bool,
    sanitize: choice("off", "mark", "strip"),
    timeoutMs: timeout,
  },
  click: { target, heal: bool, force: bool, timeoutMs: timeout },
  tap: { target, timeoutMs: timeout },
  fill: { target, value: string, heal: bool, timeoutMs: timeout },
  type: {
    target,
    text: string,
    delay: optional(integer(0, 5000)),
    timeoutMs: timeout,
  },
  check: { target, timeoutMs: timeout },
  uncheck: { target, timeoutMs: timeout },
  press: { target, key: text, timeoutMs: timeout },
  select: { target, value: string, byLabel: bool, timeoutMs: timeout },
  hover: { target, timeoutMs: timeout },
  scroll: {
    direction: choice("up", "down", "left", "right"),
    amount: optional(integer(0)),
    target: optional(target),
    timeoutMs: timeout,
  },
  wait: {
    ms: optional(integer(0)),
    selector: optional(text),
    text: optional(text),
    textGone: optional(text),
    url: optional(text),
    timeout,
  },
  eval: { expression: text, timeoutMs: timeout },
  recon: {
    limit: optional(integer(1, MAX_TELEMETRY)),
    view: choice("all", "network", "console", "errors"),
    since: optional(integer(0)),
    clear: bool,
    type: optional(text),
    status: optional(text),
  },
} satisfies Record<BrowseStep["kind"], Fields>;
const commands: Record<string, Fields> = {
  ...steps,
  ping: {},
  close: {},
  tabsList: {},
  tabsNew: { url: optional(url), timeoutMs: timeout },
  tabsClose: { index: optional(tabRef) },
  tabsSwitch: { index: tabRef },
  shot: {
    path: optional(text),
    fullPage: bool,
    pdf: bool,
    annotate: bool,
    ref: optional(ref),
    selector: optional(text),
    timeoutMs: timeout,
  },
  stateSave: { path: text, timeoutMs: timeout },
  act: { steps: Array.isArray, readOnly: bool, timeoutMs: timeout },
};

function invalid(message: string): never {
  throw new ObxError("INVALID_OPTION", message);
}
function check(fields: Fields, params: Record<string, unknown>, label: string) {
  if (!params || typeof params !== "object" || Array.isArray(params))
    invalid(`Invalid ${label} arguments`);
  for (const key of Object.keys(params))
    if (!Object.hasOwn(fields, key)) invalid(`${label}: unknown field ${key}`);
  for (const [key, rule] of Object.entries(fields))
    if (!rule(params[key])) invalid(`${label}: invalid or missing ${key}`);
}

export function validateLaunch(options: object) {
  check(
    {
      timeoutMs: timeout,
      idleTimeoutSec: optional(integer(1, 2147483)),
      port: optional(integer(0, 65535)),
      platform: choice(...STEALTH_PLATFORMS),
      stealth: bool,
      allowPrivateNetwork: bool,
      obeyRobots: bool,
      proxy: optional(
        (v) =>
          typeof v === "string" &&
          !!URL.parse(v)?.hostname &&
          /^(https?|socks[45]):\/\//i.test(v),
      ),
      fingerprintSeed: optional((v) => text(v) || Number.isSafeInteger(v)),
      identity: optional(text),
      identityKey: optional(text),
      sessionDir: optional(text),
      storageDir: optional(text),
      storageStatePath: optional(text),
      statePath: optional(text),
    },
    options as Record<string, unknown>,
    "Launch",
  );
  validatePlatform(options);
}

export function validateCommand(
  method: string,
  params: Record<string, unknown>,
  label = method,
) {
  if (typeof method !== "string" || !Object.hasOwn(commands, method))
    invalid("Unknown browse command");
  check(commands[method], params, label);
  for (const key of ["target", "scope", "selector"]) {
    const value = params[key];
    if (
      typeof value === "string" &&
      value.includes("internal:control=enter-frame")
    )
      invalid(`${label}: child frame targets are unsupported`);
  }
  if (
    method === "snapshot" &&
    params.interactive !== undefined &&
    params.interactiveOnly !== undefined &&
    params.interactive !== params.interactiveOnly
  )
    invalid(`${label}: interactive and interactiveOnly must agree`);
  if (
    method === "wait" &&
    waitKeys.filter((k) => params[k] !== undefined).length !== 1
  )
    invalid(`${label}: expected one wait condition`);
  if (
    method === "shot" &&
    (((params.ref || params.selector) &&
      (params.fullPage || params.pdf || (params.ref && params.selector))) ||
      (params.annotate && (params.pdf || params.ref || params.selector)))
  )
    invalid("Conflicting shot options");
  if (method === "read" && params.stripDataUri && params.format === "rawHtml")
    invalid("Conflicting stripDataUri and rawHtml format");
  if (method === "act")
    validateSteps(params.steps, params.readOnly as boolean | undefined);
}

export const readOnlyKinds = new Set([
  "open",
  "back",
  "forward",
  "reload",
  "snapshot",
  "read",
  "hover",
  "scroll",
  "wait",
  "recon",
]);
export function validateSteps(
  input: unknown,
  readOnly = false,
): asserts input is BrowseStep[] {
  if (typeof readOnly !== "boolean" || !Array.isArray(input) || !input.length)
    invalid(
      "act requires a non-empty array of steps and a boolean readOnly option",
    );
  for (const [i, step] of input.entries()) {
    if (
      !step ||
      typeof step !== "object" ||
      Array.isArray(step) ||
      typeof step.kind !== "string" ||
      !Object.hasOwn(steps, step.kind)
    )
      invalid(`Step ${i}: unknown or missing kind`);
    const { kind, ...params } = step;
    if (readOnly && !readOnlyKinds.has(kind))
      throw new ObxError(
        "READ_ONLY",
        `Step ${i} (${kind}) is blocked in read-only mode`,
      );
    validateCommand(kind, params, `Step ${i} (${kind})`);
  }
}
