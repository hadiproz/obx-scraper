import type { Runtime, RuntimeConfig, Schema, SearchRequest } from "@obx/core";
import { pageData, stringify } from "./lib/present";

const limit = 5 * 1024 * 1024;
const string = { type: "string" };
const strings = { type: "array", items: string };
const boolean = { type: "boolean" };
const positive = { type: "integer", minimum: 1 };
const nonNegative = { type: "integer", minimum: 0 };
const format = {
  type: "string",
  enum: ["markdown", "text", "html", "rawHtml", "json"],
};
const timeout = {
  type: "number",
  minimum: 1,
  maximum: 120,
  description: "Seconds, default 30",
};
const pageFields = {
  format,
  timeout,
  query: { ...string, description: "Optional BM25 highlight query" },
  onlyMainContent: boolean,
  js: {
    ...boolean,
    description:
      "Force Obscura browser mode (get defaults to true; batch defaults to false)",
  },
  http: {
    ...boolean,
    description: "Opt into raw HTTP-first mode (conflicts with js)",
  },
  warmup: {
    ...boolean,
    description: "Enable origin warm-up retry on 403/bot-block (default true)",
  },
  redactPii: boolean,
  includeTables: boolean,
  includeMicrodata: boolean,
  contentSelector: string,
  schema: { type: "object", description: "CSS extraction schema map" },
};
const issue = {
  type: "object",
  properties: { code: string, message: string },
  required: ["code", "message"],
};
const pageOutput = {
  type: "object",
  properties: {
    state: string,
    url: string,
    ok: boolean,
    requestedUrl: string,
    finalUrl: { type: ["string", "null"] },
    status: { type: ["integer", "null"] },
    title: string,
    content: {},
    metadata: { type: "object" },
    highlights: { type: "object" },
    json: {},
    errors: { type: "array", items: issue },
    warnings: { type: "array", items: string },
    timingMs: nonNegative,
    tables: { type: "array" },
    microdata: { type: "object" },
    diff: { type: "object" },
    redaction: { type: "object" },
  },
  required: ["url", "ok"],
};
const jobStatus = {
  type: "object",
  properties: {
    runId: string,
    status: {
      type: "string",
      enum: ["running", "cancelled", "completed", "failed"],
    },
    counts: {
      type: "object",
      properties: {
        total: nonNegative,
        pending: nonNegative,
        ok: nonNegative,
        partial: nonNegative,
        failed: nonNegative,
      },
      required: ["total", "pending", "ok", "partial", "failed"],
    },
  },
  required: ["runId", "status", "counts"],
};
const batchItemOutput = {
  type: "object",
  properties: {
    index: nonNegative,
    recordId: string,
    ...pageOutput.properties,
  },
  required: ["index", "recordId", "url", "ok"],
};
const toolOptions = (codemode: { pinned?: boolean; idempotent?: boolean }) => ({
  namespace: "obx",
  codemode,
});
interface Call<S extends string, A extends string> {
  sessionID: S;
  agent?: A;
  messageID: string;
  id: string;
  signal?: AbortSignal;
}
interface Permission<S extends string, A extends string> {
  assert(input: {
    sessionID: S;
    agent?: A;
    source: { type: "tool"; messageID: string; id: string };
    action: "webfetch";
    resources: string[];
    save: string[];
    metadata: { url: string };
  }): Promise<void>;
}
interface PageInput {
  format?: "markdown" | "text" | "html" | "rawHtml" | "json";
  timeout?: number;
  query?: string;
  schema?: Schema;
  onlyMainContent?: boolean;
  js?: boolean;
  http?: boolean;
  warmup?: boolean;
  redactPii?: boolean;
  includeTables?: boolean;
  includeMicrodata?: boolean;
  contentSelector?: string;
}
function readOptions(input: PageInput, browserByDefault = false) {
  const seconds = input.timeout ?? 30;
  if (!Number.isFinite(seconds) || seconds < 1 || seconds > 120)
    throw new Error("[USAGE] timeout must be 1–120 seconds");
  if (input.js && input.http)
    throw new Error("[USAGE] Conflicting js and http options");
  return {
    format: input.format,
    timeoutMs: Math.round(seconds * 1000),
    query: input.query,
    schema: input.schema,
    onlyMainContent: input.onlyMainContent ?? true,
    js: input.js ?? (input.http ? false : browserByDefault ? true : undefined),
    warmup: input.warmup,
    redactPII: input.redactPii,
    includeTables: input.includeTables,
    includeMicrodata: input.includeMicrodata,
    contentSelector: input.contentSelector,
    maxBytes: limit,
  };
}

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

export function createObxCodeModeTools(config: RuntimeConfig = {}) {
  let shared: Promise<Runtime> | undefined;
  let closed = false;
  function runtime() {
    if (closed) throw new Error("[RUNTIME_CLOSED] Plugin unloaded");
    return (shared ??= import("@obx/core").then(({ createRuntime }) =>
      createRuntime({ idleTimeoutMs: 300_000, ...config }),
    ));
  }
  async function close() {
    closed = true;
    await (await shared?.catch(() => undefined))?.close();
  }
  function tools<S extends string, A extends string>(
    permission: Permission<S, A>,
  ) {
    type Context = Call<S, A>;
    async function allow(context: Context, url: string) {
      context.signal?.throwIfAborted();
      const target = url.split("#")[0];
      const parsed = URL.parse(target);
      if (
        !parsed ||
        !/^https?:$/.test(parsed.protocol) ||
        parsed.username ||
        parsed.password
      )
        throw new Error("[BAD_URL] Expected HTTP(S) without credentials");
      const { origin } = parsed;
      await permission.assert({
        sessionID: context.sessionID,
        agent: context.agent,
        source: { type: "tool", messageID: context.messageID, id: context.id },
        action: "webfetch",
        resources: [target],
        save: /[*?]/.test(origin) ? [] : [origin, `${origin}/*`],
        metadata: { url: target },
      });
      context.signal?.throwIfAborted();
      return target;
    }
    function tool<T>(
      name: string,
      description: string,
      codemode: { pinned?: boolean; idempotent?: boolean },
      properties: Record<string, unknown>,
      required: string,
      output: Record<string, unknown>,
      execute: (
        input: T,
        context: Context,
      ) => Promise<{
        output: unknown;
        content: string;
        onDelivered?: () => void;
      }>,
    ) {
      return {
        name,
        description,
        options: toolOptions(codemode),
        input: {
          type: "object",
          properties,
          required: [required],
          additionalProperties: false,
        },
        output,
        async execute(input: unknown, context: Context) {
          const result = await execute(input as T, context);
          const output = toJsonSafe(result.output) ?? null;
          const delivered = { ...result, output };
          const encoder = new TextEncoder();
          if (
            encoder.encode(delivered.content).length > limit ||
            encoder.encode(JSON.stringify(output)).length > limit
          )
            throw new Error("[RESPONSE_TOO_LARGE] Response exceeds 5 MiB");
          delivered.onDelivered?.();
          return delivered;
        },
      };
    }
    return [
      tool<PageInput & { url: string }>(
        "get",
        "Read a URL locally using full Obscura stealth by default (pass http: true or js: false for raw HTTP-first).",
        { pinned: true, idempotent: true },
        {
          url: { ...string, description: "HTTP(S) URL to fetch" },
          ...pageFields,
        },
        "url",
        pageOutput,
        async (input, context) => {
          const opts = readOptions(input, true);
          const url = await allow(context, input.url);
          const instance = await runtime();
          context.signal?.throwIfAborted();
          const result = await instance.scrape(
            { ...opts, url },
            context.signal,
          );
          if (!result.ok) {
            if (context.signal?.aborted) throw new Error("Cancelled by user");
            const error = result.errors[0];
            const code = error?.code ?? result.quality?.reason ?? "FAILED";
            const message =
              error?.message ?? result.quality?.reason ?? "Read failed";
            const status =
              result.status !== null && !message.includes(String(result.status))
                ? ` HTTP ${result.status}`
                : "";
            throw new Error(
              `[${code}] ${message}${status} (${result.requestedUrl})`,
            );
          }
          const output = pageData(result);
          return { output, content: stringify(output.content) };
        },
      ),
      tool<SearchRequest>(
        "search",
        "Search free MCP tiers first. Use batch to read selected hits.",
        { pinned: true, idempotent: false },
        {
          query: { ...string, description: "Search keywords" },
          top: { ...positive, maximum: 50, description: "Max results (1–50)" },
          engine: {
            type: "string",
            enum: ["exa", "firecrawl", "tinyfish", "ddg", "searxng"],
          },
          noFallback: boolean,
          site: strings,
          exclude: strings,
          lang: string,
          freshness: { type: "string", enum: ["day", "week", "month", "year"] },
          news: boolean,
        },
        "query",
        {
          type: "object",
          properties: {
            engine: string,
            level: string,
            results: {
              type: "array",
              items: {
                type: "object",
                properties: { url: string, title: string, snippet: string },
                required: ["url", "title", "snippet"],
              },
            },
            warnings: { type: "array", items: string },
          },
          required: ["results"],
        },
        async (input, context) => {
          const instance = await runtime();
          context.signal?.throwIfAborted();
          const output = await instance.search(
            {
              ...input,
              fetch: "never",
              authorize: async (endpoint) => {
                const target = new URL(endpoint);
                target.search = "";
                await allow(context, target.href);
              },
            },
            context.signal,
          );
          return {
            output,
            content: output.results
              .map((hit) => `${hit.title} ${hit.url}`)
              .join("\n"),
          };
        },
      ),
      tool<{ url: string; limit?: number; query?: string }>(
        "map",
        "Discover same-origin links and sitemap URLs.",
        { pinned: false, idempotent: true },
        {
          url: { ...string, description: "Origin or seed HTTP(S) URL" },
          limit: { ...positive, maximum: 500, description: "Max URLs (1–500)" },
          query: { ...string, description: "Optional BM25 filter query" },
        },
        "url",
        { type: "object", properties: { urls: strings }, required: ["urls"] },
        async (input, context) => {
          const url = await allow(context, input.url);
          const instance = await runtime();
          context.signal?.throwIfAborted();
          const urls = await instance.map(
            { url, maxUrls: input.limit, query: input.query },
            context.signal,
          );
          return { output: { urls }, content: urls.join("\n") };
        },
      ),
      tool<
        PageInput & {
          urls: string[];
          concurrency?: number;
          runId?: string;
          runTimeoutMs?: number;
        }
      >(
        "batch",
        "Read URLs locally in input order.",
        { pinned: false, idempotent: false },
        {
          urls: {
            ...strings,
            minItems: 1,
            description: "List of HTTP(S) URLs to fetch in order",
          },
          concurrency: {
            ...positive,
            maximum: 32,
            description: "Parallel workers (1–32)",
          },
          runId: string,
          runTimeoutMs: {
            ...positive,
            maximum: 600_000,
            description: "Overall batch timeout in ms (max 600000)",
          },
          ...pageFields,
        },
        "urls",
        {
          type: "object",
          properties: {
            runId: string,
            status: jobStatus,
            items: { type: "array", items: batchItemOutput },
          },
          required: ["runId", "status", "items"],
        },
        async (input, context) => {
          const opts = readOptions(input);
          const requests = [];
          for (const value of input.urls)
            requests.push({ ...opts, url: await allow(context, value) });
          const job = (await runtime()).batch(requests, {
            concurrency: input.concurrency,
            runId: input.runId,
            runTimeoutMs: input.runTimeoutMs,
          });
          if (context.signal?.aborted) job.cancel();
          const output = [];
          const recordIds: string[] = [];
          context.signal?.addEventListener("abort", job.cancel, { once: true });
          try {
            for await (const item of job) {
              output.push({
                index: item.index,
                recordId: item.recordId,
                ...pageData(item.result),
              });
              recordIds.push(item.recordId);
            }
          } finally {
            context.signal?.removeEventListener("abort", job.cancel);
          }
          if (context.signal?.aborted) throw new Error("Cancelled by user");
          return {
            output: { runId: job.runId, status: job.status(), items: output },
            content: output
              .map((page) => `${page.state} ${page.url}`)
              .join("\n"),
            onDelivered: () => {
              for (const recordId of recordIds) job.ack(recordId);
            },
          };
        },
      ),
    ];
  }
  return {
    namespace: {
      name: "obx",
      description: "Local page extraction and web search",
    },
    tools,
    close,
  };
}
