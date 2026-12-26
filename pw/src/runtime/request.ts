import type { Page } from "playwright-core";
import type { HttpOptions } from "../acquire/network-policy";
import type { Action } from "../engine/actions";
import type { CaptureOptions } from "../engine/capture";
import type { ConnectionOptions } from "../engine/connection";
import type { Schema } from "../content/structured";
import type { Snapshot } from "../content/diff";
import type { SanitizeMode } from "../content/sanitize";

export interface RuntimeConfig extends ConnectionOptions, CaptureOptions {
  statePath?: string;
  identityKey?: string;
  timeoutMs?: number;
  probeMarkdownSiblings?: boolean;
  blockTrackers?: boolean;
  maxHttpConcurrency?: number;
  maxBrowserConcurrency?: number;
  maxHostConcurrency?: number;
}

export interface ScrapeRequest
  extends Omit<HttpOptions, "allowPrivateNetwork">, CaptureOptions {
  url: string;
  identityKey?: string;
  maxAgeMs?: number;
  onlyMainContent?: boolean;
  contentSelector?: string;
  query?: string;
  redactPII?: boolean;
  sanitize?: SanitizeMode;
  schema?: Schema;
  includeTables?: boolean;
  includeMicrodata?: boolean;
  baseline?: Snapshot;
  js?: boolean;
  warmup?: boolean;
  warmupDelayMs?: number;
  viewport?: { width: number; height: number };
  page?: Page;
  timeoutMs?: number;
  actions?: readonly Action[];
  maxScrollSteps?: number;
  blockTrackers?: boolean;
  waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit";
}
