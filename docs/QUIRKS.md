# Verified Runtime Quirks — Phase 0

Tested on 2026-12-13 in the `obx-scraper` checkout.

## Runtime and engine

| Component         | Verified value                                                     |
| ----------------- | ------------------------------------------------------------------ |
| Bun               | `1.4.5`                                                            |
| Obscura           | `0.2.9`                                                            |
| Release asset     | `obscura-x86_64-linux-stealth.tar.gz`                              |
| Archive SHA-256   | `4404ed0ca6f96152a1f57aae2dc3dd41e138da16ac5182d03cdec97a2de28d2f` |
| Playwright driver | `playwright-core@1.66.0`                                           |
| OS / architecture | Linux x86_64 (WSL2; kernel `6.18.58.1-microsoft-standard-WSL2`)    |

Installer metadata is written to `.bin/.installed.json`. The installed binary reports `obscura 0.2.9`.

## Native Playwright probe

The probe ran against a local Bun HTTP fixture. **14/15 checks passed.** All 11 original checks passed, compared with the 9/11 v0.2.6 baseline: child-frame locator reads and `frameLocator` reads now pass. The remaining new failure is child-frame mouse dispatch: the child button locator reports a zero-sized, origin-position bounding box (`0,0 0x0`), and neither locator click nor clicking that reported box changed the frame's state.

|   # | Check                                                | Result                | Observation                                                                                                                                                                                        |
| --: | ---------------------------------------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|   1 | `locator.fill` with newline and quote                | PASS                  | Value round-tripped as `quo"te\nline2`.                                                                                                                                                            |
|   2 | `locator.fill` on textarea                           | PASS                  | `area text` round-tripped.                                                                                                                                                                         |
|   3 | `page.selectOption` by value and label               | PASS                  | `b`, then `a`.                                                                                                                                                                                     |
|   4 | `page.on("console")`                                 | PASS                  | Received `log:eval-log`.                                                                                                                                                                           |
|   5 | `page.waitForResponse` for fetch                     | PASS                  | Response status 200.                                                                                                                                                                               |
|   6 | `page.on("request")`                                 | PASS                  | Saw `/api/ping?evt=1`.                                                                                                                                                                             |
|   7 | `page.route` + `fulfill`                             | PASS                  | Fetch returned `MOCKED-NATIVE`.                                                                                                                                                                    |
|   8 | `page.frames()` exposes child                        | PASS                  | Two frames.                                                                                                                                                                                        |
|   9 | Child-frame locator read                             | PASS                  | Read `frame-h1`.                                                                                                                                                                                   |
|  10 | `frameLocator` read                                  | PASS                  | Read `frame-h1`.                                                                                                                                                                                   |
|  11 | `waitForURL` on `pushState`                          | PASS                  | Reached `/spa-route`.                                                                                                                                                                              |
|  12 | Main-frame `ariaSnapshot`, `getByRole`, `getByLabel` | PASS                  | Snapshot 124 chars; found `Main action` and label target `q`.                                                                                                                                      |
|  13 | Child-frame click                                    | FAIL                  | Locator click timed out; bounding box was `0,0 0x0`; raw `page.mouse.click` did not update frame state.                                                                                            |
|  14 | Child-frame `ariaSnapshot()`                         | PASS                  | Snapshot contained heading `frame-h1` and button `Child action`.                                                                                                                                   |
|  15 | v0.2.9 flags and storage persistence                 | PASS with flag caveat | `--stealth --platform linux --storage-dir` started CDP; cookie and localStorage survived restart. The binary rejected `--fingerprint-seed 42`; retry with `OBSCURA_FINGERPRINT_SEED=42` succeeded. |

### Phase 1 implications

- Child frames can be enumerated, read with `Frame`/`frameLocator`, and observed through `ariaSnapshot`. Keep child-frame actions disabled until mouse coordinates and dispatch are corrected and re-probed; the v0.2.9 release claim did not reproduce for this fixture.
- Main-frame semantics are available natively. Child-frame snapshots also work, so semantic observation can cover child frames while action dispatch remains gated.
- The `--fingerprint-seed` command-line flag is absent from this v0.2.9 binary despite the requested flag smoke test. Use the supported `OBSCURA_FINGERPRINT_SEED` environment variable unless a later verified release exposes the flag.

## Performance probe

Measurements are milliseconds on this host, using local HTTP fixtures and a 15,000 ms cap for each operation. Cold start is measured from spawn to CDP `/json/version` readiness; connect and first navigation are separate intervals. Each dense-page measurement is a single observation, not a statistical distribution.

### Cold start

| Trial | Spawn → CDP ready | `connectOverCDP` | First local `goto` |
| ----: | ----------------: | ---------------: | -----------------: |
|     1 |            61.976 |           30.005 |             49.895 |
|     2 |            56.910 |            9.410 |             26.781 |
|     3 |            54.872 |            9.019 |             26.130 |

### Dense pages

| Interactive elements | `innerText` | `textContent` | `getBoundingClientRect` loop | `getComputedStyle` loop | `ariaSnapshot` |
| -------------------: | ----------: | ------------: | ---------------------------: | ----------------------: | -------------: |
|                  200 |      13.182 |         2.459 |                        9.991 |                  39.576 |         68.342 |
|                  400 |      11.845 |         1.476 |                       21.751 |                  53.171 |        101.036 |
|                  800 |       9.958 |         1.503 |                       48.449 |                 101.323 |        137.656 |
|                 1000 |      24.980 |         1.997 |                       53.862 |                 119.999 |        151.606 |

### Phase 1 implications

- At 1,000 elements, `innerText` took 24.980 ms and `textContent` 1.997 ms. The v0.2.9 native text path is fast enough that Phase 1 does not need an `innerText` workaround based on this probe.
- Layout reads cost 53.862 ms for 1,000 bounding boxes and 119.999 ms for 1,000 computed styles. Avoid eager per-element style extraction; use targeted, on-demand reads.
- A 1,000-element body snapshot took 151.606 ms. Keep snapshots scoped and avoid repeating them within one operation.
- Spawn-to-ready averaged 57.919 ms, with connect taking 9–30 ms and first local navigation 26–50 ms. This does not justify a warm-daemon TTL by itself; defer that decision until CLI end-to-end latency and concurrent workloads are measured.

## Verification record

- `bun check`: passed, zero type errors (4 files checked).
- `bun run deps:clean`: passed; Bun reported no duplicate versions and nothing to prune.
- `.bin/obscura --version`: `obscura 0.2.9`.
- `bun pw/probes/native-probe.ts`: 14/15 passed; exits 1 because child-frame click failed as described above.
- `bun pw/probes/perf-probe.ts`: all measurements completed without timeouts.
- `git status --short --ignored`: `.bin/`, `node_modules/`, `pw/node_modules/`, and `cli/node_modules/` are ignored. No engine binaries are tracked.
- Process check after both probes: no remaining Obscura process was found.

## 2026-12-29: Desktop Obscura v0.3.0

Linux x86_64, stealth build, Bun 1.5.0, `playwright-core@1.66.0`. The forced install verified the archive against the release `SHA256SUMS`. The executable reported `obscura 0.3.0`; `engine status` and `doctor` both selected this build.

| Artifact                              | SHA-256                                                            |
| ------------------------------------- | ------------------------------------------------------------------ |
| `obscura-x86_64-linux-stealth.tar.gz` | `193a552e1a50cdc440bd126d6c1aaa71126b11cb4395bd3b579daa81b320f2a0` |
| `obscura`                             | `9ae526561e16b13c7bff0e16d6de44b5ff893094f12c53fde10f98beea6b6c87` |
| `obscura-worker`                      | `d4ea0fe959c880481a87bd9160fe1b289b74afe2499f2fb91b0f9d770830e5d9` |

- **Native probe:** 14/15 passed (exit 1). Child-frame reads and ARIA snapshots worked. The click fallback saw a 0×0 box at (0, 0) and `data-clicked=null`. Keep child-frame input disabled. `serve` rejected `--fingerprint-seed`; the storage restart check passed using the environment fallback. The performance probe completed all measurements within its 15 s cap.
- **Navigation (#1966):** Raw CDP navigation and reload replies can arrive at document commit, before a blocking script runs. Keep `waitUntil: "load"`. The routed open/reload fixture checks distinct script-updated titles and DOM markers on both loads.
- **Auto-attach (#2032):** The upgrade trace showed no unsolicited attach before subscription, replay for existing pages and an attach event before the next create reply. Playwright's browser-level subscription supports tab creation and reopening with the existing driver. Keep single-worker `serve`.
- **Adaptive PNG:** The upgrade fixtures produced unfiltered rows on a uniform page and Sub/Paeth rows on stripes. The existing decoder handles RGBA8. `pw/test/png-filters.test.ts` checks all five row filters across three IDAT chunks, including a split zlib header, and expects `UNSUPPORTED_MEDIA` for a corrupt IDAT CRC.

## 2026-12-29: Android on Obscura v0.3.0

`--platform android` requires stealth. Use it with `get --js`, `batch --js`, `shot`, `browse open`, or `browse act` starting with `open`. `crawl` and `map` do not expose the platform flag. Launch settings apply to the whole session.

- **Native viewport:** `shot` omits the 1280×720 override when dimensions are absent. The local `width=device-width` fixture reported 412×839 CSS pixels, DPR 2.625 and touch support. Explicit Android `--width` and `--height` must be paired and reset DPR to 1.
- **Fitted layouts:** Without viewport metadata, the 980 CSS pixel layout fits the phone screen. A viewport clip keeps the bitmap near 1082×2202 pixels. Full-page capture keeps the entire document.
- **Annotations:** The driver can report a null viewport. Scale each axis from the decoded PNG and live CSS dimensions, adding scroll offsets for full-page captures. The same button at CSS (40, 55) had a rose border at bitmap (105, 144) on the device-width fixture and (44, 61) on the fitted fixture. The mutation observer recorded zero changes.
- **Cache:** A shared SQLite file returned width 1280 for Windows and 412 for Android, then reused the Android result. The new key namespace leaves older entries in place until normal pruning.
