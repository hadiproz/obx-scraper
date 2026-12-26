import type { AcquiredSource, AcquisitionMode } from "../acquire/source";
import type { ActionReceipt } from "../engine/actions";
import { ObxError } from "./deadline";
import type { PageRead, Projection } from "./project";
import { redactUrlPII } from "../content/projections";

interface Issue {
  code: string;
  message: string;
}
const transportCauses: Record<string, string> = {
  ECONNREFUSED: "Connection refused",
  ENOTFOUND: "Host not found",
  ETIMEDOUT: "Connection timed out",
  ECONNRESET: "Connection reset",
};
function transportCause(error: unknown): string | undefined {
  const seen = new Set<object>();
  while (error && typeof error === "object" && !seen.has(error)) {
    seen.add(error);
    if (
      "code" in error &&
      typeof error.code === "string" &&
      Object.hasOwn(transportCauses, error.code)
    )
      return transportCauses[error.code];
    error = "cause" in error ? error.cause : undefined;
  }
}
export interface ScrapeResult {
  version: 1;
  state: "ok" | "partial" | "failed";
  ok: boolean;
  requestedUrl: string;
  finalUrl: string | null;
  status: number | null;
  acquisitionMode: AcquisitionMode | null;
  source: {
    contentType: string;
    transportBytes: number | null;
    documentBytes: number | null;
    truncated: boolean;
    sourceMarkdownChars: number;
    selectedPayloadChars: number;
  };
  content: Pick<
    AcquiredSource,
    "text" | "title" | "rawHtml" | "markdown" | "media"
  > &
    Projection;
  quality?: PageRead["quality"];
  actions: ActionReceipt[];
  errors: Issue[];
  warnings: string[];
  timingMs: number;
}

export function outcome(
  requestedUrl: string,
  start: number,
  actions: ActionReceipt[],
  warnings: string[],
  source?: PageRead,
  error?: unknown,
  redactUrls = false,
  fallback?: {
    acquisitionMode?: AcquisitionMode;
    status?: number | null;
    finalUrl?: string | null;
  },
): ScrapeResult {
  const errors: Issue[] = [];
  if (error instanceof ObxError)
    errors.push({ code: error.code, message: error.message });
  else if (!source)
    errors.push({
      code: "ACQUISITION_FAILED",
      message:
        transportCause(error) ?? "Unable to acquire the requested source",
    });
  if (source?.status && source.status >= 400)
    errors.push({ code: "HTTP_ERROR", message: `HTTP ${source.status}` });
  const blocked = source?.quality.reason === "BOT_BLOCKED";
  if (blocked)
    errors.push({
      code: "BOT_BLOCKED",
      message: "Browser received a challenge page",
    });
  for (const receipt of actions)
    if (receipt.error && !errors.some((issue) => issue.code === receipt.error))
      errors.push({
        code: receipt.error,
        message: `${receipt.kind} ${receipt.status}`,
      });
  if (source?.truncated)
    warnings.push(source.quality.reason ?? "SOURCE_TRUNCATED");
  else if (source?.quality.state === "partial" && source.quality.reason)
    warnings.push(source.quality.reason);
  if (source?.decodingWarnings) warnings.push(...source.decodingWarnings);
  if (source?.compilerWarnings?.length)
    warnings.push(...source.compilerWarnings);
  const state =
    !source || source.quality.state === "failed"
      ? "failed"
      : errors.length || source.quality.state === "partial"
        ? "partial"
        : "ok";
  return {
    version: 1,
    state,
    ok: state === "ok",
    requestedUrl: redactUrls ? redactUrlPII(requestedUrl) : requestedUrl,
    finalUrl:
      source && redactUrls
        ? redactUrlPII(source.finalUrl)
        : (source?.finalUrl ??
          (fallback?.finalUrl && redactUrls
            ? redactUrlPII(fallback.finalUrl)
            : (fallback?.finalUrl ?? null))),
    status: source?.status ?? fallback?.status ?? null,
    acquisitionMode: source?.mode ?? fallback?.acquisitionMode ?? null,
    quality: source?.quality,
    source: {
      contentType: source?.contentType ?? "",
      transportBytes: source?.transportBytes ?? null,
      documentBytes: source?.documentBytes ?? null,
      truncated: source?.truncated ?? false,
      sourceMarkdownChars: source?.quality.sourceMarkdownChars ?? 0,
      selectedPayloadChars: source?.quality.selectedPayloadChars ?? 0,
    },
    content: {
      title: source?.title ?? "",
      text: source?.text ?? "",
      rawHtml: source?.rawHtml,
      markdown: source?.markdown,
      media: source?.media,
      html: source?.html,
      json: source?.json,
      metadata: source?.metadata,
      gear: source?.gear,
      highlights: source?.highlights,
      tables: source?.tables,
      microdata: source?.microdata,
      snapshot: source?.snapshot,
      diff: source?.diff,
      redaction: source?.redaction,
      sanitization: source?.sanitization,
      payload: source?.payload,
    },
    actions,
    errors,
    warnings,
    timingMs: Math.round(performance.now() - start),
  };
}
