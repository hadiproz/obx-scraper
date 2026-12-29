import { deserialize, serialize } from "bun:jsc";
import type { ScrapeResult } from "../runtime/result";
import type { ScrapeRequest, RuntimeConfig } from "../runtime/request";
import { digest, type StateDatabase } from "./database";

export function cacheKey(request: ScrapeRequest, config: RuntimeConfig) {
  const { url, maxAgeMs, headers, ...options } = request;
  if (
    !maxAgeMs ||
    headers ||
    request.actions?.length ||
    request.page ||
    config.page ||
    config.browser ||
    config.storageDir ||
    config.proxy ||
    config.identity
  )
    return;
  const normalized = new URL(url);
  normalized.hash = "";
  const stealth = config.stealth !== false;
  return digest([
    "scrape-cache:v2",
    config.platform ?? (stealth ? "windows" : null),
    stealth,
    config.fingerprintSeed === undefined
      ? null
      : String(config.fingerprintSeed),
    normalized.href,
    options,
    config.probeMarkdownSiblings,
    config.blockTrackers,
    config.allowPrivateNetwork,
    config.obeyRobots,
    config.identityKey,
  ]);
}

export function cached(
  state: StateDatabase,
  key: string,
  maxAgeMs: number,
): ScrapeResult | undefined {
  const row = state.db
    .query<{ result: Uint8Array }, [string, number]>(
      "SELECT result FROM cache WHERE key=? AND saved>?",
    )
    .get(key, Date.now() - maxAgeMs);
  if (row) return deserialize(row.result);
}

export function saveResult(
  state: StateDatabase,
  key: string,
  result: ScrapeResult,
) {
  if (result.state === "ok" && !result.source.truncated) {
    state.db
      .query("INSERT OR REPLACE INTO cache VALUES (?,?,?)")
      .run(key, Date.now(), new Uint8Array(serialize(result)));
    state.maybePrune();
  }
}
