import type { ScrapeResult } from "@obx/core";

export const invalid = (code: string) =>
  /^(USAGE|INVALID_.*|RUN_CONFLICT|READ_ONLY)$/.test(code);
export function pageExit(result: ScrapeResult) {
  if (result.ok) return 0;
  if (result.errors.some((e) => invalid(e.code))) return 2;
  return result.quality ? 3 : 1;
}

export function jobExit(states: ScrapeResult["state"][], complete: boolean) {
  if (!states.length) return complete ? 0 : 1;
  if (states.every((state) => state === "failed")) return 1;
  return complete && states.every((state) => state === "ok") ? 0 : 3;
}
