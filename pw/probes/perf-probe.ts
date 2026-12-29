import { chromium, type Browser } from "playwright-core";
import { fixtureServer, freePort, probeEngine } from "./obscura-harness";

const LIMIT_MS = 15_000;
const { binary, version } = probeEngine();
const fixture = fixtureServer();
const cold: {
  trial: number;
  spawnToReadyMs: number | string;
  connectMs: number | string;
  firstGotoMs: number | string;
}[] = [];
const dense: {
  elements: number;
  innerTextMs: number | string;
  textContentMs: number | string;
  rectLoopMs: number | string;
  computedStyleLoopMs: number | string;
  ariaSnapshotMs: number | string;
}[] = [];

async function timed<T>(
  operation: () => Promise<T>,
): Promise<{ ms: number | string; value?: T }> {
  const started = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      operation(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("measurement deadline")),
          LIMIT_MS,
        );
      }),
    ]);
    return { ms: Number((performance.now() - started).toFixed(3)), value };
  } catch (error) {
    const message =
      error instanceof Error && error.message === "measurement deadline"
        ? `TIMEOUT(>${LIMIT_MS}ms)`
        : `ERROR(${(error instanceof Error ? error.message : String(error)).split("\n")[0]})`;
    return { ms: message };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function stop(browser: Browser | undefined, child: Bun.Subprocess) {
  await browser?.close().catch(() => {});
  if (child.exitCode === null) {
    child.kill("SIGTERM");
    await Promise.race([child.exited, Bun.sleep(5000)]);
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
  }
}

try {
  for (let trial = 1; trial <= 3; trial++) {
    let browser: Browser | undefined;
    let child: Bun.Subprocess | undefined;
    try {
      const port = await freePort();
      const spawned = performance.now();
      child = Bun.spawn(
        [
          binary,
          "serve",
          "--port",
          String(port),
          "--host",
          "127.0.0.1",
          "--allow-private-network",
        ],
        { stdout: "ignore", stderr: "ignore", stdin: "ignore" },
      );
      let ready = false;
      while (performance.now() - spawned < LIMIT_MS) {
        if (child.exitCode !== null)
          throw new Error(`Obscura exited ${child.exitCode} before CDP ready`);
        try {
          const response = await fetch(`http://127.0.0.1:${port}/json/version`);
          if (response.ok) {
            ready = true;
            break;
          }
        } catch {
          /* not ready */
        }
        await Bun.sleep(50);
      }
      const spawnToReadyMs: number | string = ready
        ? Number((performance.now() - spawned).toFixed(3))
        : `TIMEOUT(>${LIMIT_MS}ms)`;
      const connection = await timed(() =>
        chromium.connectOverCDP(`http://127.0.0.1:${port}`, {
          timeout: LIMIT_MS,
        }),
      );
      browser = connection.value;
      const page =
        browser?.contexts()[0]?.pages()[0] ??
        (await browser?.contexts()[0]?.newPage());
      const first = page
        ? await timed(() =>
            page.goto(`${fixture.origin}/`, {
              waitUntil: "load",
              timeout: LIMIT_MS,
            }),
          )
        : { ms: "ERROR(no page)" };
      cold.push({
        trial,
        spawnToReadyMs,
        connectMs: connection.ms,
        firstGotoMs: first.ms,
      });
    } catch (error) {
      cold.push({
        trial,
        spawnToReadyMs: `ERROR(${String(error)})`,
        connectMs: "NOT RUN",
        firstGotoMs: "NOT RUN",
      });
    } finally {
      if (child) await stop(browser, child);
    }
  }

  let process: Bun.Subprocess | undefined;
  let browser: Browser | undefined;
  try {
    const port = await freePort();
    process = Bun.spawn(
      [
        binary,
        "serve",
        "--port",
        String(port),
        "--host",
        "127.0.0.1",
        "--allow-private-network",
      ],
      { stdout: "ignore", stderr: "ignore", stdin: "ignore" },
    );
    const readyUntil = Date.now() + LIMIT_MS;
    while (Date.now() < readyUntil) {
      if (process.exitCode !== null)
        throw new Error(`Obscura exited ${process.exitCode}`);
      try {
        if ((await fetch(`http://127.0.0.1:${port}/json/version`)).ok) break;
      } catch {
        /* not ready */
      }
      await Bun.sleep(50);
    }
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, {
      timeout: LIMIT_MS,
    });
    const page =
      browser.contexts()[0]?.pages()[0] ??
      (await browser.contexts()[0]?.newPage());
    if (!page) throw new Error("CDP context has no page");
    for (const count of [200, 400, 800, 1000]) {
      await page.goto(`${fixture.origin}/dense?n=${count}`, {
        waitUntil: "load",
        timeout: LIMIT_MS,
      });
      const results: Record<string, number | string> = { elements: count };
      const measures: [string, () => Promise<unknown>][] = [
        [
          "innerTextMs",
          () => page.evaluate(() => eval("document.body.innerText")),
        ],
        [
          "textContentMs",
          () => page.evaluate(() => eval("document.body.textContent")),
        ],
        [
          "rectLoopMs",
          () =>
            page.evaluate(() =>
              eval(
                'Array.from(document.querySelectorAll("button")).reduce((sum, element) => sum + element.getBoundingClientRect().width, 0)',
              ),
            ),
        ],
        [
          "computedStyleLoopMs",
          () =>
            page.evaluate(() =>
              eval(
                'Array.from(document.querySelectorAll("button")).reduce((sum, element) => sum + getComputedStyle(element).fontSize.length, 0)',
              ),
            ),
        ],
        [
          "ariaSnapshotMs",
          () => page.locator("body").ariaSnapshot({ timeout: LIMIT_MS }),
        ],
      ];
      for (const [key, operation] of measures)
        results[key] = (await timed(operation)).ms;
      dense.push(results as (typeof dense)[number]);
    }
  } finally {
    if (process) await stop(browser, process);
  }
} finally {
  fixture.close();
}

console.log(
  `Bun ${Bun.version} | obscura v${version} | per-measurement cap ${LIMIT_MS}ms`,
);
console.log("Cold start (milliseconds)");
console.table(cold);
console.log("Dense page (milliseconds)");
console.table(dense);
console.log("JSON_RESULTS " + JSON.stringify({ cold, dense }));
