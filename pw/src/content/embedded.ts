import { inspectHtml } from "../acquire/html";

export interface EmbeddedArticle {
  markdown: string;
  text: string;
  source: "ld+json" | "next-data";
}

const ARTICLE_TYPE_RE =
  /^(?:NewsArticle|Article|BlogPosting|ReportageNewsArticle|AnalysisNewsArticle|OpinionNewsArticle)$/i;

const LD_JSON_RE =
  /<script\b[^>]*\btype\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;

const NEXT_DATA_RE =
  /<script\b[^>]*\bid\s*=\s*["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i;

const URL_ONLY_RE = /^https?:\/\/\S+$/i;
const CSS_NOISE_RE =
  /(?:^\s*[.#@][\w-]+\s*\{|\b(?:display|margin|padding|font-size|background-color|position)\s*:)/i;
const BASE64_OR_HASH_RE = /^[A-Za-z0-9+/=_-]{40,}$/;

const CONTAINER_KEYS = new Set([
  "story",
  "article",
  "post",
  "entry",
  "data",
  "pageProps",
  "props",
  "initialData",
  "content",
  "body",
  "blocks",
  "paragraphs",
  "sections",
  "elements",
  "items",
]);

const SUMMARY_KEYS = new Set([
  "aiSummary",
  "summary",
  "keyPoints",
  "highlights",
  "bulletPoints",
]);

const TEXT_KEYS = [
  "text",
  "value",
  "content",
  "html",
  "paragraph",
  "articleBody",
  "bodyText",
  "plainText",
  "markup",
];

function cleanProse(raw: string): string {
  const plain = /<[a-z][^>]*>/i.test(raw) ? inspectHtml(raw).text : raw;
  return plain
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function isLikelyProse(text: string): boolean {
  if (text.length < 24) return false;
  if (!/\s/.test(text)) return false;
  if (URL_ONLY_RE.test(text)) return false;
  if (CSS_NOISE_RE.test(text)) return false;
  if (BASE64_OR_HASH_RE.test(text)) return false;
  const words = text.split(/\s+/).filter(Boolean);
  return words.length >= 4;
}

function hasArticleType(typeValue: unknown): boolean {
  if (typeof typeValue === "string") return ARTICLE_TYPE_RE.test(typeValue);
  if (Array.isArray(typeValue))
    return typeValue.some(
      (item) => typeof item === "string" && ARTICLE_TYPE_RE.test(item),
    );
  return false;
}

function extractFromLdJson(rawHtml: string): EmbeddedArticle | null {
  let best = "";
  for (const match of rawHtml.matchAll(LD_JSON_RE)) {
    const raw = match[1]?.trim();
    if (!raw) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const queue: unknown[] = [parsed];
    let visited = 0;
    while (queue.length && ++visited <= 200) {
      const node = queue.shift();
      if (!node || typeof node !== "object") continue;
      if (Array.isArray(node)) {
        for (const item of node) queue.push(item);
        continue;
      }
      const record = node as Record<string, unknown>;
      if (Array.isArray(record["@graph"])) {
        for (const item of record["@graph"]) queue.push(item);
      }
      if (hasArticleType(record["@type"]) && record.articleBody !== undefined) {
        const body = Array.isArray(record.articleBody)
          ? record.articleBody
              .filter((p): p is string => typeof p === "string")
              .join("\n\n")
          : typeof record.articleBody === "string"
            ? record.articleBody
            : "";
        const cleaned = cleanProse(body);
        if (cleaned.length > best.length) best = cleaned;
      }
    }
  }
  if (!best) return null;
  return { markdown: best, text: best, source: "ld+json" };
}

const BLOCK_NODE_TYPES = new Set([
  "paragraph",
  "p",
  "heading",
  "blockquote",
  "listItem",
  "list-item",
  "li",
]);

function extractInlineText(node: unknown, depth = 0): string {
  if (depth > 8 || node === null || node === undefined) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node))
    return node.map((item) => extractInlineText(item, depth + 1)).join("");
  if (typeof node !== "object") return "";
  const record = node as Record<string, unknown>;
  if (typeof record.value === "string") return record.value;
  if (typeof record.text === "string") return record.text;
  if (Array.isArray(record.content))
    return extractInlineText(record.content, depth + 1);
  if (Array.isArray(record.children))
    return extractInlineText(record.children, depth + 1);
  if (typeof record.content === "string") return record.content;
  return "";
}

function collectParagraphs(
  node: unknown,
  out: string[],
  depth = 0,
  budget = { steps: 0 },
) {
  if (
    depth > 10 ||
    ++budget.steps > 2000 ||
    node === null ||
    node === undefined
  )
    return;
  if (typeof node === "string") {
    const cleaned = cleanProse(node);
    if (isLikelyProse(cleaned)) out.push(cleaned);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectParagraphs(item, out, depth + 1, budget);
    return;
  }
  if (typeof node !== "object") return;
  const record = node as Record<string, unknown>;
  const nodeType =
    typeof record.nodeType === "string"
      ? record.nodeType
      : typeof record.type === "string"
        ? record.type
        : "";
  if (
    BLOCK_NODE_TYPES.has(nodeType) &&
    (Array.isArray(record.content) || Array.isArray(record.children))
  ) {
    const joined = extractInlineText(record.content ?? record.children);
    const cleaned = cleanProse(joined);
    if (isLikelyProse(cleaned)) {
      out.push(cleaned);
      return;
    }
  }
  for (const key of TEXT_KEYS) {
    const val = record[key];
    if (typeof val === "string") {
      const cleaned = cleanProse(val);
      if (isLikelyProse(cleaned)) out.push(cleaned);
    } else if (Array.isArray(val) || (val && typeof val === "object")) {
      collectParagraphs(val, out, depth + 1, budget);
    }
  }
  if (Array.isArray(record.children)) {
    const joined = extractInlineText(record.children);
    const cleaned = cleanProse(joined);
    if (isLikelyProse(cleaned)) out.push(cleaned);
    else collectParagraphs(record.children, out, depth + 1, budget);
  }
  for (const key of ["body", "blocks", "paragraphs", "content", "items"]) {
    if (key in record && !TEXT_KEYS.includes(key)) {
      collectParagraphs(record[key], out, depth + 1, budget);
    }
  }
}

function extractFromNextData(rawHtml: string): EmbeddedArticle | null {
  const match = NEXT_DATA_RE.exec(rawHtml);
  const raw = match?.[1]?.trim();
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  const summaries: string[] = [];
  const bodies: string[][] = [];
  const queue: { node: unknown; depth: number }[] = [
    { node: parsed, depth: 0 },
  ];
  let visited = 0;

  while (queue.length && ++visited <= 1500) {
    const { node, depth } = queue.shift()!;
    if (!node || typeof node !== "object" || depth > 8) continue;
    if (Array.isArray(node)) {
      for (const item of node) queue.push({ node: item, depth: depth + 1 });
      continue;
    }
    const record = node as Record<string, unknown>;
    for (const [key, value] of Object.entries(record)) {
      if (SUMMARY_KEYS.has(key)) {
        const bullets: string[] = [];
        collectParagraphs(value, bullets, 0);
        for (const bullet of bullets) {
          if (!summaries.includes(bullet)) summaries.push(bullet);
        }
      }
      if (
        key === "body" ||
        key === "articleBody" ||
        key === "blocks" ||
        key === "paragraphs" ||
        (key === "content" &&
          (typeof value === "string" || Array.isArray(value)))
      ) {
        const paragraphs: string[] = [];
        collectParagraphs(value, paragraphs, 0);
        if (paragraphs.length) bodies.push(paragraphs);
      } else if (
        CONTAINER_KEYS.has(key) &&
        value &&
        typeof value === "object"
      ) {
        queue.push({ node: value, depth: depth + 1 });
      }
    }
  }

  let bestBody: string[] = [];
  let bestLen = 0;
  for (const candidate of bodies) {
    const deduped: string[] = [];
    for (const p of candidate) {
      if (deduped[deduped.length - 1] !== p) deduped.push(p);
    }
    const len = deduped.reduce((sum, p) => sum + p.length, 0);
    if (len > bestLen) {
      bestLen = len;
      bestBody = deduped;
    }
  }

  if (!bestBody.length && !summaries.length) return null;
  const parts: string[] = [];
  if (summaries.length) {
    parts.push(summaries.map((b) => `- ${b}`).join("\n"));
  }
  if (bestBody.length) {
    parts.push(...bestBody);
  }
  const markdown = parts.join("\n\n");
  const text = [...summaries, ...bestBody].join("\n\n");
  return { markdown, text, source: "next-data" };
}

export function extractEmbeddedArticle(
  rawHtml: string,
): EmbeddedArticle | null {
  const ld = extractFromLdJson(rawHtml);
  const next = extractFromNextData(rawHtml);
  if (!ld) return next;
  if (!next) return ld;
  return next.text.length > ld.text.length ? next : ld;
}
