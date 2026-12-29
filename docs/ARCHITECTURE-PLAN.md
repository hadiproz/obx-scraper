# obx-scraper — Architecture & Execution Plan (Greenfield v2 — Revised)

**Status:** REVISED PER OWNER FEEDBACK (2026-12-13)  
**Repository:** `~/obx-scraper` (public-ready, zero-binary, pure-Bun GitHub repo)

**Legacy Reference (read-only baseline):** `~/obscura-local` (kept intact for daily use and A/B benchmarking)

**Orchestration Model:** Antigravity (Orchestrator, Architect & Auditor) + OpenCode `xingchi-codex/gpt-6.3-astra#medium` (Implementation Worker)

---

## 1. Mission & Product Positioning

Build **`obx-scraper`** (CLI command: `obx`, core SDK: `@obx/core` in `pw/`, optional OpenCode Code Mode plugin adapter): **the strongest 100% local-first, anti-detect web scraper, bulk crawler, and multi-engine search toolkit** for local users and AI coding agents.

### Hard Design Principles

1. **100% Local Scraping — Online Radius Strictly Limited to Search:** Scraping, crawling, extraction, stealth, and anti-bot bypass run **100% locally** (no cloud scrape fallback, no `firecrawl_scrape`, no `firecrawl-local` binary). Online MCP services are used **only for web search** (where a massive search index is unavoidable): Exa MCP, Firecrawl MCP (`firecrawl_search`), and TinyFish MCP — exhausting all free keyless tiers before touching paid keys (`EXA_API_KEY`, `FIRECRAWL_API_KEY`, `TINYFISH_API_KEY`).
2. **100% Pure Bun (Zero Node.js Runtime):**
   - Built exclusively for **Bun `1.4.5+`** (Rust core, SQLite `3.54.1` built-in, native TypeScript, `bun check`, `bun fmt`, `Bun.spawn`, `Bun.file`/`Bun.write`, `Bun.CryptoHasher`, `HTMLRewriter`).
   - Verify `playwright-core@1.66.0` runs natively on Bun with zero Node.js dependency or `node` fallback scripts.
   - Strict dependency hygiene using native Bun tools: exact pinning (`bun add --exact`), `bun why` audits, `bun dedupe`, and `bun prune` (`bun run deps:clean`) to keep `node_modules` tiny and duplicate-free.
3. **Zero-Binary GitHub Repository:** Never commit `obscura` or `obscura-worker` binaries. Users run `bun install && bun run setup` (or `obx engine install`) to download pinned official releases from `h4ckf0r0day/obscura` with mandatory `SHA256SUMS` verification (using `Bun.CryptoHasher`).
4. **Radical Clean Architecture (Greenfield, Zero Legacy Drag):** No `dom-indexer.mjs`, no `data-obscura-idx` DOM mutations, no pre-computed button coordinate maps, no dual quality pipelines, no legacy facade aliases, no JSON queue sidecars.
5. **First-Class OpenCode v2 Code Mode Integration:** Design `@obx/core` so `~/.config/opencode/plugins/obx-get.ts` can evolve from a per-call `spawn("obx")` wrapper into an **in-process, zero-spawn, structured-output Code Mode plugin** sharing one runtime & CDP lease across parallel `Promise.allSettled` calls.
6. **Inherit Battle-Tested Edge Cases, Not Legacy Code:** Port the empirical knowledge and test bar from `~/obscura-local` (`QUIRKS.md`, fixture server, adversarial hardening cases, MCP SSE parser, CLI contract T1–T15) so greenfield never regresses on hard-won fixes.

---

## 2. Verified Upstream Landscape (as of 2026-12-13)

### 2.1 Core Engine & Driver

**Desktop update (2026-12-29):** The installer now pins Obscura `v0.3.0` with `playwright-core@1.66.0`. Child-frame reads work; input remains disabled after the [native click check](QUIRKS.md#2026-12-29-desktop-obscura-v030) failed. The table records the original 2026-12-13 targets and upstream claims.

| Component             | Legacy (`obscura-local`) | Target (`obx-scraper`) | Key Verified Changes                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------- | ------------------------ | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun`                 | `1.x`                    | **`1.4.5+`**           | Rust core rewrite (>535k LOC), 35–48% lower RAM, ~5x lower idle CPU, built-in SQLite `3.54.1`, `bun dedupe`, `bun prune`, `bun why`, `bun fmt`, `bun check`, `bun test --parallel`, `HTMLRewriter`.                                                                                                                                                                                                                                                |
| `h4ckf0r0day/obscura` | `v0.2.6`                 | **`v0.2.9`**           | **Iframe/child-frame locators & mouse input FIXED** (`v0.2.7` #1479/#1498/#1502, `v0.2.9` #1842/#1850); native fast-path `innerText` + layout/V8 heap reuse (`v0.2.9`); named `--identity`, `--fingerprint-seed`, `--stealth --platform windows\|macos\|linux\|host`; matching Client Hints (`v0.2.8`); `--storage-dir` on `fetch`/`serve`; `networkAlmostIdle`; `Browser.close` clean reply; opt-in Linux `webgl-preview`; official `SHA256SUMS`. |
| `playwright-core`     | `1.63.0`                 | **`1.66.0`**           | Latest stable CDP driver; verified 100% pure-Bun execution in Phase 0.                                                                                                                                                                                                                                                                                                                                                                             |

### 2.2 Inspiration Verdicts (Pure Local Leverage)

| Source                                           | Current Version                               | Architectural Disposition in `obx-scraper`                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------ | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Browser-Use**                                  | `1.0.12`                                      | **RETIRE 0.x mechanism.** Upstream deleted 80% of its codebase (DOM serializer & coordinate/index action schema). Scrapers do NOT need button-position awareness during observation. Replace with zero-mutation scoped `ariaSnapshot` + `getByRole`/`getByLabel`/CSS + just-in-time action resolution.                                                                   |
| **OpenCode v2 `webfetch`**                       | local ref (`opencode-v2`)                     | **ADOPT 4 core HTTP/streaming gems:** (1) `Accept: text/markdown;q=1.0, ...` content negotiation; (2) `cf-mitigated: challenge` (HTTP 403) detection; (3) manual redirect loop (`redirect: "manual"`, max 10 hops, reject `user:pass@`, per-hop SSRF/private-IP check); (4) bounded streaming body collector + zero-DOM streaming `htmlparser2` HTML→Markdown converter. |
| **Defuddle**                                     | `0.19.13` (MIT)                               | **BENCHMARK & ADOPT** as main-content/article HTML→Markdown & schema.org metadata compiler (with LinkeDOM, `useAsync: false`, zero egress verified), paired with streaming `htmlparser2` for bulk/full-page fast path.                                                                                                                                                   |
| **Katana**                                       | `v1.9.0`                                      | **ADOPT** traffic-based endpoint classifier (`rest\|graphql\|soap\|xhr`), bounded Acorn AST static JS endpoint recon, **bot-protection block detector** (#2016 — triggers local stealth escalation / identity/platform hints), cross-origin redirect header stripping (#1969), and lazy-load `--max-scroll-steps`.                                                       |
| **Scrapling**                                    | `v0.5.3`                                      | **ADOPT** persistent SQLite element-fingerprint healing (strict, verified targets only; never permissive blind clicks), sitemap XML hardening (bare `&`, leading whitespace), and non-blocking route `fallback()` pattern for ad/tracker filtering.                                                                                                                      |
| **Crawl4AI**                                     | `v0.9.6`                                      | **ADOPT** BM25 frontier prioritization for query-guided crawling + single-pass metrics.                                                                                                                                                                                                                                                                                  |
| **Crawlee**                                      | `v4.0.0` (STABLE)                             | **ADOPT** durable request lifecycle (`pending → leased → materialized → committed → acknowledged`) in `bun:sqlite` WAL + `extractMicrodata` (schema.org).                                                                                                                                                                                                                |
| **Firecrawl (Local Patterns & Search MCP ONLY)** | `mcp.firecrawl.dev/v2/mcp` + clean-room ideas | **NO cloud scraping / NO `firecrawl-local` binary / NO AGPL code.** Use hosted Firecrawl MCP **strictly for `firecrawl_search`** (keyless → `FIRECRAWL_API_KEY`) inside `obx search` alongside Exa & TinyFish. Clean-room adopt high-concurrency HTTP-first bulk crawl architecture + LLM-free local formats (`highlights`, `redactPII`, `changeTracking`).              |

---

## 3. Target Repository Layout (`~/obx-scraper`)

```text
obx-scraper/
├── package.json                  # Bun workspaces: ["pw", "cli"], scripts: setup/check/fmt/deps:clean/test
├── bun.lock                      # Single deduped root lockfile
├── .gitignore                    # Zero binaries, zero state/secrets
├── README.md                     # Public docs, quick start, CLI & SDK guide
├── LICENSE                       # MIT (or owner's choice)
├── bin/
│   └── obx                       # Thin pure-Bun CLI wrapper
├── scripts/
│   └── install-obscura.ts        # Pinned GitHub Release downloader + Bun.CryptoHasher SHA256SUMS verifier
├── pw/                           # @obx/core — Pure-Bun Playwright-over-Obscura SDK
│   ├── package.json              # playwright-core@1.66.0 + minimal audited deps (zero bloat)
│   ├── src/
│   │   ├── index.ts              # Public facade: createRuntime(), compileHtml()
│   │   ├── runtime/              # runtime.ts, request.ts, result.ts, deadline.ts, lease.ts
│   │   ├── acquire/              # http.ts, browser.ts, source.ts, network-policy.ts, bot-block.ts, media.ts
│   │   ├── engine/               # binary.ts, process.ts, connection.ts, actions.ts, capture.ts, semantics.ts
│   │   ├── content/              # compiler.ts, html-stream.ts, defuddle.ts, quality.ts, bm25.ts, projections.ts, structured.ts, diff.ts
│   │   ├── targets/              # observe.ts, resolve.ts, fingerprint.ts
│   │   ├── discovery/            # links.ts, sitemaps.ts, search.ts, endpoints.ts
│   │   ├── jobs/                 # batch.ts, crawl.ts, frontier.ts, commit.ts
│   │   └── state/                # database.ts, cache.ts, hints.ts, receipts.ts
│   ├── test/                     # Unit, fixture-server, actions, suite, hardening, native-probe
│   └── probes/                   # Characterization & A/B benchmark scripts
├── cli/                          # @obx/cli — `obx` command-line interface
│   ├── package.json
│   ├── SKILL.md                  # Agent-ready CLI guide
│   ├── src/
│   │   ├── main.ts               # Lazy dispatcher (<50ms help/version)
│   │   ├── commands/             # get, crawl, search, map, batch, shot, engine, identity, doctor
│   │   └── lib/                  # out.ts, present.ts, artifacts.ts, config.ts
│   └── test/                     # End-to-end CLI tests (T1–T15+ contract)
└── docs/
    ├── ARCHITECTURE-PLAN.md      # This plan
    ├── QUIRKS.md                 # Obscura v0.3.0 verification and historical baseline
    ├── SEARCH-ENGINES.md         # Max-Free-First search chain & provider specs
    └── OPENCODE-CODEMODE.md      # Design spec for upgrading ~/.config/opencode/plugins/obx-get.ts
```

---

## 4. Core Architecture Deep Dive

### 4.1 Single Operation State Machine (`pw` owns everything, CLI only parses & presents)

```text
validate -> admit global budget -> acquire (HTTP fast-path -> Obscura v0.3.0 stealth escalation)
         -> execute requested actions (at-most-once) -> capture bounded source
         -> compile (streaming htmlparser2 OR Defuddle main-content)
         -> adjudicate quality -> bounded read-only recovery if eligible
         -> project/transform (markdown, highlights, schema JSON, microdata, diff, redactPII, endpoints)
         -> commit receipt/artifacts -> present
```

- **One global `timeout` budget** (default 30s) per operation; no timeout replenishment on retries.
- **Typed outcome contract (`ok | partial | failed`)** across every consumer (`get`, `batch`, `crawl`, `search --fetch`, `openPage`, and OpenCode Code Mode plugin).
- **Exit codes (CLI):** `0` complete success, `1` transport/runtime/all-items failure, `2` usage/validation error, `3` partial/quality failure or mixed batch. `--inspect` shows failed/partial payload without faking exit 0.

### 4.2 High-Speed Local Bulk Scraper & Maximum Built-in Bypass Leverage

- **Gear 1 — HTTP-First Concurrent Pool (default for `get`, `batch`, `crawl`, `map`):**
  - High-concurrency Bun `fetch` pool (configurable, e.g. 16–32 concurrent HTTP workers with per-host pacing).
  - Sends `Accept: text/markdown;q=1.0, text/x-markdown;q=0.9, text/plain;q=0.8, text/html;q=0.7, */*;q=0.1`.
  - Manual redirect loop (`max 10`, rejects `user:pass@`, per-hop SSRF/private-IP guard unless `--allow-private-network`, strips custom headers on cross-origin redirect).
  - Streaming bounded body reader (hard byte cap, immediate abort on overflow).
  - Zero-DOM streaming `htmlparser2` / `HTMLRewriter` for link extraction and fast full-page Markdown conversion → **zero browser spawn for static sites**.
- **Gear 2 — Obscura v0.3.0 desktop browser:**
  - Triggered automatically when HTTP hits `cf-mitigated: challenge` (HTTP 403), Katana-style bot-block signatures, JS thin-shell heuristics (large HTML with tiny text density), or explicit browser actions/screenshots/PDF.
  - Shares **one lazily-spawned Obscura CDP connection per runtime** (zero per-URL process spawn).
  - Uses single-worker `serve` and waits for `load` by default. Desktop options include:
    - `--stealth --platform windows|macos|linux|host` (aligned TLS, UA, Client Hints, navigator, CDP metadata)
    - `--identity <name>` (persistent proxy + browser settings + storage dir)
    - `obx --fingerprint-seed <seed>` (forwarded via `OBSCURA_FINGERPRINT_SEED` for `serve`)
    - `--storage-dir` (persistent cookies & copy-on-write localStorage)
    - Opt-in `webgl-preview` binary variant (Linux x86-64) selectable via `obx engine install --variant webgl-preview`
    - Optional ad/tracker blocking via non-blocking route `fallback()` (Scrapling `playwright-blocker` pattern) to speed up heavy JS pages without breaking route handlers.

### 4.3 Two-Gear Content Compiler

- **Fast Streaming Path (`htmlparser2`, inspired by OpenCode v2 `html-markdown.ts`):** O(N) streaming, zero DOM allocation, 10k depth guard, UTF-8 byte-safe cap — ideal for bulk static crawls and full-document mode.
- **Main-Content / Article Path (`Defuddle 0.19.13` + `LinkeDOM`):** Benchmarked in Phase 2 against fixture corpus (precision/recall, metadata coverage, RSS & p95 latency) with `useAsync: false` and verified zero egress.
- **Shared GFM Block Model (`marked` lexer):** Powers BM25 `highlights` (multilingual/CJK-safe, complete code fences & table rows with headers), `redactPII`, and `changeTracking` diffs.

### 4.4 Semantic Targets & Strict Action Execution (Post-Browser-Use Paradigm)

- **Zero DOM mutation:** No `data-obscura-idx` or `data-obscura-heal` attributes injected into target pages (preserves stealth!).
- **Observation (`observe`):** Scoped `ariaSnapshot` (main frame + child frames verified in Phase 0) returning compact YAML + ephemeral target recipes (invalidated on navigation/epoch change).
- **Strict Healing:** On primary selector failure, look up verified fingerprint in `bun:sqlite` (scoped by exact origin + route + action kind + identity partition), re-verify uniqueness & visibility before dispatch. Never store secrets/filled values.
- **At-Most-Once Mutating Actions:** Once a mutating dispatch may have fired, never auto-retry or try alternate healed targets; emit `ACTION_UNCERTAIN` with explicit receipt.

### 4.5 Durable SQLite State (`bun:sqlite` WAL)

- Default location: `$XDG_STATE_HOME/obx/state.sqlite` (owner-only `0700` dir / `0600` file, `WAL`, `synchronous=FULL`, short sync transactions — never `await` inside a transaction).
- Stores: crawl/batch frontier (`pending → leased → materialized → committed → acknowledged`), stable result receipts (crash-safe resume), verified target fingerprints (30-day TTL, 1,000-entry cap), and opt-in freshness cache.

### 4.6 Multi-Engine Search (`obx search`) — Max-Free-First Chain (Online Radius = Search Only)

Locked default fallback chain (exhaust all free keyless MCP tiers before touching paid API keys):

```text
1. Exa MCP (keyless)          -> https://mcp.exa.ai/mcp (web_search_exa)
2. Firecrawl MCP (keyless)    -> https://mcp.firecrawl.dev/v2/mcp (firecrawl_search)
3. TinyFish MCP (keyless)     -> https://agent.tinyfish.ai/mcp (search)
4. Exa MCP (keyed)            -> retry with EXA_API_KEY
5. Firecrawl MCP (keyed)      -> retry with FIRECRAWL_API_KEY
6. TinyFish MCP (keyed)       -> retry with TINYFISH_API_KEY
7. DuckDuckGo (local)         -> zero-key fallback
8. SearXNG (local/configured) -> when SEARXNG_URL is set
```

- `--engine <exa|firecrawl|tinyfish|ddg|searxng>` pins a provider (keyless → keyed within that provider, no cross-engine fallback).
- `--no-fallback` stops after the first level.
- Shared Unicode/CJK BM25 reranker + `--fetch never|auto|always` calling the 100% local `pw` operation core.

### 4.7 OpenCode v2 Code Mode Evolution (`~/.config/opencode/plugins/obx-get.ts`)

Based on direct inspection of `opencode-v2` (`packages/core/src/codemode/tool.ts` & `instructions.ts`) and `~/.config/opencode/plugins/obx-get.ts`:

**Current limitations of `obx-get.ts`:**

- Spawns a brand new OS process (`node:child_process.spawn("obx", ...)`) per call — parallel `Promise.allSettled` in Code Mode spawns N Bun processes and up to N Obscura servers.
- Returns unstructured text `{ content }` only — agents in Code Mode JS scripts cannot programmatically filter structured fields (`links`, `metadata`, `highlights`, `json`, `status`).
- Exposes only `tools.obx.get` without `codemode: { pinned: true, idempotent: true }`.

**Target upgrade powered by `@obx/core` (Phase 4/5):**

1. **In-Process Zero-Spawn Runtime:** Since OpenCode v2 runs on Bun, the plugin imports `@obx/core` directly in-process with **one lazy shared `createRuntime()`** (1 HTTP pool + 1 shared Obscura CDP lease, automatic idle cleanup) — zero `spawn("obx")`, zero `node:child_process`.
2. **Structured `output` + `content` for Code Mode JS Composition:**
   - Every `tools.obx.*` call returns both typed `output` (for JS chaining/filtering inside persistent Code Mode REPL variables) and concise `content`.
   - Agents can compose full pipelines in a single `execute` script:
     ```ts
     const { results } = await tools.obx.search({ query: "topic", top: 5 });
     const pages = await tools.obx.batch({
       urls: results.map((r) => r.url),
       query: "key terms",
     });
     return pages
       .filter((p) => p.ok)
       .map((p) => ({ url: p.url, highlights: p.highlights }));
     ```
3. **Code Mode Tool Surface (`namespace: "obx"`):**
   - `tools.obx.get` — `codemode: { pinned: true, idempotent: true }` (`url`, `format`, `query`, `schema`, `onlyMainContent`, `timeout`; keeps `webfetch` permission parity!).
   - `tools.obx.search` — `codemode: { pinned: true, idempotent: true }` (Max-Free-First chain).
   - `tools.obx.map` — `codemode: { idempotent: true }` (fast sitemap/link discovery).
   - `tools.obx.batch` — `codemode: { idempotent: true }` (parallel multi-URL fetch sharing 1 runtime).
   - _(Heavy stateful crawls/shots/interactive flows remain on `obx` CLI or opt-in background Code Mode jobs.)_

### 4.8 Dependency Hygiene Policy (Bun 1.4.5 Native Tooling)

- Every dependency added with `bun add --exact` (no floating minor/patch drift).
- After any dependency change: run `bun why <pkg>` to verify zero duplicate versions, followed by `bun run deps:clean` (`bun dedupe && bun prune`) and `bun check`.
- Keep dependency footprint minimal: only `playwright-core`, `htmlparser2`, `marked`, `acorn`, and (if benchmark wins) `defuddle` + `linkedom`. Zero Node-only polyfills, zero Python/Docker runtimes.

---

## 5. Phased Execution Roadmap & Worker Orchestration

Every phase is dispatched to OpenCode **`xingchi-codex/gpt-6.3-astra#medium`** with explicit briefs, then audited by Antigravity (verifying only gaps/untested deliverables).

### Phase 0 — Engine Bootstrap & Empirical Probe (2026-12-13 baseline: `Bun 1.4.5` + `obscura v0.2.9` + `playwright-core 1.66.0`)

- Implement `scripts/install-obscura.ts` using pure Bun APIs (`fetch`, `Bun.write`, `Bun.CryptoHasher` for `SHA256SUMS`, `Bun.spawn` for archive extraction) supporting OS/arch detection + `--variant stealth|no-render-stealth|webgl-preview`.
- Install `playwright-core@1.66.0` via `bun install`, verify `bun dedupe && bun prune`, download `obscura v0.2.9`.
- Port & run `native-probe` (pure Bun, zero Node!) to verify:
  1. `playwright-core@1.66.0` runs 100% cleanly on Bun 1.4.5,
  2. whether child-frame locators & `frameLocator` jump from `9/11` → **`11/11`**,
  3. dense-page `innerText`/layout performance on v0.2.9 (1,000+ elements).
- Record exact verified numbers in `docs/QUIRKS.md`.
- **Exit Gate:** `bun run setup` passes checksum verification; `bun check` clean; `native-probe` & dense-page benchmarks recorded with zero Node usage.

### Phase 1 — Engine Adapter, HTTP Fast-Path & Single Operation Core

- Build `pw/src/engine/` (binary locator, PID-scoped `Bun.spawn` lifecycle, single shared CDP connection, native main-frame actions, read-only child frames, v0.3.0 desktop identity, seed, platform and storage options).
- Build `pw/src/acquire/` (OpenCode v2-inspired HTTP fast-path: `Accept: text/markdown`, manual redirect + SSRF guard, bounded streaming body, `cf-mitigated` + Katana bot-block detector, selective Obscura stealth escalation).
- Build `pw/src/runtime/` (global deadline, typed result contract, `createRuntime()`).
- **Exit Gate:** `bun check` clean; engine lifecycle, ownership, HTTP negotiation, redirect/SSRF, and escalation tests pass with zero leaked processes.

### Phase 2 — Two-Gear Content Compiler, Quality & Transformations

- Implement streaming `htmlparser2` HTML→Markdown (`content/html-stream.ts`).
- Benchmark **Defuddle `0.19.13`** (with LinkeDOM, `useAsync: false`, zero egress) vs streaming converter on a labeled fixture corpus (article, docs, dense app, tables, code blocks, CJK).
- Implement unified `quality.ts` (transport vs document size provenance, thin-shell rules, schema validity), `bm25.ts` (Unicode/CJK), `projections.ts` (`highlights`, `redactPII`, `structured` CSS/table/microdata), and `diff.ts` (`changeTracking`).
- **Exit Gate:** Zero required-content regressions on corpus; compiler latency & RSS within budget; `bun dedupe && bun prune` clean; all quality/projection/diff tests green.

### Phase 3 — Semantic Targets, SQLite State, High-Speed Bulk Crawler & Reconnaissance

- Implement `state/` (`bun:sqlite` WAL database, receipts, cache, verified target hints).
- Implement `targets/` (`observe`, strict `resolve`, persistent `fingerprint` healing, at-most-once action receipts — zero `dom-indexer` / zero `data-obscura-idx`).
- Implement `jobs/` (high-concurrency HTTP-first `batch` & `crawl` with SQLite durable frontier, BM25 prioritization, crash-resume, streaming async iterables) and `discovery/` (`sitemaps` hardened, `links`, Katana-style traffic `endpoints` classifier + bounded Acorn AST JS recon).
- **Exit Gate:** Crash-injection resume tests pass; 100-page local fixture bulk crawl benchmark beats legacy `obscura-local` on speed & peak RSS; hardening tests green.

### Phase 4 — Max-Free-First Search (Exa + Firecrawl + TinyFish MCP), Complete `obx` CLI & Code Mode Plugin Spec

- Implement `discovery/search.ts` with locked **Max-Free-First** chain (`Exa keyless → Firecrawl keyless → TinyFish keyless → Exa keyed → Firecrawl keyed → TinyFish keyed → DDG → SearXNG`), using Firecrawl MCP strictly for `firecrawl_search` (zero cloud scraping).
- Implement full `cli/` (`get`, `crawl`, `search`, `map`, `batch`, `shot`, `engine`, `identity`, `doctor`) + `bin/obx` + `cli/SKILL.md`.
- Write `docs/OPENCODE-CODEMODE.md` + ready-to-test in-process Code Mode plugin adapter for `~/.config/opencode/plugins/obx-get.ts` (keeping `webfetch` permission parity; only installed/swapped when owner approves).
- **Exit Gate:** Full CLI contract suite (T1–T15+ equivalents) green; zero leftover processes; A/B head-to-head benchmark vs `~/obscura-local`.

### Phase 5 — Public GitHub Polish & Release Readiness

- Write polished `README.md`, `LICENSE`, `.env.example`, and clean `docs/`.
- Audit repo: zero binaries, zero Node.js references, zero secrets/PII, clean `bun check` + `bun fmt` + `bun run deps:clean` + fresh-clone simulation (`bun install && bun run setup && bun test`).

---

## 6. Owner Revisions & Open Checkpoints

- [x] 100% local scraping/crawling/bypass; online MCP radius strictly limited to **search** (`Exa` + `Firecrawl` + `TinyFish`, Max-Free-First)
- [x] 100% pure Bun (`1.4.5+`), zero Node.js runtime anywhere
- [x] Native Bun dependency hygiene (`bun add --exact`, `bun why`, `bun dedupe`, `bun prune`)
- [x] OpenCode v2 Code Mode research & in-process upgrade path for `~/.config/opencode/plugins/obx-get.ts`
- [x] License: **MIT**
- [ ] Any remaining revisions from owner before dispatching Phase 0
