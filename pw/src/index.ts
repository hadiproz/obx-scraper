export { createRuntime, type Runtime } from "./runtime/runtime";
export {
  compileHtml,
  type Block,
  type CompiledDocument,
  type CompileOptions,
  type Metadata,
} from "./content/compiler";
export { evaluateQuality, type QualityInput } from "./content/quality";
export { tokenize, scoreBM25, rankByBM25 } from "./content/bm25";
export { extractHighlights, redactPII } from "./content/projections";
export {
  extractSchema,
  extractTables,
  extractMicrodata,
  type Schema,
  type SchemaField,
} from "./content/structured";
export {
  createSnapshot,
  diffSnapshot,
  type Snapshot,
  type Change,
} from "./content/diff";
export type { PageRead } from "./runtime/project";
export { ObxError, Deadline } from "./runtime/deadline";
export type { RuntimeConfig, ScrapeRequest } from "./runtime/request";
export type { ScrapeResult } from "./runtime/result";
export type { AcquiredSource, AcquisitionMode } from "./acquire/source";
export type { PageLease } from "./acquire/browser";
export type { Action, ActionReceipt } from "./engine/actions";
export {
  ariaSnapshot,
  byLabel,
  byRole,
  clickRole,
  fillLabel,
  fillRole,
  type SemanticOptions,
  type Role,
} from "./engine/semantics";
