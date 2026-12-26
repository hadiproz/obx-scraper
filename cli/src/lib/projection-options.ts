import type { Schema, Snapshot } from "@obx/core";
import { usage } from "./out";

function validateSchema(value: unknown): asserts value is Schema {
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
    if (field.fields) validateSchema(field.fields);
  }
}

export function parseSchemaOption(raw?: string): Schema | undefined {
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    usage("Invalid schema JSON");
  }
  validateSchema(parsed);
  return parsed;
}

export async function loadBaselineOption(
  path?: string,
): Promise<Snapshot | undefined> {
  if (!path) return undefined;
  const saved = await Bun.file(path)
    .json()
    .catch(() => usage("Cannot read baseline JSON"));
  if (
    saved?.version !== 1 ||
    typeof saved.contentHash !== "string" ||
    !("data" in saved)
  )
    usage("Invalid baseline");
  return saved as Snapshot;
}
