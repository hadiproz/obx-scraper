# obx-scraper

**A local-first web scraper, bulk crawler and multi-engine search toolkit for Bun.** Use `obx` in the terminal or embed `@obx/core` in a TypeScript application.

Scraping, rendering, extraction and crawl state run **100% locally**. `obx get` and OpenCode `tools.obx.get` use **Smart HTTP-first** by default. Static HTML and Markdown can be read without starting a browser. For documentation URLs, obx can also find Markdown through a `.md` sibling or `llms.txt`. Search queries go to external indexes or your configured SearXNG instance. Reading search results uses the same local scraper.

The TypeScript workspaces run on the Rust-based Bun 1.4.5+ runtime. `playwright-core` 1.66.0 drives Obscura v0.3.0, a Rust browser engine. No Node.js runtime or hosted scraping service is required.

## Quick start

Install [Bun](https://bun.sh/) 1.4.5 or newer. The commands below use a POSIX shell.

```sh
git clone https://github.com/hadiproz/obx-scraper.git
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
| `browse`   | `bin/obx browse open https://example.org`                        | Warm interactive Obscura session                 |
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
bin/obx get https://example.org --http --format text
bin/obx get https://example.org --schema '{"heading":{"selector":"h1","required":true}}' --json
bin/obx crawl docs --json
```

`get`, `batch`, `crawl`, and `map` start with HTTP by default. A `429` with a valid `Retry-After` sets a runtime host cooldown. The HTTP scraper retries once within the deadline on the original origin, otherwise returning `RATE_LIMITED`. A `403`, `429` without a valid delay, or `503` triggers full Obscura stealth (`--stealth --platform windows`) even with an empty response. Cloudflare and Vercel challenges, bot-block pages and thin JavaScript shells also trigger browser fallback for normal content reads. `404`, `410`, and `500` stay on HTTP.

For delayed content, `get --wait-until networkidle` selects the browser and waits within `--timeout`. Other modes are `load` (browser default), `domcontentloaded`, and `commit`. The SDK option is `waitUntil`. Map and crawl support `maxSitemapBytes` (50 MiB by default) for decoded sitemap files.

On a fresh, unproxied browser page, SDK `headers` supports `Accept`, `Accept-Language`, and non-sensitive `X-` headers for the initial document only. The runtime fetches that document through Bun and renders it in the browser. Redirects and subresources receive no overrides. Unsupported headers and combinations with managed identities, storage, supplied browsers or pages, proxies, or robots enforcement are rejected.

Use `--js` (`js: true`) to go straight to the browser or `--http` (`http: true`) for strict HTTP-only reads with no browser fallback. Combining them is a usage error. `js: false` keeps automatic fallback. On a non-root path, a browser `403` or bot block triggers one origin-root warm-up and retry unless disabled with `--no-warmup` (`warmup: false`).

The last command resumes the `docs` run from the table. Use the same state directory when resuming. The default database is `~/.local/state/obx/state.sqlite`. Set `XDG_STATE_HOME` to change the parent directory or `--state-path` to select a database.

Cancelled crawls and crawls with pending work are exempt from the 20-run history limit. Resume within seven days of the last update. A crash can leave a run marked as running; those runs expire after one day without updates.

### Android browser profile

Use `--platform android` with `get --js`, `batch --js`, `shot`, `browse open`, or `browse act` when the first step is `open`. Android requires stealth mode (enabled by default). The platform flag alone keeps HTTP-first reads. `crawl` and `map` do not expose it. Start a separate browse session to change profiles.

```sh
bin/obx get https://example.org --js --platform android
bin/obx batch urls.txt --js --platform android
bin/obx shot https://example.org --platform android -o phone.png
bin/obx browse open https://example.org --session phone --platform android
bin/obx browse shot --session phone --annotate -o controls.png
bin/obx browse close --session phone
```

Omit both dimensions to keep the native viewport, including for saved phone identities. `shot` no longer forces 1280×720. With `width=device-width`, Android uses 412×839 CSS pixels at device pixel ratio (DPR) 2.625. A custom Android viewport requires both `--width` and `--height` and resets DPR to 1.

In a touch-capable session (e.g. `--platform android`), use `obx browse tap <target> [--timeout ms]` for one native touch on a visible, enabled main-frame control. Supply a snapshot ref or CSS selector, for example `obx browse tap '#save' --session phone --json` or `obx browse act '[{"kind":"tap","target":"@e1"}]' --session phone`. Non-touch desktop profiles return `TOUCH_UNSUPPORTED`. `tap` rejects covered targets, child frames and shadow refs, and has no force, healing or mouse fallback. `click` still uses the mouse and `scroll` uses the wheel. After `ACTION_UNCERTAIN`, inspect the page before issuing another action.

In the SDK, set `platform: "android"` on `createRuntime` and `js: true` on the scrape request. The `maxAgeMs` cache separates results by platform, effective stealth setting and explicit fingerprint seed. Use separate batch run IDs for different profiles.

### Interactive browser (`obx browse`)

`obx browse` runs a persistent, warm Obscura session over a local Unix socket (`/tmp/obx/sessions/`, `0700`/`0600`, 300s default auto-idle shutdown). `snapshot` produces zero-DOM-mutation revisioned ARIA trees with deterministic `@eN` refs, link `/url:` targets, `--delta`/`--since`, `--find`/`--depth`/`--max-refs`, and opt-in `--shadow open`. `click` auto-recovers from sticky/overlay interception (or pass `--force`), `click`/`fill` self-heal drifted selectors via SQLite fingerprints (`--no-heal` disables), `type`/`check`/`uncheck`/`select --by-label` and verified 4-direction `scroll` handle interactive flows, `tabs` uses stable `t1`/`t2` IDs alongside `back`/`forward`/`reload`, `recon` filters before limiting with `--view`/`--since`/`--type`/`--status`/`--clear`, `shot --annotate` draws out-of-browser `@eN` badges with 0 DOM mutations, `state save` writes atomically (`0600`, rejecting symlinks) with offline `state info`, `read` supports `--content-selector`/`--schema`/`--diff`/`--save-baseline`/`--strip-data-uri`/`--sanitize off|mark|strip`, and `act` replays compound JSON/`@recipe.json`/stdin batches (with `--read-only` rejecting mutating steps up front with exit `2`).

`browse act --dry-run` validates the entire recipe offline and prints step kinds only. `browse open --no-warmup` skips the single origin visit and retry for blocked non-root paths. Unscoped snapshots include up to six accessible child frames, two levels deep. Child refs are read-only: input and `shot --ref` return `CHILD_FRAME_ACTION_UNSUPPORTED`. Refresh the snapshot after changes; retired IDs are never reassigned within a session. An `ACTION_UNCERTAIN` click is never automatically repeated.

```sh
bin/obx browse open https://example.org --state auth.json
bin/obx browse snapshot --interactive
bin/obx browse click @e1 && bin/obx browse read --query 'pricing' --redact-pii
bin/obx browse tabs new https://example.org/docs && bin/obx browse tabs list
bin/obx browse recon --limit 50 --json
bin/obx browse shot --full-page -o page.png
bin/obx browse state save auth.json
bin/obx browse act @recipe.json --read-only --json
bin/obx browse close
```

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

These Linux fixture results use Bun 1.4.5. The native browser row records the 2026-12-13 Obscura v0.2.9 baseline. See [desktop v0.3.0 verification](docs/QUIRKS.md#2026-12-29-desktop-obscura-v030) for the current engine and its remaining child-frame input limitation.

| Probe                                      | Observation                                                                                                                                                                |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [SDK crawl](docs/CRAWL-BENCH.md)           | 100 unique pages acknowledged in 219.73 ms at concurrency 16 (455.10 pages/s) with zero browser launches.                                                                  |
| [Content compiler](docs/COMPILER-BENCH.md) | Both paths retained 18/18 required phrases. Defuddle removed 9/9 boilerplate phrases (49/49 metadata) at 13.301 ms median; streaming `htmlparser2` ran at 0.477 ms median. |
| [Native browser checks](docs/QUIRKS.md)    | 14/15 Playwright native checks passed (~58 ms engine spawn-to-ready). Child-frame reads and `ariaSnapshot` work; child-frame clicks remain gated.                          |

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
