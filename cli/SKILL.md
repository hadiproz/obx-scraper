---
name: obx
description: Read pages locally, search the web, discover links, run resumable crawls, and capture pages with Bun and Obscura.
---

# obx

Run `bin/obx` from the repository or put its `bin` directory on `PATH`. Use Bun 1.4.5+ and run `obx doctor` to check the local setup. `obx engine install` installs the browser. Each command accepts `--help`.

```sh
obx get https://example.org --query 'opening hours' --json
obx get https://example.org --js --platform android
obx shot https://example.org --platform android -o phone.png
obx browse act '[{"kind":"open","url":"https://example.org"},{"kind":"snapshot"}]' --platform android --session phone
obx browse close --session phone
obx get https://example.org --schema '{"heading":{"selector":"h1","required":true}}'
obx get https://example.org --redact-pii --save-baseline baseline.json
obx get https://example.org --redact-pii --diff baseline.json
obx search 'fruit harvest' --site example.org --top 5 --fetch auto --json
obx map example.org --limit 100 --include '/articles/' -o urls.txt
obx batch urls.txt --concurrency 8 --out-dir pages --json
obx batch https://example.org/a https://example.org/b --run-id articles --run-timeout 60000 --js --ndjson
cat urls.txt | obx batch --ndjson --out-dir pages
obx get https://example.org -o page.json --json
obx crawl https://example.org --run-id articles --max-pages 30 --max-depth 2 --json
obx crawl articles --json
obx shot https://example.org --full-page -o page.png
obx shot https://example.org --pdf -o page.pdf
obx browse open https://example.org --state auth.json
obx browse snapshot --interactive
obx browse click @e1 && obx browse read --query 'opening hours' --redact-pii
obx browse recon --limit 50 --json
obx browse tabs new https://example.org/docs && obx browse tabs switch 0
obx browse shot --ref @e1 -o button.png
obx browse state save auth.json
obx browse act @recipe.json --read-only --json
obx browse close
```

- `get` and `tools.obx.get` default to Smart HTTP-first. Normal reads switch to full Obscura stealth (`--stealth --platform windows`) on `403`, `429` without a valid `Retry-After`, `503`, Cloudflare or Vercel challenges, bot blocks, or thin JavaScript shells. `404`, `410`, and `500` stay on HTTP. Browser visits to non-root paths that get `403` or a bot block retry once after an origin-root warm-up; `--no-warmup` (`warmup: false`) disables it.
- `get --wait-until networkidle` waits for delayed browser content within `--timeout`. Other modes: `load`, `domcontentloaded`, `commit`. A valid HTTP `429 Retry-After` allows one same-origin retry within budget.
- For `get`, `batch`, `crawl`, and `map`, `--js` skips HTTP and `--http` forces strict HTTP-only reads without browser fallback. Combining them exits `2`. For OpenCode reads, use `js: true` or `http: true` respectively. `js: false` retains automatic fallback.
- Use `--full` for the whole document, `--content-selector CSS` for scoped extraction, `--strip-data-uri` to omit huge inline `data:image/...` payloads before byte budgeting (conflicts with `--format rawHtml`, exit `2`), `--sanitize off|mark|strip` for detached untrusted-text sanitization, `--format text|markdown|html|rawHtml|json` to select a projection, and `-o file` for binary downloads. `--tables` and `--microdata` add structured fields. `--timeout` uses milliseconds.
- `browse` (`obx browse <cmd>`) drives a warm Obscura session over a local Unix socket (`/tmp/obx/sessions/`, default `--session default`, `--idle-timeout 300`). Commands: `open <url> [--state PATH]`, `back`/`forward`/`reload`, `close [--all]`, `sessions`, `tabs [list|new [url]|switch <idx|tN>|close [idx|tN]]`, `snapshot [--scope CSS] [--interactive] [--delta] [--since REV] [--find Q] [--depth N] [--max-refs N] [--shadow open|none]`, `read [--query Q] [--full] [--content-selector CSS] [--schema JSON] [--diff BASELINE] [--save-baseline PATH] [--redact-pii] [--strip-data-uri] [--sanitize off|mark|strip] [--format ...]`, `recon [--limit N] [--view all|network|console|errors] [--since SEQ] [--type TYPE] [--status CODE|4xx|5xx] [--clear]`, `shot [-o PATH] [--full-page] [--annotate] [--ref @eN | --selector CSS] [--pdf]`, `state save <path> | state info <path>`, `click [--force]`/`fill`/`type [--delay N]`/`check`/`uncheck`/`press`/`select [--by-label]`/`hover`/`scroll [down|up|left|right] [--amount N] [--target T]`/`wait`/`eval`, and `act <JSON|@recipe.json|-> [--read-only] [--dry-run]`. `snapshot` and `shot --annotate` never mutate the DOM (`MutationObserver` = 0); `click`/`fill` self-heal drifted selectors via SQLite hints by default (`--no-heal` disables); `--read-only` rejects mutating steps up front with exit `2`.
- `search` tries keyless Exa, Firecrawl and TinyFish in order, then the same providers with configured keys, then DDG and configured SearXNG. `--engine` pins one provider. `--no-fallback` makes a single tier eligible. `--fetch never` is the default. `auto` reads hits with snippets shorter than `--min-snippet` (100 by default). `always` reads all selected hits locally. Repeat `--site` and `--exclude` for domain filters.
- `map` and `crawl` accept repeated `--include` and `--exclude` URL regular expressions. Crawl concurrency defaults to 16. Use the same `--state-path` on resume. Replayed receipts keep their `recordId`.
- `batch` accepts one or more explicit `http://` or `https://` URLs, one filename, or `-` for stdin. With no positional arguments it reads piped stdin; with a terminal it fails immediately. Bare non-URL tokens (including `example.com`) are filenames, not URLs. File and stdin input use one URL per line: blank lines and full-line `#` comments are ignored after trimming whitespace; URL `#fragment` suffixes are preserved. Duplicates and input order are preserved.
- `batch` supports `--js`, `--http`, `--no-warmup`, `--full`, `--only-main`, `--format markdown|text|html|rawHtml|json`, `--query`, `--redact-pii` and the browser options shown by `batch --help`. `--full` and `--only-main` are mutually exclusive. `--run-id` names a durable batch; repeat the same inputs/options and state path to replay unacknowledged receipts. Both `batch` and `crawl` accept `--run-timeout` (milliseconds for the entire run), `--timeout` (milliseconds per operation), `--concurrency`, and `--state-path`.
- `--out-dir dir` on `batch` or `crawl` writes each full page JSON to `dir/<recordId>.json`. The default stdout is a compact manifest `{ runId, status, outDir, items }`; each item contains `index` (batch) or `depth` (crawl), `url`, `state`, `recordId`, `file`, and optional `title`/`errors`. Full page `content` is never duplicated in the manifest. With `--json`, this manifest is in the envelope's `data` field.
- `--ndjson` on `batch` or `crawl` streams one `{ type: "item", runId, ...page }` per line (compact manifest items with `--out-dir`), then `{ type: "summary", ok, runId, status, exit, error? }`. `status` is the run status object, including `status.status` and `status.counts`. NDJSON takes precedence over `--json`; `-o events.ndjson` streams to that file instead of stdout. Batch acknowledges each receipt only after its event and optional page file have been written.
- `browse act --dry-run` checks a recipe offline and reports step kinds only. `browse open --no-warmup` skips the origin visit and retry on blocked non-root paths. Unscoped snapshots include up to six child frames at depth two or less. Child refs have `frameUrl`, `frameIndex` and `readOnly: true`; input and `shot --ref` are blocked. Check the page before acting again after `ACTION_UNCERTAIN`.
- Use `--platform android` on `get --js`, `batch --js`, `shot`, `browse open`, or `browse act` starting with `open`. Android requires stealth (default on). Use a fresh session to change platforms. Launch flags on other recipes fail even with `--dry-run`. `crawl` and `map` do not expose `--platform`.
- Leave `shot` dimensions unset to preserve the native phone viewport (412×839 CSS pixels at DPR 2.625 on device-width pages). No 1280×720 override is applied. With `--platform android`, supply both `--width` and `--height` for a custom viewport; this sets DPR to 1.
- In a touch-capable session such as `--platform android`, use `obx browse tap <target> [--timeout ms]` with a main-frame `@eN` ref or CSS selector, or `obx browse act '[{"kind":"tap","target":"@e1"}]' --session phone`. Non-touch desktop profiles return `TOUCH_UNSUPPORTED`. Taps reject covered, disabled, child-frame and shadow targets. `--read-only` blocks taps. Never automatically repeat an `ACTION_UNCERTAIN` tap or substitute a mouse click.
- Private destinations require `--allow-private-network`. Use it for local fixtures.
- Text previews default to 10,000 characters. On truncation the last line gives the full file path under `/tmp/obx/runs` (OS tmpdir, overridable via `OBX_RUN_DIR` or `--out-dir` for get). `--max-chars 0` disables the preview cap. Compact manifests are not truncated. `-o` writes the full active serialization: human text by default, the complete JSON envelope with `--json`, or events with `--ndjson`, without also printing it to stdout. Binary `get -o file` and `shot -o file` always write raw bytes; `--json` emits their metadata to stdout instead.
- `--json` emits a single envelope with `ok`, `version`, `command`, `data` and optional `error` and `warnings`. Read `data.content` for get, `data.results` for search, `data.urls` for map, and `data.items` for batch or crawl (compact items when `--out-dir` is set). Read `data.status.status` for the run state and `data.status.counts` for `{ total, pending, ok, partial, failed }`; crawl totals can include discovered pending URLs beyond the page cap. Exit 0 means complete, 1 means runtime or all-items failure, 2 means invalid usage, and 3 means partial, mixed or low quality. `get --inspect` exposes available failed content and preserves the exit status.
