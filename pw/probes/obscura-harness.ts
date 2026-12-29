import { chromium, type Browser, type Page } from "playwright-core";
import { resolveBinary } from "../src/engine/binary";

export function probeEngine() {
  const binary = resolveBinary();
  const result = Bun.spawnSync([binary, "--version"]);
  const output = result.stdout.toString().trim();
  const version = /^obscura (\S+)$/.exec(output)?.[1];
  if (!result.success || !version)
    throw new Error(
      `Cannot read ${binary} version: ${result.stderr.toString() || output}`,
    );
  return { binary, version };
}

export type ObscuraProcess = {
  port: number;
  pid: number;
  browser: Browser;
  process: Bun.Subprocess;
  stop: () => Promise<void>;
};

export async function freePort(): Promise<number> {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("ok"),
  });
  const port = server.port!;
  server.stop(true);
  return port;
}

export async function startObscura(
  extraArgs: string[] = [],
  env: Record<string, string> = {},
): Promise<ObscuraProcess> {
  const binary = resolveBinary();
  const port = await freePort();
  const child = Bun.spawn(
    [
      binary,
      "serve",
      "--port",
      String(port),
      "--host",
      "127.0.0.1",
      "--allow-private-network",
      ...extraArgs,
    ],
    {
      stdout: "ignore",
      stderr: "pipe",
      stdin: "ignore",
      env: { ...Bun.env, ...env },
    },
  );
  const stderr = new Response(child.stderr).text().catch(() => "");
  const deadline = Date.now() + 15_000;
  let endpoint: string | undefined;
  while (Date.now() < deadline) {
    if (child.exitCode !== null)
      throw new Error(
        `Obscura exited before CDP became ready (exit ${child.exitCode}): ${(await stderr).trim()}`,
      );
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) {
        endpoint = `http://127.0.0.1:${port}`;
        break;
      }
    } catch {
      /* process is still starting */
    }
    await Bun.sleep(100);
  }
  if (!endpoint) {
    child.kill("SIGTERM");
    await child.exited;
    throw new Error("Timed out waiting for Obscura CDP endpoint");
  }
  try {
    const browser = await chromium.connectOverCDP(endpoint, {
      timeout: 10_000,
    });
    return {
      port,
      pid: child.pid,
      browser,
      process: child,
      stop: async () => {
        await browser.close().catch(() => {});
        if (child.exitCode === null) {
          child.kill("SIGTERM");
          await Promise.race([child.exited, Bun.sleep(5000)]);
          if (child.exitCode === null) child.kill("SIGKILL");
          await child.exited;
        }
      },
    };
  } catch (error) {
    child.kill("SIGTERM");
    await child.exited;
    throw error;
  }
}

export function fixtureServer() {
  const hits: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      hits.push(url.pathname + url.search);
      if (url.pathname === "/api/ping") return Response.json({ pong: true });
      if (url.pathname === "/api/mock") return new Response("SERVER-BODY");
      if (url.pathname === "/frame-child")
        return new Response(
          `<!doctype html><html><body><h1 id="fh">frame-h1</h1><button id="child-action" onclick="document.body.dataset.clicked='yes'">Child action</button><script>console.log("frame-console")</script></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      if (url.pathname === "/dense") {
        const count = Math.min(2000, Number(url.searchParams.get("n") ?? 200));
        const elements = Array.from(
          { length: count },
          (_, i) =>
            `<button id="b${i}" aria-label="Button ${i}">Element ${i}</button>`,
        ).join("");
        return new Response(
          `<!doctype html><html><body>${elements}</body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      return new Response(
        `<!doctype html><html><head><title>Probe</title></head><body><label for="q">Search query</label><input id="q" placeholder="search"><select id="s"><option value="a">Aye</option><option value="b">Bee</option></select><textarea id="t"></textarea><iframe id="f" src="/frame-child"></iframe><button id="main-action">Main action</button><script>console.log("probe-console")</script></body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      );
    },
  });
  return {
    origin: `http://127.0.0.1:${server.port}`,
    hits,
    close: () => server.stop(true),
  };
}

export function record(
  results: { name: string; ok: boolean; detail: string }[],
  name: string,
  ok: boolean,
  detail = "",
) {
  results.push({ name, ok, detail });
  console.log(
    `${ok ? "WORKS" : "BROKEN"}  ${name}${detail ? `  :: ${detail}` : ""}`,
  );
}

export function firstLine(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).split(
    "\n",
  )[0];
}

export async function mainPage(browser: Browser): Promise<Page> {
  const context = browser.contexts()[0] ?? (await browser.newContext());
  return context.pages()[0] ?? (await context.newPage());
}
