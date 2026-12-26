import type { AcquiredSource } from "../acquire/source";
import { isBotBlock, isExemptHttp200Content } from "../acquire/bot-block";
import {
  compileHtml,
  parseMarkdown,
  type Metadata,
  type CompiledDocument,
} from "../content/compiler";
import { createSnapshot, diffSnapshot, type Snapshot } from "../content/diff";
import {
  extractHighlights,
  redactPII,
  redactUrlPII,
} from "../content/projections";
import {
  sanitizeProjection,
  type SanitizeDiagnostics,
} from "../content/sanitize";
import { evaluateQuality, type QualityInput } from "../content/quality";
import {
  extractSchema,
  extractTables,
  extractMicrodata,
} from "../content/structured";
import type { ScrapeRequest } from "./request";

export interface Projection {
  html?: string;
  json?: unknown;
  metadata?: Metadata;
  gear?: CompiledDocument["gear"];
  highlights?: ReturnType<typeof extractHighlights>;
  tables?: ReturnType<typeof extractTables>;
  microdata?: ReturnType<typeof extractMicrodata>;
  snapshot?: Snapshot;
  diff?: ReturnType<typeof diffSnapshot>;
  redaction?: ReturnType<typeof redactPII>["diagnostics"];
  sanitization?: SanitizeDiagnostics;
  compilerWarnings?: readonly string[];
  payload?: unknown;
}
export type PageRead = AcquiredSource &
  Projection & { quality: ReturnType<typeof evaluateQuality> };

export async function project(
  source: AcquiredSource,
  request: ScrapeRequest,
): Promise<PageRead> {
  const { rawHtml, finalUrl, media } = source;
  const format = request.format ?? (request.schema ? "json" : "markdown");
  const compiled =
    rawHtml === undefined
      ? undefined
      : await compileHtml(rawHtml, {
          url: finalUrl,
          onlyMainContent: request.onlyMainContent,
          contentSelector: request.contentSelector,
          format,
        });
  const metadata = compiled?.metadata ?? { title: source.title };
  const title = metadata.title || source.title;
  const markdown = compiled?.markdown ?? source.markdown ?? "";
  const parsed = compiled ?? parseMarkdown(markdown);
  const text = parsed.text;
  let nativeJson: unknown;
  let nativeJsonParsed = false;
  if (
    format === "json" &&
    !request.schema &&
    /\bjson\b/i.test(source.contentType ?? "")
  ) {
    const body = rawHtml ?? markdown;
    if (body.trim()) {
      try {
        nativeJson = JSON.parse(body);
        nativeJsonParsed = true;
      } catch {
        // Keep the existing metadata projection for invalid JSON bodies.
      }
    }
  }
  const structured =
    request.schema || request.includeTables || request.includeMicrodata
      ? (await import("linkedom")).parseHTML(rawHtml ?? "").document
      : undefined;
  const schema =
    request.schema && structured
      ? extractSchema(structured, request.schema)
      : undefined;
  const stage: QualityInput["stage"] = media
    ? "media"
    : schema
      ? "schema"
      : format === "rawHtml" || format === "html"
        ? format
        : format === "json"
          ? "metadata"
          : "prose";
  const rawBlocked =
    source.mode === "browser" && !!rawHtml && isBotBlock(rawHtml);
  const exemptChallenge =
    rawBlocked && isExemptHttp200Content(source.status, title, text, markdown);
  const blocked = rawBlocked && !exemptChallenge;
  const quality = evaluateQuality({
    ...source,
    stage,
    blocked,
    truncated: source.truncated || !!compiled?.truncated,
    truncationReason: compiled?.truncated ? "OUTPUT_TRUNCATED" : undefined,
    schema,
    markdown,
    title,
    // A rendered document can have a short status message and a meaningful page title.
    text:
      request.contentSelector === undefined &&
      source.mode === "browser" &&
      text &&
      title &&
      !text.startsWith(title)
        ? `${title} ${text}`
        : text,
    http: source.mode === "http-html",
    scopedBytes:
      request.contentSelector === undefined
        ? undefined
        : new TextEncoder().encode(markdown).length,
    structural: media
      ? media.length > 0
      : nativeJsonParsed
        ? true
        : stage === "metadata"
          ? !!(
              title ||
              metadata.description ||
              metadata.jsonLd?.length ||
              Object.keys(metadata.openGraph ?? {}).length
            )
          : stage === "html"
            ? !!parsed.html.trim()
            : !!rawHtml?.match(/<[a-z][^>]*>/i),
  });
  const highlights =
    request.query === undefined
      ? undefined
      : extractHighlights(parsed.blocks, request.query);
  const tables =
    request.includeTables && structured ? extractTables(structured) : undefined;
  const microdata =
    request.includeMicrodata && structured
      ? extractMicrodata(structured)
      : undefined;
  const json =
    schema?.data ??
    (format === "json"
      ? nativeJsonParsed
        ? nativeJson
        : { metadata, tables, microdata }
      : undefined);
  let content: Projection &
    Pick<AcquiredSource, "title" | "text" | "rawHtml" | "markdown"> = {
    title,
    metadata,
    gear: compiled?.gear,
    highlights,
    tables,
    microdata,
    json,
    rawHtml: highlights ? undefined : rawHtml,
    html: highlights ? undefined : parsed.html,
    markdown: highlights?.markdown ?? markdown,
    text: highlights?.markdown ?? text,
  };
  if (request.redactPII) {
    const { value, diagnostics } = redactPII(content);
    content = { ...value, redaction: diagnostics };
  }
  if (request.sanitize && request.sanitize !== "off") {
    const { value, diagnostics } = sanitizeProjection(
      content,
      request.sanitize,
    );
    content = { ...value, sanitization: diagnostics };
  }
  const payload = media ?? content.highlights?.markdown ?? content[format];
  quality.selectedPayloadChars =
    typeof payload === "string"
      ? payload.length
      : media
        ? 0
        : (JSON.stringify(payload)?.length ?? 0);
  if (!media && payload !== undefined) {
    content.snapshot = createSnapshot(
      request.redactPII ? redactUrlPII(finalUrl) : finalUrl,
      payload,
      request.schema,
    );
    if (request.baseline) {
      const baseline = request.redactPII
        ? redactPII(request.baseline).value
        : request.baseline;
      content.diff = diffSnapshot(baseline, content.snapshot);
    }
  }
  return {
    ...source,
    ...(request.redactPII ? { finalUrl: redactUrlPII(finalUrl) } : {}),
    ...(compiled?.truncated ? { truncated: true } : {}),
    ...(compiled?.warnings?.length
      ? { compilerWarnings: compiled.warnings }
      : {}),
    ...content,
    payload,
    quality,
  };
}
