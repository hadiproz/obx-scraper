# Search engines

`obx search` sends your query to a search provider. It returns titles, URLs and snippets by default. If you request page content, the local scraper reads the selected URLs directly. Firecrawl is used only for `firecrawl_search`.

```sh
bin/obx search 'tidal marsh restoration' --top 5 --json
bin/obx search 'wetland survey' --engine firecrawl --no-fallback
bin/obx search 'coastal census' --site example.org --fetch auto --min-snippet 150
```

## Max-Free-First order

The first tier with usable URLs wins. Empty results, provider errors and rate limits advance the chain. A key enables its paid or quota-bearing tier after all three keyless attempts. Unset keys and unconfigured SearXNG are skipped.

| Order | Level               | Default endpoint                        | Optional setting    |
| ----: | ------------------- | --------------------------------------- | ------------------- |
|     1 | `exa-keyless`       | `https://mcp.exa.ai/mcp`                | —                   |
|     2 | `firecrawl-keyless` | `https://mcp.firecrawl.dev/v2/mcp`      | —                   |
|     3 | `tinyfish-keyless`  | `https://agent.tinyfish.ai/mcp`         | —                   |
|     4 | `exa-keyed`         | Exa MCP                                 | `EXA_API_KEY`       |
|     5 | `firecrawl-keyed`   | Firecrawl MCP                           | `FIRECRAWL_API_KEY` |
|     6 | `tinyfish-keyed`    | TinyFish MCP                            | `TINYFISH_API_KEY`  |
|     7 | `ddg`               | `https://html.duckduckgo.com/html/`     | —                   |
|     8 | `searxng`           | Your instance, with JSON search enabled | `SEARXNG_URL`       |

`--engine exa|firecrawl|tinyfish|ddg|searxng` restricts the chain to that provider. A pinned MCP provider still tries keyless first and may retry with its key. `--no-fallback` stops after the first eligible tier. With no pin, that means keyless Exa. Combine the flags to make a single keyless attempt against a specific MCP provider.

The client normalizes and deduplicates URLs, ranks titles and snippets with BM25 and returns up to `--top` hits (default 10, TinyFish capped at 100). Use repeated `--site` and `--exclude` flags for domain filters. `--lang`, `--freshness day|week|month|year` and `--news` are translated to provider-specific parameters or query terms.

## MCP requests

| Provider  | Tool               | `MCP-Protocol-Version` | Keyed authentication |
| --------- | ------------------ | ---------------------- | -------------------- |
| Exa       | `web_search_exa`   | `2025-11-25`           | `x-api-key`          |
| Firecrawl | `firecrawl_search` | `2026-07-28`           | Bearer token         |
| TinyFish  | `search`           | `2025-11-25`           | `x-api-key`          |

Firecrawl also receives `Mcp-Method: tools/call`, `Mcp-Name: firecrawl_search` and `params._meta["io.modelcontextprotocol/protocolVersion"]` set to `2026-07-28`. Keyless TinyFish uses `X-TinyFish-Access-Mode: keyless`. Keyed TinyFish sends `initialize` with `params.protocolVersion` set to `2025-11-25` and reuses the returned session ID across result pages.

Run `bun test pw/test/search.test.ts` to verify the outgoing requests against a loopback server. These [contract tests](../pw/test/search.test.ts) check the [client implementation](../pw/src/discovery/search.ts) independently of live provider availability or quotas.

## Reading results locally

| Option           | Pages read by the local batch job                                        |
| ---------------- | ------------------------------------------------------------------------ |
| `--fetch never`  | None (default)                                                           |
| `--fetch auto`   | Hits with snippets shorter than `--min-snippet` (default 100 characters) |
| `--fetch always` | Every selected hit                                                       |

With `--json`, inspect `data.engine`, `data.level`, `data.warnings` and `data.results`. A successful read adds `content` to the hit. A failed read adds `fetchError` and the CLI exits 3 while retaining the search results. If every eligible search tier fails, the CLI exits 1.
