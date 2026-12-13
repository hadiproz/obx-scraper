# obx-scraper

**A local-first web scraper, bulk crawler and multi-engine search toolkit for Bun.** Use `obx` in the terminal or embed `@obx/core` in a TypeScript application.

Scraping, rendering, extraction and crawl state run **100% locally**. The client fetches pages over HTTP first. When a site needs JavaScript, it can start Obscura's local anti-detect browser and share it across a job. Search queries go to external indexes or your configured SearXNG instance. Reading search results uses the same local scraper.

The TypeScript workspaces run on the Rust-based Bun 1.4.5+ runtime. `playwright-core` 1.66.0 drives Obscura v0.2.9, a Rust browser engine. No Node.js runtime or hosted scraping service is required.

## Quick start

Install [Bun](https://bun.sh/) 1.4.5 or newer. Replace `<repository-url>` with the clone URL from GitHub. The commands below use a POSIX shell.

```sh
git clone <repository-url> obx-scraper
cd obx-scraper
bun install
bun run setup
bin/obx doctor
bin/obx get https://example.org
```

Setup downloads the pinned Obscura release, checks the archive against `SHA256SUMS` and extracts the engine and worker into `.bin/`. `doctor` checks Bun, the engine, Playwright and SQLite. It reports whether search credentials are configured without printing their values. All settings in [`.env.example`](.env.example) are optional.

## CLI

| Command    | Example                                                          | Result                                           |
| ---------- | ---------------------------------------------------------------- | ------------------------------------------------ |
| `get`      | `bin/obx get https://example.org --json`                         | Main content and page metadata                   |
| `crawl`    | `bin/obx crawl https://example.org --run-id docs --max-pages 30` | A resumable crawl with SQLite receipts           |
| `search`   | `bin/obx search 'tidal marshes' --top 5 --fetch auto`            | Ranked links with local reads for short snippets |
| `map`      | `bin/obx map example.org --limit 50 -o urls.txt`                 | URLs from links and sitemaps                     |
| `batch`    | `bin/obx batch urls.txt --concurrency 8 --out-dir pages`         | Per-page JSON files and ordered results          |
| `shot`     | `bin/obx shot https://example.org --full-page -o page.png`       | Full-page screenshot, or use `--pdf -o page.pdf` |
| `engine`   | `bin/obx engine status`                                          | Installed version, path and checksum             |
| `identity` | `bin/obx identity list`                                          | Named browser identities                         |
| `doctor`   | `bin/obx doctor --json`                                          | Machine-readable setup checks                    |

### Choose what to keep

`get` uses Defuddle and LinkeDOM for main content. `--full` streams the document through htmlparser2 and keeps navigation and sidebars. Batch and crawl use the streaming path by default. Pass `--only-main` to either for article extraction.

```sh
bin/obx get https://example.org --full -o page.md
bin/obx get https://example.org --js --format text
bin/obx get https://example.org --schema '{"heading":{"selector":"h1","required":true}}' --json
bin/obx crawl docs --json
```

The last command resumes the `docs` run from the table. Use the same state directory when resuming. The default database is `~/.local/state/obx/state.sqlite`. Set `XDG_STATE_HOME` to change the parent directory or `--state-path` to select a database.

### Search and automate

Search tries keyless Exa, Firecrawl and TinyFish before configured keys, then DuckDuckGo and configured SearXNG. `--engine` pins a provider. `--no-fallback` limits the search to one tier. See [search engines and local fetching](docs/SEARCH-ENGINES.md).

```sh
bin/obx search 'wetland survey' --engine exa --no-fallback --json
bin/obx search 'wetland survey' --top 3 --fetch always --json
```

Use `--json` for a single envelope with `ok`, `command`, `version`, `data` and optional errors or warnings. Exit codes are `0` for success, `1` for runtime or total failure, `2` for invalid usage and `3` for partial results or quality failures. `get --inspect` exposes available content on failure. See the [CLI guide](cli/SKILL.md) or run `bin/obx <command> --help`.

## TypeScript SDK

`@obx/core` is a local workspace package. Save this example as `cli/example.ts` and run `bun cli/example.ts` from the repository root. The `cli` workspace already declares `@obx/core` as a dependency.

```ts
import { createRuntime } from "@obx/core";

const runtime = createRuntime({ timeoutMs: 30_000 });
const url = "https://example.org";
try {
  const result = await runtime.scrape({ url });
  if (result.ok) console.log(result.content.markdown);
  else console.error(result.state, result.errors, result.warnings);

  const job = runtime.crawl({ url, maxPages: 10, onlyMainContent: false });
  for await (const item of job) {
    console.log(item.url, item.result.state);
    job.ack(item.recordId);
  }

  const page = await runtime.openPage({ url });
  try {
    console.log(await page.observe());
  } finally {
    await page.close();
  }
} finally {
  await runtime.close();
}
```

Reuse the runtime across calls to share the browser connection. Acknowledge each receipt after processing it. The [OpenCode v2 Code Mode guide](docs/OPENCODE-CODEMODE.md) shows how the optional adapter exposes `get`, `search`, `map` and `batch` in-process.

## Measured performance and limits

These results come from local fixtures on Linux with Bun 1.4.5. The CLI measurements include process startup. The SDK and compiler probes measure different parts of the pipeline.

| Probe                                      | Observation                                                                                                                                                                                                             |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [CLI vs. legacy](docs/AB-BENCHMARK.md)     | The new CLI read 10 static URLs in 108.953 ms and crawled 30 pages in 153.792 ms with zero browser launches. Legacy took 784.026 ms and 1268.640 ms respectively. Legacy was faster on all three single-page workloads. |
| [SDK crawl](docs/CRAWL-BENCH.md)           | 100 unique pages acknowledged in 219.73 ms at concurrency 16, or 455.10 pages/s.                                                                                                                                        |
| [Content compiler](docs/COMPILER-BENCH.md) | Both paths retained 18/18 required phrases. Defuddle removed 9/9 boilerplate phrases at 13.301 ms median. Streaming retained them at 0.477 ms median.                                                                   |
| [Native browser checks](docs/QUIRKS.md)    | 14/15 passed. Child-frame reads worked, but child-frame clicks failed on the fixture.                                                                                                                                   |

## Development

```sh
bun check
bun fmt --check
bun run deps:clean
bun test pw/test/ cli/test/
```

## Acknowledgements

[Obscura](https://github.com/h4ckf0r0day/obscura), [Bun](https://bun.sh/), [Playwright](https://playwright.dev/) and [Defuddle](https://github.com/kepano/defuddle) power the browser, runtime, automation and main-content extraction.

Clean-room design inspirations include OpenCode v2 `webfetch` for HTTP and streaming extraction, Crawl4AI for query-guided crawling, Crawlee for durable jobs, Scrapling for target matching, Katana for page-block detection and Firecrawl for bulk workflows. The [architecture plan](docs/ARCHITECTURE-PLAN.md) records the design background and proposed work.

## License

[MIT](LICENSE) © 2026 Hadi.
