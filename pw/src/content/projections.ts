import { rankByBM25 } from "./bm25";
import type { Block } from "./compiler";

export function extractHighlights(
  blocks: readonly Block[],
  query: string,
  opts: { limit?: number } = {},
) {
  const units: { text: string; block: number; context: number[] }[] = [];
  const headings: number[] = [];
  blocks.forEach(({ raw, type, depth }, block) => {
    if (type === "heading") {
      headings.length = (depth ?? 1) - 1;
      headings.push(block);
    }
    const context = headings.filter((index) => index !== undefined);
    let segments = [raw];
    if (type === "paragraph")
      segments = raw.split(/(?<=[.!?])\s+|(?<=[。！？])\s*/u);
    if (type === "table") segments = raw.split("\n").slice(2);
    if (type === "list") segments = raw.split(/\n(?=\s*(?:[-+*]|\d+\.)\s)/);
    for (const text of segments)
      if (text.trim()) units.push({ text, block, context });
  });
  const matches = rankByBM25(
    query,
    units.map((unit) => unit.text),
  )
    .slice(0, Math.max(0, opts.limit ?? 10))
    .sort((a, b) => a.index - b.index);
  const selected = new Map<number, string[]>();
  for (const match of matches) {
    const { block, context, text } = units[match.index];
    for (const heading of context) selected.set(heading, [blocks[heading].raw]);
    const source = blocks[block];
    if (source.type === "heading") continue;
    const lines =
      selected.get(block) ??
      (source.type === "table" ? source.raw.split("\n").slice(0, 2) : []);
    lines.push(text);
    selected.set(block, lines);
  }
  const markdown = [...selected]
    .map(([index, lines]) =>
      lines.join(blocks[index].type === "paragraph" ? " " : "\n"),
    )
    .join("\n\n");
  return { markdown, count: matches.length, matches };
}

const email =
  /(?<![\w.+%-])(?:[\w%+-]|\\_)+(?:\.(?:[\w%+-]|\\_)+)*@(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z]{2,63}\b/gi;
const phone = /(?<![\w+])\+[1-9](?:[ .()-]*\d){7,14}(?![\w]|[ .()-]*\d)/g;

export function redactPII<T>(value: T) {
  const diagnostics = { total: 0, email: 0, phone: 0 };
  function clean(input: unknown): unknown {
    if (typeof input === "string")
      return input
        .replace(email, () => {
          diagnostics.email++;
          return "[REDACTED_EMAIL]";
        })
        .replace(phone, () => {
          diagnostics.phone++;
          return "[REDACTED_PHONE]";
        });
    if (Array.isArray(input)) return input.map(clean);
    if (input && typeof input === "object" && !ArrayBuffer.isView(input))
      return Object.fromEntries(
        Object.entries(input).map(([key, item]) => [key, clean(item)]),
      );
    return input;
  }
  const result = clean(value) as T;
  diagnostics.total = diagnostics.email + diagnostics.phone;
  return { value: result, diagnostics };
}

const secretParameter =
  /^(?:access[_-]?token|api[_-]?key|auth(?:orization)?|client[_-]?secret|password|refresh[_-]?token|secret|session(?:id)?|token|key|signature|x-amz-signature)$/i;

export function redactUrlPII(value: string) {
  const parsed = URL.parse(value);
  if (!parsed) return redactPII(value).value;
  if (parsed.username || parsed.password) {
    parsed.username = "[REDACTED]";
    parsed.password = "[REDACTED]";
  }
  const decode = (component: string) => {
    try {
      return decodeURIComponent(component);
    } catch {
      return component;
    }
  };
  parsed.pathname = redactPII(decode(parsed.pathname)).value;
  parsed.hash = redactPII(decode(parsed.hash)).value;
  for (const [key, current] of parsed.searchParams)
    parsed.searchParams.set(
      key,
      secretParameter.test(key)
        ? "[REDACTED]"
        : redactPII(current).value,
    );
  return redactPII(parsed.href).value;
}
