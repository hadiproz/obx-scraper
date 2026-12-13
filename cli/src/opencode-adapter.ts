import type { Runtime, RuntimeConfig, Schema, SearchRequest } from "@obx/core";
import { pageData, stringify } from "./lib/present";

const limit = 5 * 1024 * 1024;
const string = { type: "string" };
const strings = { type: "array", items: string };
const boolean = { type: "boolean" };
const positive = { type: "integer", minimum: 1 };
const format = { type: "string", enum: ["markdown", "text", "html"] };
const timeout = {
  type: "number",
  minimum: 1,
  maximum: 120,
  description: "Seconds, default 30",
};
const pageFields = {
  format,
  timeout,
  query: string,
  onlyMainContent: boolean,
  schema: { type: "object" },
};
const pageOutput = {
  type: "object",
  properties: {
    url: string,
    ok: boolean,
    title: string,
    content: {},
    metadata: { type: "object" },
    highlights: { type: "object" },
    json: {},
  },
  required: ["url", "ok"],
};
const options = {
  namespace: "obx",
  codemode: { pinned: true, idempotent: true },
};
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
  format?: "markdown" | "text" | "html";
  timeout?: number;
  query?: string;
  schema?: Schema;
  onlyMainContent?: boolean;
}
function readOptions(input: PageInput) {
  const seconds = input.timeout ?? 30;
  if (!Number.isFinite(seconds) || seconds < 1 || seconds > 120)
    throw new Error("[USAGE] timeout must be 1–120 seconds");
  return {
    format: input.format,
    timeoutMs: Math.round(seconds * 1000),
    query: input.query,
    schema: input.schema,
    onlyMainContent: input.onlyMainContent ?? true,
    maxBytes: limit,
  };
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
    await (await shared)?.close();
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
      properties: Record<string, unknown>,
      required: string,
      output: Record<string, unknown>,
      execute: (
        input: T,
        context: Context,
      ) => Promise<{ output: unknown; content: string }>,
    ) {
      return {
        name,
        description,
        options,
        input: {
          type: "object",
          properties,
          required: [required],
          additionalProperties: false,
        },
        output,
        async execute(input: unknown, context: Context) {
          const result = await execute(input as T, context);
          context.signal?.throwIfAborted();
          const encoder = new TextEncoder();
          if (
            encoder.encode(result.content).length > limit ||
            encoder.encode(JSON.stringify(result.output)).length > limit
          )
            throw new Error("[RESPONSE_TOO_LARGE] Response exceeds 5 MiB");
          return result;
        },
      };
    }
    return [
      tool<PageInput & { url: string }>(
        "get",
        "Read a URL locally with automatic browser fallback.",
        { url: string, ...pageFields },
        "url",
        pageOutput,
        async (input, context) => {
          const opts = readOptions(input);
          const url = await allow(context, input.url);
          const result = await (await runtime()).scrape({ ...opts, url });
          if (!result.ok)
            throw new Error(
              `[${result.errors[0]?.code ?? result.quality?.reason ?? "FAILED"}] Read failed`,
            );
          const output = pageData(result);
          return { output, content: stringify(output.content) };
        },
      ),
      tool<SearchRequest>(
        "search",
        "Search free MCP tiers first. Use batch to read selected hits.",
        {
          query: string,
          top: positive,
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
          },
          required: ["results"],
        },
        async (input, context) => {
          const output = await (
            await runtime()
          ).search({
            ...input,
            fetch: "never",
            authorize: async (endpoint) => {
              const target = new URL(endpoint);
              target.search = "";
              await allow(context, target.href);
            },
          });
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
        { url: string, limit: positive, query: string },
        "url",
        { type: "object", properties: { urls: strings }, required: ["urls"] },
        async (input, context) => {
          const url = await allow(context, input.url);
          const urls = await (
            await runtime()
          ).map({ url, maxUrls: input.limit, query: input.query });
          return { output: { urls }, content: urls.join("\n") };
        },
      ),
      tool<PageInput & { urls: string[]; concurrency?: number }>(
        "batch",
        "Read URLs locally in input order.",
        {
          urls: { ...strings, minItems: 1 },
          concurrency: positive,
          ...pageFields,
        },
        "urls",
        { type: "array", items: pageOutput },
        async (input, context) => {
          const opts = readOptions(input);
          const requests = [];
          for (const value of input.urls)
            requests.push({ ...opts, url: await allow(context, value) });
          const job = (await runtime()).batch(requests, {
            concurrency: input.concurrency,
          });
          const output = [];
          context.signal?.addEventListener("abort", job.cancel, { once: true });
          try {
            for await (const item of job) {
              output.push(pageData(item.result));
              job.ack(item.recordId);
            }
          } finally {
            context.signal?.removeEventListener("abort", job.cancel);
          }
          return {
            output,
            content: output
              .map((page) => `${page.state} ${page.url}`)
              .join("\n"),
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
