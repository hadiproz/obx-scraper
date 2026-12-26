import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ScrapeResult } from "@obx/core";

export const stringify = (value: unknown) =>
  typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "");
export type PageData = Omit<ScrapeResult, "content" | "quality"> & {
  quality?: ScrapeResult["quality"];
  url: string;
  title?: ScrapeResult["content"]["title"];
  metadata?: ScrapeResult["content"]["metadata"];
  content?: ScrapeResult["content"]["payload"];
  json?: ScrapeResult["content"]["json"];
  highlights?: ScrapeResult["content"]["highlights"];
  tables?: ScrapeResult["content"]["tables"];
  microdata?: ScrapeResult["content"]["microdata"];
  diff?: ScrapeResult["content"]["diff"];
  redaction?: ScrapeResult["content"]["redaction"];
  sanitization?: ScrapeResult["content"]["sanitization"];
};
export function pageData(result: ScrapeResult, inspect = true): PageData {
  const { content, quality, ...info } = result;
  const {
    title,
    metadata,
    json,
    highlights,
    tables,
    microdata,
    diff,
    redaction,
    sanitization,
    payload,
  } = content;
  const optional = <T>(key: string, value: T | undefined) =>
    value === undefined ? {} : { [key]: value };
  return {
    ...info,
    url: result.finalUrl ?? result.requestedUrl,
    ...optional("quality", quality),
    ...optional("title", title),
    ...optional("metadata", metadata),
    ...(result.ok || inspect
      ? {
          ...optional(
            "content",
            payload instanceof Uint8Array ? undefined : payload,
          ),
          ...optional("json", json),
          ...optional("highlights", highlights),
          ...optional("tables", tables),
          ...optional("microdata", microdata),
          ...optional("diff", diff),
          ...optional("redaction", redaction),
          ...optional("sanitization", sanitization),
        }
      : {}),
  };
}
export interface Presentation {
  json?: boolean;
  out?: string;
  "out-dir"?: string;
  "max-chars"?: string;
  ndjson?: boolean;
  "run-timeout"?: string;
}
export async function present(text: string, flags: Presentation) {
  if (flags.json) return "";
  if (flags.out) return text;
  const max = Number(flags["max-chars"] ?? 10000);
  if (!max || text.length <= max) return text;
  const dir =
    flags["out-dir"] || Bun.env.OBX_RUN_DIR || join(tmpdir(), "obx/runs");
  const path = resolve(dir, `${Date.now()}-${crypto.randomUUID()}.txt`);
  await Bun.write(path, text, { createPath: true });
  const preview = text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");
  return `${preview}\n[[truncated: showing ${preview.length} of ${text.length} chars; full content: ${path}]]`;
}
