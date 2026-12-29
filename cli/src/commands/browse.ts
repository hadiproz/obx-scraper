import { resolve } from "node:path";
import {
  callSession as rpc,
  inspectStateFile,
  validateCommand,
  validateLaunch,
  validateSteps,
  listSessions,
  ObxError,
  STEALTH_PLATFORMS,
  stopAllSessions,
  stopSession,
  validateSessionName,
  type BrowseReconResult,
  type BrowseShotResult,
  type BrowseSnapshotResult,
  type BrowseStateSaveResult,
  type BrowseTabInfo,
  type DaemonStartOptions,
  type PageRead,
} from "@obx/core";
import {
  bool,
  browser,
  choice,
  display,
  format,
  number,
  parse,
  str,
} from "../lib/args";
import { usage } from "../lib/out";
import { present, stringify } from "../lib/present";
import {
  loadBaselineOption,
  parseSchemaOption,
} from "../lib/projection-options";

const browseFlags = {
  ...display,
  ...browser,
  session: str,
  "idle-timeout": str,
  "read-only": bool,
  "dry-run": bool,
  "no-warmup": bool,
  all: bool,
  scope: str,
  interactive: bool,
  delta: bool,
  since: str,
  find: str,
  depth: str,
  "max-refs": str,
  shadow: str,
  "no-heal": bool,
  force: bool,
  query: str,
  full: bool,
  "redact-pii": bool,
  "strip-data-uri": bool,
  sanitize: str,
  format: str,
  "content-selector": str,
  schema: str,
  diff: str,
  "save-baseline": str,
  tables: bool,
  microdata: bool,
  amount: str,
  target: str,
  delay: str,
  "by-label": bool,
  ms: str,
  selector: str,
  text: str,
  "text-gone": str,
  url: str,
  limit: str,
  view: str,
  clear: bool,
  type: str,
  status: str,
  "full-page": bool,
  annotate: bool,
  ref: str,
  pdf: bool,
  state: str,
};

const commandFlags: Record<string, string[]> = {
  act: ["dry-run"],
  open: ["no-warmup"],
  close: ["all"],
  snapshot: [
    "scope",
    "interactive",
    "delta",
    "since",
    "find",
    "depth",
    "max-refs",
    "shadow",
  ],
  read: [
    "query",
    "full",
    "redact-pii",
    "strip-data-uri",
    "sanitize",
    "format",
    "content-selector",
    "schema",
    "diff",
    "save-baseline",
    "tables",
    "microdata",
  ],
  shot: ["full-page", "annotate", "selector", "pdf", "ref"],
  recon: ["limit", "view", "since", "clear", "type", "status"],
  click: ["force", "no-heal"],
  fill: ["no-heal"],
  type: ["delay"],
  select: ["by-label"],
  scroll: ["amount", "target"],
  wait: ["ms", "selector", "text", "text-gone", "url"],
};

export const help = `obx browse <subcommand> [args] [options]

Subcommands:
  open <url> [--state PATH] [--no-warmup]
                                       Open URL in warm Obscura session
  close [--all]                       Close active session (or all sessions)
  back | forward | reload             Navigate history or reload the active page
  sessions                            List live browse sessions
  tabs [list|new [url]|switch <index|id>|close [index|id]]
                                      Manage tabs by index or stable ID (e.g. t1)
  snapshot [--scope CSS] [--interactive] [--delta] [--since REV] [--find Q] [--depth N] [--max-refs N] [--shadow open|none] [--timeout ms]
                                      Revisioned ARIA snapshot with @eN refs; child frames & open shadow roots are read-only
  read [--query Q] [--full] [--redact-pii] [--strip-data-uri] [--sanitize off|mark|strip] [--format markdown|text|html|rawHtml|json] [--tables] [--microdata]
                                      Compile page via Two-Gear Compiler
  recon [--limit N]                   Inspect live network requests, API endpoints, console logs, and errors
  shot [-o PATH] [--full-page] [--annotate | --ref @eN | --selector CSS | --pdf]
                                      Capture viewport, full-page, element, or PDF screenshot
  state save <path>                   Export session cookies and localStorage to JSON (0600)
  state info <path>                   Inspect saved storage counts offline
  click <target> [--no-heal] [--force] Click @eN ref or CSS selector (overlay-resilient; self-healing on by default)
  tap <target> [--timeout ms]          Tap @eN ref or CSS selector on a touch-capable profile (e.g. Android)
  fill <target> <text> [--no-heal]    Fill @eN ref or CSS selector (self-healing enabled by default)
  press <target> <key>                Press key on @eN ref or CSS selector
  select <target> <value>             Select option on @eN ref or CSS selector
  hover <target>                      Hover @eN ref or CSS selector
  scroll [down|up|left|right] [--amount N]  Scroll active page (default down 600)
  wait [--ms N | --selector CSS | --text S | --text-gone S | --url S] [--timeout ms]
                                      Wait for condition
  eval <js>                           Evaluate JS and return JSON-safe value
  act <JSON|@recipe.json|-> [--read-only] [--dry-run]
                                      Execute compound batch of steps in one round-trip
  --dry-run                           Validate act offline and print step kinds only
  --no-warmup                         Disable bounded origin warm-up on open

Common options:
  --session <name>                    Session name (default: "default")
  --idle-timeout <sec>                Auto-shutdown idle timeout in seconds (default: 300)
  --state <path>                      Load saved cookies/localStorage JSON on session launch
  --read-only                         Block mutating actions (exit 2)
                                      Sites may react to navigation, hover, and scroll
  --platform <${STEALTH_PLATFORMS.join("|")}>  Launch on open or act starting with open
  --fingerprint-seed <seed>           Set the browser fingerprint seed
  --identity <name>                   Saved Obscura identity
  --storage-dir <dir>                 Persistent browser storage dir
  --proxy <url>                       Proxy URL
  --stealth / --no-stealth            Toggle Obscura stealth (default: on)
  --allow-private-network             Allow loopback/RFC1918 targets
  --timeout <ms>                      Operation timeout in ms
  --json                              Emit JSON envelope
  -o, --out <file>                    Write output to file
  -h, --help                          Show this help`;

function daemonOptions(
  f: Record<string, string | boolean | undefined>,
): DaemonStartOptions {
  if (f.stealth && f["no-stealth"]) usage("Conflicting stealth flags");
  return {
    timeoutMs: number(f.timeout as string | undefined, "timeout"),
    idleTimeoutSec: number(
      f["idle-timeout"] as string | undefined,
      "idle-timeout",
    ),
    allowPrivateNetwork: f["allow-private-network"] as boolean | undefined,
    statePath: f["state-path"] as string | undefined,
    storageStatePath:
      typeof f.state === "string" ? resolve(f.state) : undefined,
    platform: choice(f.platform as string | undefined, STEALTH_PLATFORMS),
    identity: f.identity as string | undefined,
    storageDir: f["storage-dir"] as string | undefined,
    proxy: f.proxy as string | undefined,
    stealth: f["no-stealth"] ? false : (f.stealth as boolean | undefined),
    fingerprintSeed: f["fingerprint-seed"] as string | undefined,
  };
}

async function readStepsInput(spec: string): Promise<unknown> {
  let raw: string;
  if (spec === "-") {
    raw = await Bun.stdin.text();
  } else if (spec.startsWith("@")) {
    const filePath = spec.slice(1);
    if (!filePath) usage("Expected file path after @");
    raw = await Bun.file(filePath)
      .text()
      .catch(() => usage("Cannot read recipe file"));
  } else {
    raw = spec;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    usage("Invalid act steps JSON");
  }
  return parsed;
}

export async function run(args: string[]) {
  const { positionals, values: f } = parse(args, browseFlags);
  const [sub, ...rest] = positionals;
  if (!sub) usage(help);

  const session = validateSessionName(f.session ?? "default");
  const timeoutMs = number(f.timeout, "timeout");

  const launch = daemonOptions(f);
  validateLaunch(launch);
  const allowed = new Set([
    "session",
    "read-only",
    ...Object.keys(display),
    ...(Object.hasOwn(commandFlags, sub) ? commandFlags[sub] : []),
  ]);
  if (sub === "open" || sub === "act")
    for (const flag of [...Object.keys(browser), "idle-timeout", "state"])
      allowed.add(flag);
  for (const [key, value] of Object.entries(f)) {
    if (typeof value === "string" && !value.trim()) usage(`Empty --${key}`);
    if (Object.hasOwn(browseFlags, key) && !allowed.has(key))
      usage(`Unexpected --${key} for ${sub}`);
  }
  if (f.all && f.session) usage("Conflicting --session and --all flags");
  function callSession(
    name: string,
    method: string,
    params: Record<string, unknown>,
    start?: DaemonStartOptions,
  ) {
    validateCommand(method, params);
    return rpc(name, method, params, start, timeoutMs);
  }
  if (
    f["read-only"] &&
    ![
      "open",
      "back",
      "forward",
      "reload",
      "act",
      "snapshot",
      "read",
      "hover",
      "scroll",
      "wait",
      "recon",
      "sessions",
      "shot",
      "tabs",
    ].includes(sub)
  ) {
    throw new ObxError(
      "READ_ONLY",
      `Command "${sub}" is blocked in --read-only mode`,
    );
  }

  switch (sub) {
    case "sessions": {
      if (rest.length) usage("obx browse sessions takes no arguments");
      const sessions = await listSessions();
      const text = sessions.length
        ? sessions
            .map(
              (s) =>
                `${s.name}\tpid=${s.pid}\tidle=${s.idleTimeoutSec}s\t${s.url ?? "(blank)"}`,
            )
            .join("\n")
        : "No active sessions";
      return { data: { sessions }, text: await present(text, f) };
    }

    case "close": {
      if (rest.length) usage("obx browse close takes no positional arguments");
      if (f.all) {
        const result = await stopAllSessions();
        return {
          data: result,
          text: result.stopped.length
            ? `Closed sessions: ${result.stopped.join(", ")}`
            : "No active sessions",
        };
      }
      const result = await stopSession(session);
      return {
        data: result,
        text: result.stopped
          ? `Closed session ${session}`
          : `Session ${session} was not running`,
      };
    }

    case "open": {
      if (rest.length !== 1 || !rest[0].trim())
        usage("Expected one URL: obx browse open <url>");
      const data = (await callSession(
        session,
        "open",
        {
          url: rest[0],
          timeoutMs,
          warmup: f["no-warmup"] ? false : undefined,
        },
        launch,
      )) as { url: string; title: string; status: number | null };
      return {
        data: { session, ...data },
        text: `${data.title || data.url} (${data.url})`,
      };
    }

    case "back": {
      if (rest.length) usage("obx browse back takes no positional arguments");
      const data = (await callSession(session, "back", { timeoutMs })) as {
        navigated: boolean;
        url: string;
        title: string;
      };
      return {
        data,
        text: data.navigated
          ? `Back to ${data.url}`
          : `No back history (${data.url})`,
      };
    }

    case "forward": {
      if (rest.length)
        usage("obx browse forward takes no positional arguments");
      const data = (await callSession(session, "forward", { timeoutMs })) as {
        navigated: boolean;
        url: string;
        title: string;
      };
      return {
        data,
        text: data.navigated
          ? `Forward to ${data.url}`
          : `No forward history (${data.url})`,
      };
    }

    case "reload": {
      if (rest.length) usage("obx browse reload takes no positional arguments");
      const data = (await callSession(session, "reload", { timeoutMs })) as {
        url: string;
        title: string;
      };
      return { data, text: `Reloaded ${data.url}` };
    }

    case "tabs": {
      const [action = "list", arg] = rest;
      if (f["read-only"] && action !== "list")
        throw new ObxError(
          "READ_ONLY",
          "Tab changes are blocked in read-only mode",
        );
      if (rest.length > 2)
        usage("obx browse tabs [list|new [url]|switch <index>|close [index]]");
      switch (action) {
        case "list": {
          if (arg !== undefined)
            usage("obx browse tabs list takes no arguments");
          const data = (await callSession(session, "tabsList", {})) as {
            activeIndex: number;
            tabs: BrowseTabInfo[];
          };
          const text = data.tabs
            .map(
              (t) =>
                `${t.active ? "*" : " "} [${t.index}:${t.id}] ${t.title || "(untitled)"} (${t.url})`,
            )
            .join("\n");
          return { data, text: await present(text, f) };
        }
        case "new": {
          const data = (await callSession(session, "tabsNew", {
            url: arg,
            timeoutMs,
          })) as { id: string; index: number; url: string; title: string };
          return {
            data,
            text: `Opened tab [${data.index}:${data.id}] ${data.url}`,
          };
        }
        case "switch": {
          if (!arg)
            usage(
              "Expected tab index or ID: obx browse tabs switch <index|id>",
            );
          const index = /^t[1-9]\d*$/.test(arg) ? arg : number(arg, "index", 0);
          if (index === undefined)
            usage(
              "Expected tab index or ID: obx browse tabs switch <index|id>",
            );
          const data = (await callSession(session, "tabsSwitch", {
            index,
          })) as { id: string; index: number; url: string; title: string };
          return {
            data,
            text: `Switched to tab [${data.index}:${data.id}] ${data.url}`,
          };
        }
        case "close": {
          const index =
            arg === undefined
              ? undefined
              : /^t[1-9]\d*$/.test(arg)
                ? arg
                : number(arg, "index", 0);
          const data = (await callSession(session, "tabsClose", {
            index,
          })) as {
            closedId: string;
            closedIndex: number;
            activeIndex: number;
            remaining: number;
          };
          return {
            data,
            text: `Closed tab [${data.closedIndex}:${data.closedId}]; active [${data.activeIndex}] (${data.remaining} open)`,
          };
        }
        default:
          usage(
            `Unknown tabs action "${action}". Expected list, new, switch, or close`,
          );
      }
    }

    case "recon": {
      if (rest.length) usage("obx browse recon takes no positional arguments");
      const limit = number(f.limit, "limit", 1);
      const since = number(f.since, "since", 0);
      const view = choice(f.view, ["all", "network", "console", "errors"]);
      const data = (await callSession(session, "recon", {
        limit,
        view,
        since,
        clear: f.clear ? true : undefined,
        type: f.type,
        status: f.status,
      })) as BrowseReconResult;
      const lines = [
        `URL: ${data.url}`,
        `Requests: ${data.requests.length} (API endpoints: ${data.apiEndpoints.length}, nextCursor: ${data.nextCursor})`,
        ...data.apiEndpoints.map(
          (r) =>
            `  API ${r.method} ${r.status ?? "-"} ${r.url}${r.contentType ? ` (${r.contentType})` : ""}`,
        ),
        `Console: ${data.console.length}, Errors: ${data.errors.length}`,
      ];
      return { data, text: await present(lines.join("\n"), f) };
    }

    case "shot": {
      if (rest.length) usage("obx browse shot takes flags, not positionals");
      if (f.ref && f.selector) usage("Conflicting --ref and --selector flags");
      if ((f.ref || f.selector) && (f["full-page"] || f.pdf))
        usage("Element capture cannot combine with --full-page or --pdf");
      if (f.annotate && (f.pdf || f.ref || f.selector))
        usage("Cannot combine --annotate with --pdf, --ref, or --selector");
      const data = (await callSession(session, "shot", {
        path: f.out ? resolve(f.out) : undefined,
        fullPage: Boolean(f["full-page"]),
        annotate: f.annotate ? true : undefined,
        ref: f.ref,
        selector: f.selector,
        pdf: Boolean(f.pdf),
        timeoutMs,
      })) as BrowseShotResult;
      return {
        data,
        binary: true,
        text: data.annotated
          ? `Saved annotated PNG (${data.bytes} bytes, ${data.boxesDrawn} boxes) to ${data.path}`
          : `Saved ${data.format.toUpperCase()} (${data.bytes} bytes) to ${data.path}`,
      };
    }

    case "state": {
      const [action, targetPath] = rest;
      if (action === "info" && rest.length === 2 && targetPath.trim()) {
        const data = inspectStateFile(targetPath);
        return {
          data,
          text: `${data.path}: ${data.cookies} cookies, ${data.origins} origins, ${data.totalLocalStorageKeys} localStorage keys`,
        };
      }
      if (action !== "save" || rest.length !== 2 || !targetPath.trim())
        usage("Expected: obx browse state save <path> | state info <path>");
      const data = (await callSession(session, "stateSave", {
        path: resolve(targetPath),
        timeoutMs,
      })) as BrowseStateSaveResult;
      return {
        data,
        text: `Saved storage state (${data.mode}, ${data.cookies} cookies, ${data.origins} origins) to ${data.path}`,
      };
    }

    case "snapshot": {
      if (rest.length)
        usage("obx browse snapshot takes no positional arguments");
      const data = (await callSession(session, "snapshot", {
        scope: f.scope,
        interactiveOnly: Boolean(f.interactive),
        timeout: timeoutMs,
        delta: f.delta ? true : undefined,
        since: number(f.since, "since", 1),
        find: f.find,
        depth: number(f.depth, "depth", 0),
        maxRefs: number(f["max-refs"], "max-refs", 1),
        shadow: choice(f.shadow, ["open", "none"]),
      })) as BrowseSnapshotResult;
      const text =
        data.mode === "unchanged"
          ? `[unchanged rev=${data.revision}]`
          : data.mode === "delta" && data.delta
            ? `[delta rev=${data.baseRevision}->${data.revision} +${data.delta.upserts.length} -${data.delta.removedRefs.length}]\n${data.tree}`
            : data.tree;
      return {
        data,
        text: await present(text, f),
      };
    }

    case "read": {
      if (rest.length) usage("obx browse read takes no positional arguments");
      const fmt = format(f.format);
      const sanitize = choice(f.sanitize, ["off", "mark", "strip"]);
      if (f["strip-data-uri"] && fmt === "rawHtml")
        usage("Conflicting --strip-data-uri and --format rawHtml flags");
      const schema = parseSchemaOption(f.schema);
      const baseline = await loadBaselineOption(f.diff);
      const page = (await callSession(session, "read", {
        query: f.query,
        full: Boolean(f.full),
        contentSelector: f["content-selector"],
        schema,
        baseline,
        redactPII: Boolean(f["redact-pii"]),
        stripDataUri: f["strip-data-uri"] ? true : undefined,
        sanitize,
        format: fmt,
        tables: Boolean(f.tables),
        microdata: Boolean(f.microdata),
        timeoutMs,
      })) as PageRead;
      const exit = page.quality.state === "ok" ? 0 : 3;
      const payload = page.payload ?? page.markdown ?? page.text;
      if (exit === 0 && f["save-baseline"] && page.snapshot) {
        await Bun.write(f["save-baseline"], stringify(page.snapshot));
      }
      const text = await present(
        stringify(
          page.diff ??
            (f.tables || f.microdata
              ? {
                  content: payload,
                  tables: page.tables,
                  microdata: page.microdata,
                }
              : payload),
        ),
        f,
      );
      return {
        exit,
        data: {
          url: page.finalUrl,
          title: page.title,
          status: page.status,
          quality: page.quality,
          content: payload,
          json: page.json,
          diff: page.diff,
          metadata: page.metadata,
          highlights: page.highlights,
          tables: page.tables,
          microdata: page.microdata,
          redaction: page.redaction,
          sanitization: page.sanitization,
        },
        text,
        warnings: page.compilerWarnings
          ? [...page.compilerWarnings]
          : undefined,
        error:
          exit !== 0
            ? {
                code: page.quality.reason ?? "QUALITY",
                message: "Page quality check failed",
              }
            : undefined,
      };
    }

    case "click": {
      if (rest.length !== 1 || !rest[0].trim())
        usage("Expected target: obx browse click <target>");
      const data = await callSession(session, "click", {
        target: rest[0],
        heal: f["no-heal"] ? false : undefined,
        force: f.force ? true : undefined,
        timeoutMs,
      });
      return { data, text: `Clicked ${rest[0]}` };
    }

    case "tap": {
      if (rest.length !== 1 || !rest[0].trim())
        usage("Expected target: obx browse tap <target> [--timeout ms]");
      const data = await callSession(session, "tap", {
        target: rest[0],
        timeoutMs,
      });
      return { data, text: `Tapped ${rest[0]}` };
    }

    case "fill": {
      if (rest.length !== 2 || !rest[0].trim())
        usage("Expected target and text: obx browse fill <target> <text>");
      const data = await callSession(session, "fill", {
        target: rest[0],
        value: rest[1],
        heal: f["no-heal"] ? false : undefined,
        timeoutMs,
      });
      return { data, text: `Filled ${rest[0]}` };
    }

    case "type": {
      if (rest.length !== 2 || !rest[0].trim())
        usage("Expected target and text: obx browse type <target> <text>");
      const data = await callSession(session, "type", {
        target: rest[0],
        text: rest[1],
        delay: number(f.delay, "delay", 0),
        timeoutMs,
      });
      return { data, text: `Typed into ${rest[0]}` };
    }

    case "check": {
      if (rest.length !== 1 || !rest[0].trim())
        usage("Expected target: obx browse check <target>");
      const data = await callSession(session, "check", {
        target: rest[0],
        timeoutMs,
      });
      return { data, text: `Checked ${rest[0]}` };
    }

    case "uncheck": {
      if (rest.length !== 1 || !rest[0].trim())
        usage("Expected target: obx browse uncheck <target>");
      const data = await callSession(session, "uncheck", {
        target: rest[0],
        timeoutMs,
      });
      return { data, text: `Unchecked ${rest[0]}` };
    }

    case "press": {
      if (rest.length !== 2 || !rest[0].trim() || !rest[1].trim())
        usage("Expected target and key: obx browse press <target> <key>");
      const data = await callSession(session, "press", {
        target: rest[0],
        key: rest[1],
        timeoutMs,
      });
      return { data, text: `Pressed ${rest[1]} on ${rest[0]}` };
    }

    case "select": {
      if (rest.length !== 2 || !rest[0].trim())
        usage("Expected target and value: obx browse select <target> <value>");
      const data = await callSession(session, "select", {
        target: rest[0],
        value: rest[1],
        byLabel: f["by-label"] ? true : undefined,
        timeoutMs,
      });
      return { data, text: `Selected ${rest[1]} on ${rest[0]}` };
    }

    case "hover": {
      if (rest.length !== 1 || !rest[0].trim())
        usage("Expected target: obx browse hover <target>");
      const data = await callSession(session, "hover", {
        target: rest[0],
        timeoutMs,
      });
      return { data, text: `Hovered ${rest[0]}` };
    }

    case "scroll": {
      if (rest.length > 1)
        usage(
          "Expected optional direction: obx browse scroll [down|up|left|right]",
        );
      const direction =
        choice(rest[0], ["down", "up", "left", "right"]) ?? "down";
      const amount = number(f.amount, "amount", 0) ?? 600;
      const data = (await callSession(session, "scroll", {
        direction,
        amount,
        target: f.target,
        timeoutMs,
      })) as {
        direction: string;
        amount: number;
        deltaX: number;
        deltaY: number;
        moved: boolean;
        atBoundary: boolean;
      };
      return {
        data,
        text: `Scrolled ${direction} (dx=${data.deltaX}, dy=${data.deltaY}, moved=${data.moved}, boundary=${data.atBoundary})`,
      };
    }

    case "wait": {
      if (rest.length) usage("obx browse wait takes flags, not positionals");
      const ms = number(f.ms, "ms", 0);
      const data = await callSession(session, "wait", {
        ms,
        selector: f.selector,
        text: f.text,
        textGone: f["text-gone"],
        url: f.url,
        timeout: timeoutMs,
      });
      return { data, text: "Wait satisfied" };
    }

    case "eval": {
      if (rest.length !== 1 || !rest[0].trim())
        usage("Expected JS expression: obx browse eval <js>");
      const data = (await callSession(session, "eval", {
        expression: rest[0],
        timeoutMs,
      })) as { ok: true; value: unknown };
      return {
        data,
        text: await present(stringify(data.value), f),
      };
    }

    case "act": {
      if (rest.length !== 1 || !rest[0].trim())
        usage("Expected steps JSON, @file.json, or -");
      const steps = await readStepsInput(rest[0]);
      const readOnly = Boolean(f["read-only"]);
      validateSteps(steps, readOnly);
      const opens = steps[0].kind === "open";
      if (
        !opens &&
        Object.entries(launch).some(
          ([key, value]) => key !== "timeoutMs" && value !== undefined,
        )
      )
        throw new ObxError(
          "INVALID_OPTION",
          "Launch flags require an act recipe starting with open",
        );
      if (f["dry-run"]) {
        const data = {
          ok: true,
          dryRun: true,
          readOnly,
          stepCount: steps.length,
          steps: steps.map(({ kind }) => ({ kind })),
        };
        return { data, text: stringify(data) };
      }
      const data = (await callSession(
        session,
        "act",
        { steps, readOnly: Boolean(f["read-only"]), timeoutMs },
        opens ? launch : undefined,
      )) as { ok: true; steps: unknown[] };
      return {
        data,
        text: await present(stringify(data), f),
      };
    }

    default:
      usage(`Unknown browse subcommand "${sub}". Run obx browse --help`);
  }
}
