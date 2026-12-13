import type { Schema, Snapshot } from "@obx/core";
import {
  bool,
  browser,
  display,
  format,
  number,
  parse,
  single,
  str,
  withRuntime,
} from "../lib/args";
import { pageExit } from "../lib/exit";
import { usage } from "../lib/out";
import { pageData, present, stringify } from "../lib/present";

export const help = `obx get <url> [--format markdown|text|html|rawHtml|json] [--full] [--query q]
  --schema JSON --tables --microdata --redact-pii --diff file --save-baseline file
  --js --identity name --platform windows|macos|linux|host --fingerprint-seed seed
  --storage-dir dir --proxy url --max-scroll-steps n --block-trackers --stealth|--no-stealth
  --inspect -o|--out file --out-dir dir --max-chars n --timeout ms --allow-private-network --json --quiet --verbose`;
function schema(value: unknown): asserts value is Schema {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !Object.keys(value).length
  )
    usage("Expected a schema object");
  for (const field of Object.values(value)) {
    if (!field || typeof field.selector !== "string" || !field.selector.trim())
      usage("Expected a selector per field");
    if (
      field.type &&
      !["text", "attr", "number", "boolean", "array"].includes(field.type)
    )
      usage("Invalid schema field type");
    if (field.fields) schema(field.fields);
  }
}
export async function run(args: string[]) {
  const { positionals, values: f } = parse(args, {
    ...display,
    ...browser,
    format: str,
    full: bool,
    query: str,
    schema: str,
    tables: bool,
    microdata: bool,
    "redact-pii": bool,
    diff: str,
    "save-baseline": str,
    js: bool,
    "max-scroll-steps": str,
    "block-trackers": bool,
    inspect: bool,
  });
  const url = single(positionals);
  let fields: Schema | undefined, baseline: Snapshot | undefined;
  if (f.schema) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(f.schema);
    } catch {
      usage("Invalid schema JSON");
    }
    schema(parsed);
    fields = parsed;
  }
  if (f.diff) {
    const saved = await Bun.file(f.diff)
      .json()
      .catch(() => usage("Cannot read baseline JSON"));
    if (
      saved?.version !== 1 ||
      typeof saved.contentHash !== "string" ||
      !("data" in saved)
    )
      usage("Invalid baseline");
    baseline = saved;
  }
  return withRuntime(f, async (runtime) => {
    const result = await runtime.scrape({
      url,
      format: format(f.format),
      onlyMainContent: !f.full,
      query: f.query,
      schema: fields,
      baseline,
      includeTables: f.tables,
      includeMicrodata: f.microdata,
      redactPII: f["redact-pii"],
      js: f.js,
      maxScrollSteps: number(f["max-scroll-steps"], "max-scroll-steps", 0),
      blockTrackers: f["block-trackers"],
    });
    const exit = pageExit(result);
    const { snapshot, payload, diff, tables, microdata } = result.content;
    const data = pageData(result, !!f.inspect);
    let text = "";
    if (result.ok && f["save-baseline"] && snapshot)
      await Bun.write(f["save-baseline"], stringify(snapshot));
    if (result.ok || f.inspect) {
      if (payload instanceof Uint8Array) {
        if (!f.out && !f.json) usage("Binary output requires -o");
        if (f.out) await Bun.write(f.out, payload);
      } else
        text = await present(
          stringify(
            diff ??
              (f.tables || f.microdata
                ? { content: payload, tables, microdata }
                : payload),
          ),
          f,
        );
    }
    return {
      exit,
      data,
      text,
      warnings: result.warnings,
      error: exit
        ? (result.errors[0] ?? {
            code: result.quality?.reason ?? "QUALITY",
            message: "Page quality check failed",
          })
        : undefined,
    };
  });
}
