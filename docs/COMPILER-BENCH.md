# Phase 2 compiler benchmark

The local corpus passed on Linux with Bun 1.4.5. Defuddle stays enabled for main content by default. Use `onlyMainContent: false` or compiler mode `full` for the lower latency of the streaming path and to retain navigation and sidebars.

| Measurement                     | htmlparser2 stream | Defuddle + LinkeDOM |
| ------------------------------- | -----------------: | ------------------: |
| Required phrases preserved      |              18/18 |               18/18 |
| Boilerplate phrases removed     |                0/9 |                 9/9 |
| Metadata values matching labels |               6/49 |               49/49 |
| Median latency (ms)             |              0.477 |              13.301 |
| p95 latency (ms)                |              9.215 |             114.682 |
| Peak RSS increase (KiB)         |             42,148 |             103,824 |
| Observed fetch calls            |                  0 |                   0 |

## Reproduction and interpretation

Run `bun pw/probes/compiler-bench.ts` at the repository root. The probe starts a fresh Bun process for each gear. The first pass checks labels and warms the compiler. Ten more passes over the six documents give 60 timed compilations per gear, including Markdown lexing and rendering. The median averages samples 30 and 31. The nearest-rank p95 uses sample 57. RSS is the increase in Linux `/proc/self/status` `VmHWM` from before warmup through the last timed pass, including lazy imports. It measures process memory across the corpus. Latency and memory vary by host.

The fixtures cover a blog with ads and navigation, storage documentation with TypeScript and a table, a station dashboard with 350 linked stops, Indonesian and Japanese prose, a product with nested markup and JSON-LD, and a short opening-hours notice. Labels use literal passages in Markdown. Metadata checks compare eight expected values per document plus the product's JSON-LD. This measures preservation and removal on this corpus only.

The probe rejects required phrase losses, no improvement in boilerplate removal or metadata coverage, fetch attempts, main-content p95 above 250 ms, or peak RSS growth above 256 MiB. These latency and memory limits are local evaluation budgets. Compilation passes a parsed document to Defuddle with async extraction disabled and a rejecting fetch implementation. The probe also counts and rejects global fetch calls. Fixtures include external resource references and an inline script.

## Dependency resolution

The workspace pins htmlparser2 12.0.0, marked 18.4.1, Defuddle 0.19.13 and LinkeDOM 0.18.15. LinkeDOM declares htmlparser2 `^10.1.0`. A root override shares 12.0.0 across both paths. The root pins domutils 4.1.1 and dom-serializer 3.1.2 to keep both consumers on entities 8.1.0 within their declared ranges. Recheck parser compatibility with the compiler tests and this probe when upgrading.
