import { marked } from "marked";
import { inspectHtml } from "../acquire/html";
import { ObxError } from "../runtime/deadline";
import { extractEmbeddedArticle } from "./embedded";
import { streamHtml } from "./html-stream";

const MAX_DEFUDDLE_BYTES = 1_500_000;

export interface CompileOptions {
  url?: string;
  mode?: "main" | "full";
  onlyMainContent?: boolean;
  contentSelector?: string;
  maxMarkdownBytes?: number;
  format?: "markdown" | "text" | "html" | "rawHtml" | "json";
}
export interface Metadata {
  readonly title: string;
  readonly author?: string;
  readonly published?: string;
  readonly description?: string;
  readonly site?: string;
  readonly canonical?: string;
  readonly lang?: string;
  readonly openGraph?: Readonly<Record<string, string>>;
  readonly jsonLd?: readonly unknown[];
}
export interface Block {
  readonly type:
    "heading" | "paragraph" | "list" | "code" | "table" | "blockquote" | "raw";
  readonly raw: string;
  readonly depth?: number;
}
export interface CompiledDocument {
  readonly markdown: string;
  readonly html: string;
  readonly rawHtml: string;
  readonly text: string;
  readonly metadata: Metadata;
  readonly blocks: readonly Block[];
  readonly gear: "html-stream" | "defuddle";
  readonly truncated: boolean;
  readonly warnings?: readonly string[];
  readonly timingMs: number;
}

export function parseMarkdown(markdown: string) {
  const tokens = marked.lexer(markdown, { gfm: true });
  const blocks: Block[] = [];
  for (const token of tokens) {
    if (token.type === "space") continue;
    const raw = token.raw.trimEnd();
    switch (token.type) {
      case "heading":
        blocks.push({ type: token.type, raw, depth: token.depth });
        break;
      case "paragraph":
      case "code":
      case "list":
      case "blockquote":
      case "table":
        blocks.push({ type: token.type, raw });
        break;
      default:
        blocks.push({ type: "raw", raw });
    }
  }
  const html = marked.parser(tokens);
  return { blocks, html, text: inspectHtml(html).text };
}

function freeze(value: unknown) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
}

export async function compileHtml(
  rawHtml: string,
  opts: CompileOptions = {},
): Promise<CompiledDocument> {
  const start = performance.now();
  const wantMain = opts.mode !== "full" && opts.onlyMainContent !== false;
  let gear: "html-stream" | "defuddle" = wantMain ? "defuddle" : "html-stream";
  let markdown: string,
    metadata: Metadata,
    truncated = false;
  const warnings: string[] = [];
  async function streamSelection() {
    if (opts.contentSelector === undefined)
      return streamHtml(rawHtml, opts.maxMarkdownBytes);
    const { parsePage } = await import("./defuddle");
    return streamHtml(
      parsePage(rawHtml, opts.contentSelector).element!.outerHTML,
      opts.maxMarkdownBytes,
    );
  }

  if (
    gear === "defuddle" &&
    rawHtml.length > MAX_DEFUDDLE_BYTES &&
    opts.contentSelector === undefined
  ) {
    gear = "html-stream";
    const full = streamHtml(rawHtml, opts.maxMarkdownBytes);
    markdown = full.markdown;
    metadata = { title: full.title };
    truncated = full.truncated;
  } else if (gear === "html-stream") {
    const full = await streamSelection();
    markdown = full.markdown;
    metadata = { title: full.title };
    truncated = full.truncated;
  } else {
    try {
      const { mainContent } = await import("./defuddle");
      ({ markdown, metadata } = await mainContent(
        rawHtml,
        opts.url ?? "about:blank",
        opts.contentSelector,
      ));
    } catch (error) {
      if (error instanceof ObxError) throw error;
      gear = "html-stream";
      const full = await streamSelection();
      markdown = full.markdown;
      metadata = { title: full.title };
      truncated = full.truncated;
    }
  }

  let parsed = parseMarkdown(markdown);
  const targetFormat = opts.format ?? "markdown";
  const mainProse =
    wantMain && (targetFormat === "markdown" || targetFormat === "text");
  let usedEmbedded = false;
  if (
    mainProse &&
    opts.contentSelector === undefined &&
    parsed.text.length < 1200
  ) {
    const embedded = extractEmbeddedArticle(rawHtml);
    if (
      embedded &&
      embedded.text.length >= 500 &&
      embedded.text.length >= parsed.text.length * 1.5
    ) {
      markdown = embedded.markdown;
      usedEmbedded = true;
      parsed = parseMarkdown(markdown);
      warnings.push(
        "Used embedded JSON article content (rendered DOM appeared truncated)",
      );
    }
  }

  if (
    mainProse &&
    gear === "defuddle" &&
    opts.contentSelector === undefined &&
    !usedEmbedded
  ) {
    const baseline = streamHtml(rawHtml, {
      maxBytes: opts.maxMarkdownBytes,
      stripChrome: true,
    });
    const pruned = parseMarkdown(baseline.markdown);
    const before = pruned.text.length;
    const after = parsed.text.length;
    if (
      (before >= 800 && after < 250) ||
      (before >= 2_500 && after / before < 0.15)
    ) {
      gear = "html-stream";
      markdown = baseline.markdown;
      truncated = baseline.truncated;
      parsed = pruned;
      warnings.push(
        "onlyMainContent misfire: fell back to pruned full-page extraction",
      );
    }
  }

  freeze(parsed.blocks);
  freeze(metadata);
  if (warnings.length) Object.freeze(warnings);
  return Object.freeze({
    ...parsed,
    markdown,
    metadata,
    rawHtml,
    gear,
    truncated,
    ...(warnings.length ? { warnings } : {}),
    timingMs: performance.now() - start,
  });
}
