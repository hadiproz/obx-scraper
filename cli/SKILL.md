---
name: obx
description: Read pages locally, search the web, discover links, run resumable crawls, and capture pages with Bun and Obscura.
---

# obx

Run `bin/obx` from the repository or put its `bin` directory on `PATH`. Use Bun 1.4.5+ and run `obx doctor` to check the local setup. `obx engine install` installs the browser. Each command accepts `--help`.

```sh
obx get https://example.org --query 'opening hours' --json
obx get https://example.org --schema '{"heading":{"selector":"h1","required":true}}'
obx get https://example.org --redact-pii --save-baseline baseline.json
obx get https://example.org --redact-pii --diff baseline.json
obx search 'fruit harvest' --site example.org --top 5 --fetch auto --json
obx map example.org --limit 100 --include '/articles/' -o urls.txt
obx batch urls.txt --concurrency 8 --out-dir pages --json
obx crawl https://example.org --run-id articles --max-pages 30 --max-depth 2 --json
obx crawl articles --json
obx shot https://example.org --full-page -o page.png
obx shot https://example.org --pdf -o page.pdf
```

- `get` starts with HTTP and escalates to the local browser when needed. `--js` forces rendering. Use `--full` for the whole document, `--format text|markdown|html|rawHtml|json` to select a projection, and `-o file` for binary downloads. `--tables` and `--microdata` add structured fields. `--timeout` uses milliseconds.
- `search` tries keyless Exa, Firecrawl and TinyFish in order, then the same providers with configured keys, then DDG and configured SearXNG. `--engine` pins one provider. `--no-fallback` makes a single tier eligible. `--fetch never` is the default. `auto` reads hits with snippets shorter than `--min-snippet` (100 by default). `always` reads all selected hits locally. Repeat `--site` and `--exclude` for domain filters.
- `map` and `crawl` accept repeated `--include` and `--exclude` URL regular expressions. `batch -` reads one URL per line from stdin and preserves duplicates and order. `--out-dir` on batch or crawl writes each receipt as JSON. Crawl concurrency defaults to 16. Use the same `--state-path` on resume. Replayed receipts keep their `recordId`.
- Private destinations require `--allow-private-network`. Use it for local fixtures.
- Text previews default to 10,000 characters. On truncation the last line gives the full file path under `$XDG_STATE_HOME/obx/runs` (default `~/.local/state/obx/runs`) or `--out-dir`. `--max-chars 0` disables the preview cap. `-o` writes the full payload.
- `--json` emits a single envelope with `ok`, `version`, `command`, `data` and optional `error` and `warnings`. Read `data.content` for get, `data.results` for search, `data.urls` for map, and `data.items` for batch or crawl. Exit 0 means complete, 1 means runtime or all-items failure, 2 means invalid usage, and 3 means partial, mixed or low quality. `get --inspect` exposes available failed content and preserves the exit status.
