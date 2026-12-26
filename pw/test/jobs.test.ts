import { test, expect } from "bun:test";
import { rmSync } from "node:fs";
import { createRuntime, type CrawlItemResult } from "../src";
import { fixtureServer } from "./fixture-server";

const local = { allowPrivateNetwork: true, statePath: ":memory:" };

test("redirected crawl retains canonical links and sitemap scope after acknowledgement, 21 batches and reopen", async () => {
  const target = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === "/robots.txt")
        return new Response(null, { status: 404 });
      if (pathname === "/sitemap.xml")
        return new Response("<urlset><url><loc>/mapped</loc></url></urlset>");
      const path = pathname === "/" ? "/child" : "/grandchild";
      return new Response(
        `<html><body><a href='${path}'>Read the next chapter</a></body></html>`,
        { headers: { "content-type": "text/html" } },
      );
    },
  });
  const redirect = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return Response.redirect(target.url.href);
    },
  });
  const dir = `${Bun.env.TMPDIR || "/tmp"}/obx-${crypto.randomUUID()}`;
  const config = { ...local, statePath: dir + "/state.sqlite" };
  let runtime = createRuntime(config);
  try {
    const url = redirect.url.href,
      root = target.url.href;
    expect(await runtime.map({ url })).toEqual([
      root,
      root + "child",
      root + "mapped",
    ]);
    const job = runtime.crawl({ url, concurrency: 1 });
    for await (const item of job) {
      job.ack(item.recordId);
      break;
    }
    expect(job.status()).toMatchObject({ status: "cancelled", pending: 2 });
    for (let i = 0; i < 21; i++) {
      const batch = runtime.batch([root]);
      for await (const item of batch) batch.ack(item.recordId);
    }
    await runtime.close();
    runtime = createRuntime(config);
    const urls = [];
    for await (const item of runtime.resumeCrawl(job.runId))
      urls.push(item.url);
    expect(urls.sort()).toEqual([
      root + "child",
      root + "grandchild",
      root + "mapped",
    ]);
  } finally {
    await runtime.close();
    target.stop(true);
    redirect.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

function pages() {
  let active = 0,
    peak = 0;
  const hits: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      hits.push(pathname);
      if (pathname === "/robots.txt" || pathname === "/sitemap.xml")
        return new Response(null, { status: 404 });
      peak = Math.max(peak, ++active);
      await Bun.sleep(pathname === "/0" ? 80 : 10);
      active--;
      const links =
        pathname === "/"
          ? Array.from(
              { length: 30 },
              (_, i) =>
                `<a href='/${i}#part'>${i === 9 ? "Rare orchid" : "Chapter"} ${i}</a>`,
            ).join("")
          : `<a href='/'>Contents</a><a href='/deeper'>Rare orchid orchid</a>`;
      return new Response(
        `<html><body><h1>Botany guide</h1><p>Practical growing instructions for gardeners in section ${pathname}.</p>${links}</body></html>`,
        { headers: { "content-type": "text/html" } },
      );
    },
  });
  return {
    url: server.url.origin + "/",
    hits,
    peak: () => peak,
    close: () => server.stop(true),
  };
}

test("batch runs HTTP concurrently, spools out of order and preserves duplicate indices", async () => {
  const site = pages();
  const runtime = createRuntime(local);
  try {
    const urls = Array.from({ length: 32 }, (_, i) => site.url + (i % 16));
    const job = runtime.batch(urls);
    const indices: number[] = [];
    for await (const item of job) {
      expect(item.result.requestedUrl).toBe(urls[item.index]);
      expect(item.result.content.gear).toBe("html-stream");
      indices.push(item.index);
      job.ack(item.recordId);
    }
    expect(indices).toEqual(urls.map((_, i) => i));
    expect(site.peak()).toBeGreaterThan(1);
    expect(site.peak()).toBeLessThanOrEqual(16);
    expect(job.status()).toMatchObject({
      acknowledged: 32,
      leased: 0,
      status: "completed",
    });
    expect(runtime.stats().browserSpawns).toBe(0);
  } finally {
    await runtime.close();
    site.close();
  }
});

test("batch status keeps durable outcomes after receipts are acknowledged", async () => {
  const site = fixtureServer();
  const runtime = createRuntime(local);
  try {
    const job = runtime.batch([
      site.origin + "/large",
      site.origin + "/partial",
      "http://127.0.0.1:1/unreachable",
    ]);
    const items = [];
    for await (const item of job) items.push(item);
    expect(items.map(({ result }) => result.state).toSorted()).toEqual([
      "failed",
      "ok",
      "partial",
    ]);
    for (const item of items) job.ack(item.recordId);
    expect(job.status()).toMatchObject({
      acknowledged: 3,
      failed: 1,
      counts: { total: 3, pending: 0, ok: 1, partial: 1, failed: 1 },
    });
  } finally {
    await runtime.close();
    site.close();
  }
});

test("run timeout cancels a slow browser navigation promptly", async () => {
  const site = fixtureServer();
  const runtime = createRuntime(local);
  const started = performance.now();
  try {
    const job = runtime.batch([{ url: site.origin + "/slow", js: true }], {
      runTimeoutMs: 100,
    });
    expect(job.runTimeoutMs).toBe(100);
    for await (const _item of job) {
      // Cancellation is expected before navigation returns.
    }
    expect(job.status().status).toBe("cancelled");
    expect(job.timedOut).toBe(true);
    expect(performance.now() - started).toBeLessThan(400);

    const manual = runtime.batch([{ url: site.origin + "/slow", js: true }], {
      runTimeoutMs: 60_000,
    });
    manual.cancel();
    for await (const _item of manual) {
      // Cancelled immediately before timeout.
    }
    expect(manual.status().status).toBe("cancelled");
    expect(manual.timedOut).toBe(false);
  } finally {
    await runtime.close();
    site.close();
  }
});

test("invalid resume options leave batch and crawl owners intact", async () => {
  const site = fixtureServer();
  const runtime = createRuntime(local);
  try {
    const batch = runtime.batch([site.origin + "/static"]);
    expect(() =>
      runtime.batch([site.origin + "/static"], {
        runId: batch.runId,
        concurrency: 0,
      }),
    ).toThrow("concurrency must be a positive integer");
    const batchItems = [];
    for await (const item of batch) batchItems.push(item);
    expect(batch.status().status).toBe("completed");

    const crawl = runtime.crawl({
      url: site.origin + "/static",
      sitemaps: false,
    });
    expect(() =>
      runtime.crawl({
        url: site.origin + "/static",
        runId: crawl.runId,
        concurrency: 0,
        sitemaps: false,
      }),
    ).toThrow("concurrency must be a positive integer");
    const crawlItems = [];
    for await (const item of crawl) crawlItems.push(item);
    expect(crawlItems).toHaveLength(1);
    expect(crawl.status().status).toBe("completed");
  } finally {
    await runtime.close();
    site.close();
  }
});

test("runtime admission bounds HTTP and per-host work across jobs", async () => {
  const site = pages();
  const runtime = createRuntime({ ...local, maxHttpConcurrency: 2 });
  try {
    const one = runtime.batch(
      Array.from({ length: 8 }, (_, i) => site.url + i),
    );
    const two = runtime.batch(
      Array.from({ length: 8 }, (_, i) => site.url + (i + 8)),
    );
    await Promise.all([
      (async () => {
        for await (const item of one) one.ack(item.recordId);
      })(),
      (async () => {
        for await (const item of two) two.ack(item.recordId);
      })(),
    ]);
    expect(site.peak()).toBeLessThanOrEqual(2);
    expect(site.peak()).toBeGreaterThan(1);
  } finally {
    await runtime.close();
    site.close();
  }
});

test("only thin shells escalate and share one connection", async () => {
  const site = fixtureServer();
  const runtime = createRuntime(local);
  try {
    const job = runtime.batch(
      ["/static", "/spa", "/spa"].map((path) => ({ url: site.origin + path })),
    );
    const modes = [];
    for await (const item of job) modes.push(item.result.acquisitionMode);
    expect(modes).toEqual(["http-html", "browser", "browser"]);
    expect(runtime.stats()).toMatchObject({
      browserSpawns: 1,
      cdpConnections: 1,
      activeLeases: 0,
    });
  } finally {
    await runtime.close();
    site.close();
  }
});

test("depth precedes anchor relevance and discovery order resolves ties", async () => {
  const site = pages();
  const runtime = createRuntime(local);
  try {
    const job = runtime.crawl({
      url: site.url,
      query: "orchid",
      maxPages: 4,
      concurrency: 1,
      exclude: /\/0$/,
    });
    const paths = [];
    for await (const item of job) paths.push(new URL(item.url).pathname);
    expect(paths).toEqual(["/", "/9", "/1", "/2"]);
    expect(site.hits).toHaveLength(6);
    expect(runtime.stats().browserSpawns).toBe(0);
  } finally {
    await runtime.close();
    site.close();
  }
});

test("reopening a cancelled crawl replays unacknowledged receipts before leasing, preserving the page cap", async () => {
  const site = pages();
  const dir = `${Bun.env.TMPDIR || "/tmp"}/obx-${crypto.randomUUID()}`;
  const config = { ...local, statePath: dir + "/state.sqlite" };
  let runtime = createRuntime(config);
  const request = {
    url: site.url,
    maxPages: 13,
    maxDepth: 1,
    concurrency: 6,
    runId: "resume",
  };
  try {
    const job = runtime.crawl(request);
    const seen = new Set<string>();
    let replay: CrawlItemResult | undefined;
    for await (const item of job) {
      if (item.depth === 0) {
        seen.add(item.url);
        job.ack(item.recordId);
        continue;
      }
      replay = item;
      job.cancel();
      break;
    }
    expect(job.status()).toMatchObject({
      status: "cancelled",
      leased: 0,
      acknowledged: 1,
    });
    await runtime.close();
    runtime = createRuntime(config);
    const count = site.hits.length;
    const resumed = runtime.crawl(request);
    const ids = [];
    for await (const item of resumed) {
      if (!ids.length) expect(site.hits).toHaveLength(count);
      expect(seen.has(item.url)).toBe(false);
      seen.add(item.url);
      ids.push(item.recordId);
      resumed.ack(item.recordId);
    }
    expect(ids).toContain(replay!.recordId);
    expect(seen.size).toBe(13);
    expect(resumed.status()).toMatchObject({
      status: "completed",
      acknowledged: 13,
      leased: 0,
      committed: 0,
    });
    const finished = runtime.crawl(request);
    expect((await finished[Symbol.asyncIterator]().next()).done).toBe(true);
    expect(site.hits.filter((p) => p === "/")).toHaveLength(1);
  } finally {
    await runtime.close();
    site.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run timeout returns leased slots and a replacement owner fences stale work", async () => {
  const site = fixtureServer();
  const runtime = createRuntime(local);
  try {
    const req = { url: site.origin + "/slow", runId: "short", maxPages: 1 };
    const first = runtime.crawl({ ...req, runTimeoutMs: 40 });
    expect((await first[Symbol.asyncIterator]().next()).done).toBe(true);
    expect(first.status()).toMatchObject({
      pending: 1,
      leased: 0,
      status: "cancelled",
    });
    const interrupted = runtime.crawl(req);
    const pending = interrupted[Symbol.asyncIterator]().next();
    await Bun.sleep(15);
    expect(interrupted.status().leased).toBe(1);
    const replacement = runtime.crawl(req);
    expect(replacement.status().pending).toBe(1);
    await expect(pending).rejects.toMatchObject({ code: "RUN_REPLACED" });
    for await (const item of replacement) replacement.ack(item.recordId);
    expect(replacement.status().acknowledged).toBe(1);
  } finally {
    await runtime.close();
    site.close();
  }
});
