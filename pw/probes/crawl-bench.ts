import { rmSync } from "node:fs";
import { createRuntime } from "../src";

const pages = Array.from({ length: 100 }, (_, i) => {
  const links = Array.from({ length: i === 0 ? 99 : 8 }, (_, j) => {
    const id = (i + j + 1) % 100;
    return `<li><a href="/reports/${id}#observations">Survey station ${id}</a></li>`;
  }).join("");
  return `<!doctype html><html lang="en"><head><title>Coastal field report ${i}</title>
    <meta name="description" content="Monthly wildlife census at station ${i}"></head>
    <body><header><a href="/reports/0">Field journal</a></header><main><article>
    <h1>Station ${i} winter census</h1><time datetime="2026-01-12">January 12</time>
    <p>At first light the tide began to recede, exposing a narrow strip of sand along the estuary. Two volunteers surveyed the salt marsh while the rest of the group counted shorebirds on the inner bank.</p>
    <h2 id="observations">Observations</h2><p>The team recorded ${32 + i} nesting pairs in the sheltered inlet. The new observation platform offers an unobstructed view of both channels and the northern reed beds.</p>
    <table><thead><tr><th>Species</th><th>Count</th></tr></thead><tbody><tr><td>Terns</td><td>${i + 7}</td></tr><tr><td>Herons</td><td>${i % 6}</td></tr></tbody></table>
    <p>Next month we will revisit the same route during spring tides. Please bring waterproof boots and a notebook.</p></article></main>
    <nav><ul>${links}</ul></nav><footer>Coastal research group</footer></body></html>`;
});
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const match = /^\/reports\/(\d+)$/.exec(new URL(request.url).pathname);
    if (!match || !pages[+match[1]]) return new Response(null, { status: 404 });
    return new Response(pages[+match[1]], {
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  },
});
const dir = `${Bun.env.TMPDIR || "/tmp"}/obx-bench-${crypto.randomUUID()}`;
const runtime = createRuntime({
  allowPrivateNetwork: true,
  statePath: dir + "/state.sqlite",
});
async function peakKiB() {
  const status = await Bun.file("/proc/self/status").text();
  return Number(status.match(/^VmHWM:\s+(\d+)/m)![1]);
}
try {
  const url = server.url.origin + "/reports/0";
  const seen = new Set<string>();
  const baseline = await peakKiB();
  const start = performance.now();
  const job = runtime.crawl({
    url,
    maxPages: 100,
    concurrency: 16,
    onlyMainContent: false,
  });
  for await (const item of job) {
    if (
      !item.result.ok ||
      item.result.content.gear !== "html-stream" ||
      seen.has(item.url)
    )
      throw Error(`Invalid crawl result for ${item.url}`);
    seen.add(item.url);
    job.ack(item.recordId);
  }
  const wallMs = performance.now() - start;
  const peakDelta = (await peakKiB()) - baseline;
  const { browserSpawns } = runtime.stats();
  if (browserSpawns || seen.size !== 100 || job.status().acknowledged !== 100)
    throw Error("Benchmark invariant failed");
  console.log({
    pages: seen.size,
    wallMs: +wallMs.toFixed(2),
    pagesPerSecond: +(100000 / wallMs).toFixed(2),
    browserSpawns,
    peakRssDeltaKiB: peakDelta,
  });
} finally {
  await runtime.close();
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
}
