# Local crawl benchmark

Run `bun pw/probes/crawl-bench.ts` from the workspace root on Linux.

| Metric                               |   Recorded run |
| ------------------------------------ | -------------: |
| Unique successful pages acknowledged |            100 |
| Wall time                            |      219.73 ms |
| Throughput                           | 455.10 pages/s |
| Browser spawns                       |              0 |
| Peak RSS increase                    |     39,084 KiB |

This single run used Bun 1.4.5 on Linux. A loopback `Bun.serve` fixture served 100 interlinked field reports with headings, paragraphs, tables, and navigation. The first report linked to the other 99. Each remaining report linked to eight neighbors.

The timer starts before `runtime.crawl()` with `maxPages: 100`, `concurrency: 16`, and `onlyMainContent: false`. It includes sitemap checks, file-backed SQLite setup, HTML streaming, link discovery, receipt commits, and acknowledgements. It stops when iteration finishes. The probe checks every page for successful streaming extraction and rejects duplicates or browser spawns.

Peak RSS increase is the change in Linux `VmHWM` from `/proc/self/status` over the timed interval. The server and crawler share one process. Fixture generation runs before the baseline measurement. The probe removes its temporary state directory on exit.
