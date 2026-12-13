export interface Snapshot {
  version: 1;
  url: string;
  schemaHash?: string;
  contentHash: string;
  data: unknown;
}
export interface Change {
  op: "add" | "remove" | "change";
  path: string;
  before?: unknown;
  after?: unknown;
}
const volatile = new Set([
  "timingMs",
  "fetchTime",
  "fetchedAt",
  "fetchTimestamp",
  "durationMs",
  "parseTime",
]);
function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .filter((key) => !volatile.has(key) && record[key] !== undefined)
        .map((key) => [key, normalize(record[key])]),
    );
  }
  return value;
}
const hash = (data: unknown) =>
  new Bun.CryptoHasher("sha256").update(JSON.stringify(data)).digest("hex");
export function createSnapshot(
  url: string,
  value: unknown,
  schema?: unknown,
): Snapshot {
  const data = normalize(value);
  return {
    version: 1,
    url,
    ...(schema === undefined ? {} : { schemaHash: hash(normalize(schema)) }),
    contentHash: hash(data),
    data,
  };
}

export function diffSnapshot(baseline: Snapshot, current: Snapshot) {
  const changes: Change[] = [];
  let truncated = false;
  function visit(before: unknown, after: unknown, path: string) {
    if (before === after) return;
    if (
      before &&
      after &&
      typeof before === "object" &&
      typeof after === "object" &&
      Array.isArray(before) === Array.isArray(after)
    ) {
      const a = before as Record<string, unknown>,
        b = after as Record<string, unknown>;
      if (Array.isArray(before) && Array.isArray(after)) {
        const length = Math.max(before.length, after.length);
        for (let i = 0; i < length && !truncated; i++)
          visit(before[i], after[i], `${path}/${i}`);
        return;
      }
      const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
      for (const key of keys) {
        if (truncated) break;
        if (volatile.has(key)) continue;
        visit(
          Object.hasOwn(a, key) ? a[key] : undefined,
          Object.hasOwn(b, key) ? b[key] : undefined,
          `${path}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`,
        );
      }
    } else if (changes.length === 1000) truncated = true;
    else if (before === undefined) changes.push({ op: "add", path, after });
    else if (after === undefined) changes.push({ op: "remove", path, before });
    else changes.push({ op: "change", path, before, after });
  }
  visit(baseline.data, current.data, "");
  return { changes, truncated };
}
