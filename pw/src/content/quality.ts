export interface QualityInput {
  stage?:
    | "markdown-probe"
    | "static-html"
    | "prose"
    | "schema"
    | "rawHtml"
    | "html"
    | "metadata"
    | "media";
  transportBytes?: number | null;
  scopedBytes?: number;
  documentBytes?: number | null;
  markdown?: string;
  text?: string;
  title?: string;
  selectedPayloadChars?: number;
  schema?: { matches: number; missing: readonly string[] };
  structural?: boolean;
  http?: boolean;
  status?: number | null;
  blocked?: boolean;
  truncated?: boolean;
  truncationReason?: string;
}

export function isThinShell(
  transportBytes: number | null,
  usefulChars: number,
) {
  return (
    transportBytes !== null &&
    usefulChars < 1000 &&
    ((transportBytes > 50_000 && usefulChars / transportBytes < 0.005) ||
      (transportBytes >= 3000 && usefulChars < 200))
  );
}

export function evaluateQuality(input: QualityInput) {
  const {
    transportBytes = null,
    documentBytes = null,
    stage = "prose",
    title = "",
  } = input;
  const markdown = input.markdown ?? input.text ?? "";
  const text = (input.text ?? markdown).trim();
  const prose =
    title && text.startsWith(title) ? text.slice(title.length).trim() : text;
  const provenance = {
    transportBytes,
    documentBytes,
    sourceMarkdownChars: markdown.length,
    selectedPayloadChars: input.selectedPayloadChars ?? markdown.length,
  };
  function result(state: "ok" | "partial" | "failed", reason?: string) {
    return { ...provenance, state, reason };
  }
  if (input.blocked || (input.status ?? 0) >= 400)
    return result("failed", input.blocked ? "BOT_BLOCKED" : "HTTP_ERROR");
  if (input.truncated)
    return result("partial", input.truncationReason ?? "SOURCE_TRUNCATED");
  if (stage === "schema") {
    if (!input.schema?.matches || input.schema.missing.length)
      return result("partial", "SCHEMA_MISS");
  } else if (
    stage === "html" ||
    stage === "rawHtml" ||
    stage === "media" ||
    stage === "metadata"
  ) {
    if (!(input.structural ?? (documentBytes ?? transportBytes ?? 0) > 0))
      return result("partial", "EMPTY_STRUCTURE");
  } else {
    if (
      (input.http || stage === "static-html") &&
      isThinShell(input.scopedBytes ?? transportBytes, prose.length)
    )
      return result("partial", "THIN_SHELL");
    if (
      stage === "markdown-probe"
        ? markdown.trim().length < 60
        : stage === "static-html"
          ? text.length < 200 && prose.length < 60
          : text.length < 16
    )
      return result("partial", "INSUFFICIENT_CONTENT");
  }
  return result("ok");
}
