import { join, resolve } from "node:path";
import type { ScrapeResult } from "@obx/core";

export const stringify = (value: unknown) =>
  typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "");
export function pageData(result: ScrapeResult, inspect = true) {
  const { content, ...info } = result;
  const {
    title,
    metadata,
    json,
    highlights,
    tables,
    microdata,
    diff,
    redaction,
    payload,
  } = content;
  return {
    ...info,
    url: result.finalUrl ?? result.requestedUrl,
    title,
    metadata,
    ...(result.ok || inspect
      ? {
          content: payload instanceof Uint8Array ? undefined : payload,
          json,
          highlights,
          tables,
          microdata,
          diff,
          redaction,
        }
      : {}),
  };
}
export interface Presentation {
  json?: boolean;
  out?: string;
  "out-dir"?: string;
  "max-chars"?: string;
}
export async function present(text: string, flags: Presentation) {
  if (flags.out) {
    await Bun.write(flags.out, text);
    return "";
  }
  if (flags.json) return "";
  const max = Number(flags["max-chars"] ?? 10000);
  if (!max || text.length <= max) return text;
  const dir =
    flags["out-dir"] ||
    join(
      Bun.env.XDG_STATE_HOME || join(Bun.env.HOME!, ".local/state"),
      "obx/runs",
    );
  const path = resolve(dir, `${Date.now()}-${crypto.randomUUID()}.txt`);
  await Bun.write(path, text, { createPath: true });
  const preview = text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");
  return `${preview}\n[[truncated: showing ${preview.length} of ${text.length} chars; full content: ${path}]]`;
}
