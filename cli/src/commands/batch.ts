import {
  bool,
  display,
  format,
  number,
  parse,
  single,
  str,
  withRuntime,
} from "../lib/args";
import { collect } from "../lib/job";
import { usage } from "../lib/out";
export const help = `obx batch <file|-> [--concurrency n] [--format markdown|text|html|rawHtml|json] [--only-main] [--query q] [--out-dir dir] [-o file] [--json] [--allow-private-network]`;
export async function run(args: string[]) {
  const { positionals, values: f } = parse(args, {
    ...display,
    format: str,
    query: str,
    "only-main": bool,
    concurrency: str,
  });
  const file = single(positionals);
  const body = await (file === "-" ? Bun.stdin : Bun.file(file)).text();
  const urls = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!urls.length) usage("Expected at least one URL");
  const options = {
    format: format(f.format),
    query: f.query,
    onlyMainContent: !!f["only-main"],
  };
  return withRuntime(f, (runtime) =>
    collect(
      runtime.batch(
        urls.map((url) => ({ url, ...options })),
        { concurrency: number(f.concurrency, "concurrency") },
      ),
      f,
    ),
  );
}
