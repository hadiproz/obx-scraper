import {
  browser,
  display,
  fetchOptions,
  jobOptions,
  format,
  number,
  optionHelp,
  parse,
  str,
  withRuntime,
} from "../lib/args";
import { collect } from "../lib/job";
import { usage } from "../lib/out";
const options = {
  ...display,
  ...fetchOptions,
  ...browser,
  ...jobOptions,
  concurrency: str,
};
export const help = optionHelp(
  "obx batch [<url...>|<file>|-] (otherwise reads piped stdin)",
  options,
);
export async function run(args: string[]) {
  const { positionals, values: f } = parse(args, options);
  let body: string;
  if (
    positionals.length &&
    positionals.every((arg) => /^https?:\/\//i.test(arg))
  )
    body = positionals.join("\n");
  else {
    if (positionals.length > 1) usage(help);
    const file = positionals[0];
    if (file === "-") body = await Bun.stdin.text();
    else if (file) body = await Bun.file(file).text();
    else if (!process.stdin.isTTY) body = await Bun.stdin.text();
    else usage(help);
  }
  const urls = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => Boolean(line) && !line.startsWith("#"));
  if (!urls.length) usage("Expected at least one URL");
  const request = {
    format: format(f.format),
    query: f.query,
    onlyMainContent: f.full ? false : !!f["only-main"],
    js: f.js ? true : undefined,
    httpOnly: f.http ? true : undefined,
    warmup: f["no-warmup"] ? false : undefined,
    redactPII: f["redact-pii"],
  };
  return withRuntime(f, (runtime) =>
    collect(
      runtime.batch(
        urls.map((url) => ({ url, ...request })),
        {
          concurrency: number(f.concurrency, "concurrency"),
          runId: f["run-id"],
          runTimeoutMs: number(f["run-timeout"], "run-timeout"),
        },
      ),
      f,
    ),
  );
}
