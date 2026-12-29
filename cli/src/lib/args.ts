import { parseArgs, type ParseArgsConfig } from "node:util";
import {
  createRuntime,
  STEALTH_PLATFORMS,
  type Runtime,
  type RuntimeConfig,
} from "@obx/core";
import { usage, type Output } from "./out";

export const str = { type: "string" } as const;
export const bool = { type: "boolean" } as const;
export const many = { ...str, multiple: true } as const;
export const out = { ...str, short: "o" } as const;
export const display = { out, "out-dir": str, "max-chars": str };
export const browser = {
  identity: str,
  platform: str,
  "storage-dir": str,
  proxy: str,
  stealth: bool,
  "no-stealth": bool,
  "fingerprint-seed": str,
};
export const common = {
  json: bool,
  "allow-private-network": bool,
  timeout: str,
  "state-path": str,
  quiet: bool,
  verbose: bool,
};
export const fetchOptions = {
  js: bool,
  http: bool,
  "no-warmup": bool,
  full: bool,
  format: str,
  "only-main": bool,
  query: str,
  "redact-pii": bool,
};
export const jobOptions = {
  "run-id": str,
  "run-timeout": str,
  ndjson: bool,
};
export function optionHelp(
  usage: string,
  options: NonNullable<ParseArgsConfig["options"]>,
) {
  return `${usage}\n\nOptions:\n${Object.entries({ ...common, ...options })
    .map(
      ([name, option]) =>
        `  ${"short" in option && option.short ? `-${option.short}, ` : ""}--${name}${option.type === "string" ? " <value>" : ""}`,
    )
    .join("\n")}\n  -h, --help`;
}
export function parse<const T extends NonNullable<ParseArgsConfig["options"]>>(
  args: string[],
  options: T,
) {
  try {
    const parsed = parseArgs({
      args,
      options: { ...common, ...options },
      allowPositionals: true,
      strict: true,
    });
    for (const [key, value] of Object.entries(parsed.values)) {
      if (value === "") usage(`Empty --${key}`);
      if (key === "max-chars") number(value as string, key, 0);
    }
    if (
      "full" in parsed.values &&
      parsed.values.full &&
      "only-main" in parsed.values &&
      parsed.values["only-main"]
    )
      usage("Conflicting --full and --only-main flags");
    if (
      "http" in parsed.values &&
      parsed.values.http &&
      "js" in parsed.values &&
      parsed.values.js
    )
      usage("Conflicting --http and --js flags");
    return parsed;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "USAGE")
      throw error;
    const detail = error instanceof Error ? error.message : "Invalid arguments";
    const unknown = /Unknown option ['"]([^'"]+)['"]/.exec(detail);
    if (unknown)
      return usage(`Unknown option '${unknown[1]}'. See command --help`);
    const missing =
      /Option ['"]([^'"]+)['"] (?:requires an argument|argument is ambiguous)/.exec(
        detail,
      );
    if (missing) return usage(`Option '${missing[1]}' requires an argument`);
    return usage(
      `${detail.split("\n")[0].replace(/[.\s]+$/, "")}. See command --help`,
    );
  }
}
export function single(positionals: string[]) {
  if (positionals.length !== 1 || !positionals[0].trim())
    usage("Expected one argument");
  return positionals[0];
}
export function number(value: string | undefined, name: string, min = 1) {
  if (value === undefined) return;
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > 2147483647)
    usage(`Invalid --${name}`);
  return Number(value);
}
export function choice<const T extends string>(
  value: string | undefined,
  choices: readonly T[],
) {
  if (value === undefined) return;
  if (!choices.includes(value as T))
    usage(`Expected one of ${choices.join(", ")}`);
  return value as T;
}
export const format = (value?: string) =>
  choice(value, ["markdown", "text", "html", "rawHtml", "json"]);
export function patterns(values?: string[]) {
  try {
    return values?.map((value) => new RegExp(value));
  } catch {
    return usage("Invalid URL regular expression");
  }
}
type Flags = {
  [
    K in keyof (typeof common & typeof browser & typeof display)
  ]?: (typeof common &
    typeof browser &
    typeof display)[K]["type"] extends "boolean"
    ? boolean
    : string;
};
export async function withRuntime(
  flags: Flags,
  fn: (runtime: Runtime) => Promise<Output>,
) {
  if (flags.stealth && flags["no-stealth"]) usage("Conflicting stealth flags");
  const config: RuntimeConfig = {
    timeoutMs: number(flags.timeout, "timeout"),
    allowPrivateNetwork: flags["allow-private-network"],
    statePath: flags["state-path"],
    platform: choice(flags.platform, STEALTH_PLATFORMS),
    identity: flags.identity,
    storageDir: flags["storage-dir"],
    proxy: flags.proxy,
    stealth: flags["no-stealth"] ? false : flags.stealth,
    fingerprintSeed: flags["fingerprint-seed"],
  };
  const runtime = createRuntime(config);
  let handedOff = false;
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= runtime.close());
  try {
    const result = await fn(runtime);
    const output = {
      ...result,
      quiet: flags.quiet,
      out: result.binary ? undefined : flags.out,
    };
    if (flags.verbose && !flags.quiet)
      await Bun.write(Bun.stderr, JSON.stringify(runtime.stats()) + "\n");
    if (!output.onDelivered) return output;
    handedOff = true;
    return {
      ...output,
      onDelivered: async () => {
        try {
          await output.onDelivered!();
        } finally {
          await close();
        }
      },
      onDeliveryFailure: close,
    };
  } finally {
    if (!handedOff) await close();
  }
}
