import { marked } from "marked";
import { inspectHtml } from "../acquire/html";
import { streamHtml } from "./html-stream";

export interface CompileOptions {
  url?: string;
  mode?: "main" | "full";
  onlyMainContent?: boolean;
  contentSelector?: string;
  maxMarkdownBytes?: number;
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
  const gear =
    opts.mode === "full" || opts.onlyMainContent === false
      ? "html-stream"
      : "defuddle";
  let markdown: string,
    metadata: Metadata,
    truncated = false;
  if (gear === "html-stream") {
    let input = rawHtml;
    if (opts.contentSelector !== undefined) {
      const { parsePage } = await import("./defuddle");
      input = parsePage(rawHtml, opts.contentSelector).element!.outerHTML;
    }
    const full = streamHtml(input, opts.maxMarkdownBytes);
    markdown = full.markdown;
    metadata = { title: full.title };
    truncated = full.truncated;
  } else {
    const { mainContent } = await import("./defuddle");
    ({ markdown, metadata } = await mainContent(
      rawHtml,
      opts.url ?? "about:blank",
      opts.contentSelector,
    ));
  }
  const parsed = parseMarkdown(markdown);
  freeze(parsed.blocks);
  freeze(metadata);
  return Object.freeze({
    ...parsed,
    markdown,
    metadata,
    rawHtml,
    gear,
    truncated,
    timingMs: performance.now() - start,
  });
}
