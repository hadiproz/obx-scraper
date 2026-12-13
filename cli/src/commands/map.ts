import {
  display,
  many,
  number,
  parse,
  patterns,
  single,
  str,
  withRuntime,
} from "../lib/args";
import { present } from "../lib/present";
export const help = `obx map <domain> [--limit n] [--query q] [--include regex] [--exclude regex] [--json] [-o file] [--allow-private-network]`;
export async function run(args: string[]) {
  const { positionals, values: f } = parse(args, {
    ...display,
    limit: str,
    query: str,
    include: many,
    exclude: many,
  });
  const target = single(positionals);
  const url = target.includes("://") ? target : `https://${target}`;
  return withRuntime(f, async (runtime) => {
    const urls = await runtime.map({
      url,
      query: f.query,
      maxUrls: number(f.limit, "limit"),
      include: patterns(f.include),
      exclude: patterns(f.exclude),
    });
    return { data: { urls }, text: await present(urls.join("\n"), f) };
  });
}
