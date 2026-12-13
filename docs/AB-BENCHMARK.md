# CLI benchmark against obscura-local

The new CLI completed the static batch **7.20×** faster and the crawl **8.25×** faster on this loopback fixture. Legacy had the lower median for every single-page workload. Both default article readers kept all three required phrases and removed all four boilerplate phrases.

## Single pages

Each sample is a fresh CLI process. Times are wall milliseconds, in execution order within each row.

| Document and command | CLI              | Three samples (ms)           | Median (ms) | Content checks        |
| -------------------- | ---------------- | ---------------------------- | ----------: | --------------------- |
| Article `get`        | New, Defuddle    | 327.450, 225.925, 231.612    |     231.612 | 3/3 kept, 4/4 removed |
| Article `get --full` | New, htmlparser2 | 81.827, 79.599, 82.550       |      81.827 | 3/3 kept, 0/4 removed |
| Article `get`        | Legacy           | 39.241, 36.164, 40.295       |      39.241 | 3/3 kept, 4/4 removed |
| SPA `get`            | New              | 1170.618, 993.785, 1030.907  |    1030.907 | Rendered count in 3/3 |
| SPA `get`            | Legacy           | 651.356, 600.659, 610.447    |     610.447 | Rendered count in 3/3 |
| Dense `get --js`     | New              | 1178.701, 1155.090, 1166.143 |    1166.143 | 1,000/1,000 labels    |
| Dense `get --js`     | Legacy           | 720.122, 720.579, 692.434    |     720.122 | 1,000/1,000 labels    |

The article has a header, navigation, sidebar and footer. `--full` intentionally retains these regions. The SPA starts with an empty main element. An inline `load` handler computes a sum and inserts “Today we counted 37 shorebirds” into the page. The complete phrase is absent from the source. The dense page contains 1,000 individually labelled list items. The probe checks the extracted Markdown on every trial.

## Bulk jobs

Each row is one foreground run at concurrency 4. Throughput uses unique successful pages divided by total wall seconds.

| Workload | CLI    | Wall (ms) | Unique successes | Pages/s |
| -------- | ------ | --------: | ---------------: | ------: |
| Batch    | New    |   108.953 |            10/10 |  91.783 |
| Batch    | Legacy |   784.026 |            10/10 |  12.755 |
| Crawl    | New    |   153.792 |            30/30 | 195.069 |
| Crawl    | Legacy |  1268.640 |            30/30 |  23.647 |

The batch reads the first ten report URLs from a file. The crawler starts at report zero, which links to all 29 other reports. Each of those links to three neighbors. The probe checks the URL set, success flags and a unique sentence in each report. For the legacy crawl it reads the manifest and saved Markdown after timing ends.

Both new bulk runs made **zero browser launches**. Every result reported `http-html`. For these two runs the probe points `OBSCURA_BIN` at a temporary executable that records any launch and fails the benchmark. Legacy uses its normal browser server. The CLIs also differ in extraction defaults and persistence. New bulk jobs use streaming extraction and SQLite receipts. Legacy batch requests main content, and legacy crawl writes page files, a manifest and an index.

## Reproduce

The recorded run used Bun 1.4.5 on Linux x86_64 under WSL2, with `bin/obx` at base revision `6014afa` and legacy `obx` at `d36e2b5`. The probe checks for Obscura 0.2.9 in `.bin/` and 0.2.6 in the legacy checkout. Both checkouts need their dependencies and engines installed. The optional argument defaults to `../obscura-local`.

```sh
bun pw/probes/ab-vs-legacy.ts ../obscura-local
pgrep -x obscura
pgrep -x obscura-worker
```

[The probe](../pw/probes/ab-vs-legacy.ts) serves prebuilt HTML on an ephemeral IPv4 loopback port. It runs each CLI with a fresh temporary home, working directory and state, `--json --allow-private-network`, and `--max-chars 0` for `get`. It rotates single-page variant order between trials. New crawl uses `--max-pages 30 --max-depth 2`. Legacy uses its equivalent `--limit 30 --depth 2 --wait` so the timer includes the whole job. Both process checks returned no matches after the run.

Timing starts immediately before spawn and ends after exit and draining both output streams. It includes startup, rendering where applicable, compilation, persistence and output. These measurements compare complete CLI workflows. They cannot isolate the effect of the Obscura version or predict performance over a remote network. See the [native engine probe](QUIRKS.md), [compiler measurements](COMPILER-BENCH.md) and [in-process crawl](CRAWL-BENCH.md) for narrower measurements.
