import {
  bool,
  display,
  many,
  number,
  parse,
  patterns,
  str,
  withRuntime,
} from "../lib/args";
import { collect } from "../lib/job";
import { usage } from "../lib/out";
export const help = `obx crawl <url|runId> [--max-pages n] [--max-depth n] [--concurrency n] [--query q]
  --include regex --exclude regex --entire-domain --only-main --run-id id --state-path path
  --out-dir dir --json --timeout ms --run-timeout ms --allow-private-network`;
export async function run(args: string[]) {
  const { positionals, values: f } = parse(args, {
    ...display,
    "max-pages": str,
    "max-depth": str,
    concurrency: str,
    query: str,
    include: many,
    exclude: many,
    "entire-domain": bool,
    "only-main": bool,
    "run-id": str,
    "run-timeout": str,
  });
  const [target = f["run-id"]] = positionals;
  if (!target || positionals.length > 1) usage(help);
  const job = {
    concurrency: number(f.concurrency, "concurrency") ?? 16,
    runTimeoutMs: number(f["run-timeout"], "run-timeout"),
  };
  return withRuntime(f, (runtime) => {
    if (!target.includes("://")) {
      if (f["run-id"] && target !== f["run-id"]) usage("Conflicting run IDs");
      return collect(runtime.resumeCrawl(target, job), f);
    }
    return collect(
      runtime.crawl({
        url: target,
        runId: f["run-id"],
        ...job,
        maxPages: number(f["max-pages"], "max-pages"),
        maxDepth: number(f["max-depth"], "max-depth", 0),
        query: f.query,
        include: patterns(f.include),
        exclude: patterns(f.exclude),
        entireDomain: f["entire-domain"],
        onlyMainContent: !!f["only-main"],
      }),
      f,
    );
  });
}
