import type { Schema, Snapshot } from "@obx/core";
import {
  bool,
  browser,
  choice,
  display,
  fetchOptions,
  format,
  number,
  optionHelp,
  parse,
  single,
  str,
  withRuntime,
} from "../lib/args";
import { pageExit } from "../lib/exit";
import { usage, writeOutput } from "../lib/out";
import { pageData, present, stringify } from "../lib/present";

const options = {
  ...display,
  ...browser,
  ...fetchOptions,
  "wait-until": str,
  schema: str,
  tables: bool,
  microdata: bool,
  diff: str,
  "save-baseline": str,
  "max-scroll-steps": str,
  "block-trackers": bool,
  "strip-data-uri": bool,
  sanitize: str,
  inspect: bool,
};
export const help = optionHelp("obx get <url>", options);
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
  const { positionals, values: f } = parse(args, options);
  const url = single(positionals);
  const waitUntil = f["wait-until"];
  if (
    waitUntil !== undefined &&
    (f.http ||
      (waitUntil !== "load" &&
        waitUntil !== "domcontentloaded" &&
        waitUntil !== "networkidle" &&
        waitUntil !== "commit"))
  )
    usage(
      "--wait-until requires browser mode and load, domcontentloaded, networkidle or commit",
    );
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
  const fmt = format(f.format);
  const sanitize = choice(f.sanitize, ["off", "mark", "strip"]);
  if (f["strip-data-uri"] && fmt === "rawHtml")
    usage("Conflicting --strip-data-uri and --format rawHtml flags");
  return withRuntime(f, async (runtime) => {
    const result = await runtime.scrape({
      url,
      waitUntil,
      format: fmt,
      onlyMainContent: !f.full,
      query: f.query,
      schema: fields,
      baseline,
      includeTables: f.tables,
      includeMicrodata: f.microdata,
      redactPII: f["redact-pii"],
      stripDataUri: f["strip-data-uri"] ? true : undefined,
      sanitize,
      js: f.js ? true : undefined,
      httpOnly: f.http ? true : undefined,
      warmup: f["no-warmup"] ? false : undefined,
      maxScrollSteps: number(f["max-scroll-steps"], "max-scroll-steps", 0),
      blockTrackers: f["block-trackers"],
    });
    const exit = pageExit(result);
    const { snapshot, payload, diff, tables, microdata } = result.content;
    const data = pageData(result, !!f.inspect);
    let text: string | undefined;
    if (result.ok && f["save-baseline"] && snapshot)
      await Bun.write(f["save-baseline"], stringify(snapshot));
    if (result.ok || f.inspect) {
      if (payload instanceof Uint8Array) {
        if (!f.out && !f.json) usage("Binary output requires -o");
        if (f.out) await writeOutput(f.out, payload);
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
      binary: payload instanceof Uint8Array,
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
