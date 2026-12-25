import {
  bool,
  display,
  jobOptions,
  many,
  number,
  optionHelp,
  parse,
  patterns,
  str,
  withRuntime,
} from "../lib/args";
import { collect } from "../lib/job";
import { usage } from "../lib/out";
const options = {
  ...display,
  ...jobOptions,
  "max-pages": str,
  "max-depth": str,
  concurrency: str,
  query: str,
  include: many,
  exclude: many,
  "entire-domain": bool,
  "only-main": bool,
  js: bool,
  http: bool,
  "no-warmup": bool,
};
export const help = optionHelp("obx crawl <url|runId>", options);
export async function run(args: string[]) {
  const { positionals, values: f } = parse(args, options);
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
        js: f.js ? true : undefined,
        httpOnly: f.http ? true : undefined,
        warmup: f["no-warmup"] ? false : undefined,
      }),
      f,
    );
  });
}
