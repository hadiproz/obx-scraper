import type { AcquiredSource, AcquisitionMode } from "../acquire/source";
import type { ActionReceipt } from "../engine/actions";
import { ObxError } from "./deadline";
import { isBotBlock } from "../acquire/bot-block";

interface Issue {
  code: string;
  message: string;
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
  };
  content: Pick<
    AcquiredSource,
    "text" | "title" | "rawHtml" | "markdown" | "media"
  >;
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
  source?: AcquiredSource,
  error?: unknown,
): ScrapeResult {
  const errors: Issue[] = [];
  if (error instanceof ObxError)
    errors.push({ code: error.code, message: error.message });
  else if (!source)
    errors.push({
      code: "ACQUISITION_FAILED",
      message: "Unable to acquire the requested source",
    });
  if (source?.status && source.status >= 400)
    errors.push({ code: "HTTP_ERROR", message: `HTTP ${source.status}` });
  const blocked =
    source?.mode === "browser" &&
    !!source.rawHtml &&
    isBotBlock(source.rawHtml);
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
  if (source?.truncated) warnings.push("SOURCE_TRUNCATED");
  const state =
    !source || blocked || (source.status ?? 0) >= 400
      ? "failed"
      : errors.length || source.truncated
        ? "partial"
        : "ok";
  return {
    version: 1,
    state,
    ok: state === "ok",
    requestedUrl,
    finalUrl: source?.finalUrl ?? null,
    status: source?.status ?? null,
    acquisitionMode: source?.mode ?? null,
    source: {
      contentType: source?.contentType ?? "",
      transportBytes: source?.transportBytes ?? null,
      documentBytes: source?.documentBytes ?? null,
      truncated: source?.truncated ?? false,
    },
    content: {
      title: source?.title ?? "",
      text: source?.text ?? "",
      rawHtml: source?.rawHtml,
      markdown: source?.markdown,
      media: source?.media,
    },
    actions,
    errors,
    warnings,
    timingMs: Math.round(performance.now() - start),
  };
}
