import {
  bool,
  choice,
  display,
  many,
  number,
  parse,
  str,
  withRuntime,
} from "../lib/args";
import { present } from "../lib/present";
export const help = `obx search <keywords> [--engine exa|firecrawl|tinyfish|ddg|searxng] [--no-fallback]
  --fetch never|auto|always --min-snippet n --top n --site domain --exclude domain
  --lang code --freshness day|week|month|year --news --out-dir dir -o file --json --max-chars n --allow-private-network`;
export async function run(args: string[]) {
  const { positionals, values: f } = parse(args, {
    ...display,
    engine: str,
    "no-fallback": bool,
    fetch: str,
    "min-snippet": str,
    top: str,
    site: many,
    exclude: many,
    lang: str,
    freshness: str,
    news: bool,
  });
  return withRuntime(f, async (runtime) => {
    const data = await runtime.search({
      query: positionals.join(" ").trim(),
      engine: choice(f.engine, [
        "exa",
        "tinyfish",
        "firecrawl",
        "ddg",
        "searxng",
      ]),
      noFallback: f["no-fallback"],
      fetch: choice(f.fetch, ["never", "auto", "always"]),
      minSnippet: number(f["min-snippet"], "min-snippet", 0),
      top: number(f.top, "top"),
      site: f.site,
      exclude: f.exclude,
      lang: f.lang,
      freshness: choice(f.freshness, ["day", "week", "month", "year"]),
      news: f.news,
    });
    const text = await present(
      data.results
        .map(({ title, url, snippet, content }) =>
          [title, url, snippet, content].filter(Boolean).join("\n"),
        )
        .join("\n\n"),
      f,
    );
    const partial = data.results.some((hit) => hit.fetchError);
    return {
      data,
      text,
      warnings: data.warnings,
      exit: partial ? 3 : 0,
      error: partial
        ? { code: "PARTIAL_FETCH", message: "Some local reads failed" }
        : undefined,
    };
  });
}
