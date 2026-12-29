import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRuntime, StateDatabase } from "@obx/core";
import { collect } from "../src/lib/job";
import { emit, failure } from "../src/lib/out";
import { run as runBatch } from "../src/commands/batch";

const root = mkdtempSync(join(tmpdir(), "obx-cli-"));
const bin = resolve(import.meta.dir, "../../bin/obx");
function enginePids() {
  if (!Bun.which("pgrep")) return [];
  return ["obscura", "obscura-worker"].flatMap((name) => {
    const result = Bun.spawnSync(["pgrep", "-x", name]);
    if (result.exitCode > 1) throw new Error(`pgrep failed for ${name}`);
    return result.stdout.toString().trim().split(/\s+/).filter(Boolean);
  });
}
const existingPids = new Set(enginePids());
let reads = 0;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const { origin, pathname } = new URL(req.url);
    const html = (body: string) =>
      new Response(
        `<!doctype html><html><head><title>Example</title></head><body><main>${body}</main></body></html>`,
        { headers: { "content-type": "text/html" } },
      );
    switch (pathname) {
      case "/403":
      case "/429":
      case "/500":
      case "/503":
        return new Response("busy", { status: Number(pathname.slice(1)) });
      case "/mcp":
        return new Response(
          `data: {"method":"progress"}\n\ndata: ${JSON.stringify({ id: 1, result: { content: [{ type: "text", text: `Title: Example\nURL: ${origin}/a\nHighlights:\nSample result` }] } })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      case "/sitemap.xml":
        return new Response(
          `<urlset><url><loc>${origin}/b</loc></url></urlset>`,
        );
      case "/delayed":
        return html(
          `Loading<script>setTimeout(()=>document.querySelector('main').textContent='Delayed data is now ready.',300)</script>`,
        );
      case "/traffic":
        return html(`<script>setInterval(()=>fetch('/tiny'),100)</script>`);
      case "/spa":
        return html(
          `Loading…<script>document.querySelector('main').textContent='Rendered inside the local browser.';/*${"x".repeat(3200)}*/</script>`,
        );
      case "/tiny":
        return html("small");
      case "/download":
        return new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), {
          headers: { "content-type": "image/png" },
        });
      case "/pii":
        return html("PII test. ".repeat(30));
      case "/":
      case "/a":
      case "/b": {
        reads++;
        if (pathname === "/a") await Bun.sleep(35);
        return html(
          `<h1>Article ${pathname}</h1><p>Orchards produce apples in the fall. Contact author@example.org for details.</p><p>${"Fresh fruit is available. ".repeat(10)}</p><a href="/a">Next</a>`,
        );
      }
      default:
        return new Response("missing", { status: 404 });
    }
  },
});
const base = `http://127.0.0.1:${server.port}`;
const secret = "private-local-test-value";
const env = {
  ...Bun.env,
  XDG_STATE_HOME: root,
  OBX_RUN_DIR: join(root, "obx/runs"),
  XDG_CONFIG_HOME: root,
  XDG_DATA_HOME: root,
  HOME: root,
  EXA_API_KEY: secret,
  FIRECRAWL_API_KEY: secret,
  TINYFISH_API_KEY: secret,
  SEARXNG_URL: `${base}/${secret}`,
  EXA_MCP_URL: base + "/mcp",
  FIRECRAWL_MCP_URL: base + "/mcp",
  TINYFISH_MCP_URL: base + "/mcp",
  DDG_SEARCH_URL: base + "/ddg",
};
async function cli(args: string[], stdin = "") {
  const child = Bun.spawn([bin, ...args], {
    cwd: root,
    env,
    stdin: new Blob([stdin]).stream(),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exit, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exit, out, err };
}
async function json(args: string[], exit = 0, stdin = "") {
  const result = await cli(
    [...args, "--allow-private-network", "--json"],
    stdin,
  );
  expect(result.exit, JSON.stringify(result).slice(0, 800)).toBe(exit);
  const parsed = JSON.parse(result.out);
  expect(parsed.ok).toBe(exit === 0);
  expect(parsed.command).toBe(args[0]);
  expect(result.out + result.err).not.toContain(secret);
  return parsed.data;
}
afterAll(() => {
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
  expect(enginePids().filter((pid) => !existingPids.has(pid))).toEqual([]);
});
test("help and version have clean stdout", async () => {
  for (const option of ["--help", "--version"]) {
    const result = await cli([option]);
    expect(result.exit).toBe(0);
    expect(result.err).toBe("");
    expect(result.out).toMatch(
      option === "--help" ? /Usage: obx/ : /^\d+\.\d+\.\d+\s*$/,
    );
  }
});
test("batch and crawl help list every shared option", async () => {
  for (const command of ["batch", "crawl"]) {
    const result = await cli([command, "--help"]);
    expect(result.exit).toBe(0);
    expect(result.err).toBe("");
    for (const flag of [
      "timeout",
      "state-path",
      "max-chars",
      "quiet",
      "verbose",
      "ndjson",
      "run-id",
      "run-timeout",
      "out",
      "out-dir",
      "json",
    ])
      expect(result.out).toContain(`--${flag}`);
    if (command === "batch")
      for (const flag of [
        "js",
        "full",
        "format",
        "only-main",
        "query",
        "redact-pii",
        "identity",
        "platform",
        "storage-dir",
        "proxy",
        "stealth",
        "no-stealth",
        "fingerprint-seed",
        "http",
        "no-warmup",
      ])
        expect(result.out).toContain(`--${flag}`);
    if (command === "crawl")
      for (const flag of ["js", "http", "no-warmup"])
        expect(result.out).toContain(`--${flag}`);
  }
});
test("argument errors retain actionable details and filesystem errors include paths", async () => {
  for (const [args, message] of [
    [["get", base, "--foo"], "Unknown option '--foo'"],
    [
      ["batch", base, "--concurrency"],
      "Option '--concurrency' requires an argument",
    ],
    [["batch", base, "--query", ""], "Empty --query"],
    [["get", base, "--max-chars", "bad"], "Invalid --max-chars"],
    [
      ["batch", base, "--full", "--only-main"],
      "Conflicting --full and --only-main",
    ],
    [["get", base, "--http", "--js"], "Conflicting --http and --js"],
  ] as const) {
    const result = await cli([...args, "--json"]);
    expect(result.exit).toBe(2);
    expect(JSON.parse(result.out).error).toMatchObject({
      code: "USAGE",
      message: expect.stringContaining(message),
    });
  }
  for (const [file, code, message] of [
    [join(root, "missing.txt"), "ENOENT", "File not found"],
    [root, "EISDIR", "Expected a file, got directory"],
  ]) {
    const result = await cli(["batch", file, "--json"]);
    expect(result.exit).toBe(1);
    expect(JSON.parse(result.out).error).toEqual({
      code,
      message: `${message}: ${file}`,
    });
  }
  for (const [code, message] of [
    ["EACCES", "Permission denied"],
    ["ENOTDIR", "Path component is not a directory"],
  ])
    expect(
      failure(Object.assign(new Error(secret), { code, path: "/target" }))
        .error,
    ).toEqual({ code, message: `${message}: /target` });
  const refused = await cli([
    "get",
    "http://127.0.0.1:1/",
    "--http",
    "--allow-private-network",
    "--json",
  ]);
  expect(refused.exit).toBe(1);
  expect(JSON.parse(refused.out).error.message).toBe("Connection refused");
});
test("get escalates selected HTTP errors unless restricted to HTTP", async () => {
  for (const status of [403, 429, 503, 404]) {
    const result = await json(["get", `${base}/${status}`], 3);
    expect(result.acquisitionMode).toBe(
      status === 404 ? "http-markdown" : "browser",
    );
  }
  expect(await json(["get", base + "/403", "--http"], 3)).toMatchObject({
    status: 403,
    acquisitionMode: "http-markdown",
  });
}, 20000);

test("get defaults to HTTP, --js forces Obscura, and conflicting flags exit 2", async () => {
  const page = await json(["get", base, "--query", "orchards", "--redact-pii"]);
  expect(page.acquisitionMode).toBe("http-html");
  expect(page.highlights.count).toBe(1);
  expect(page.content).toContain("Orchards");
  expect(page.content).not.toContain("Fresh fruit");
  const full = await json(["get", base, "--redact-pii"]);
  expect(full.content).toContain("[REDACTED_EMAIL]");
  expect(JSON.stringify(full)).not.toContain("author@example.org");
  const http = await json(["get", base, "--http"]);
  expect(http.acquisitionMode).toBe("http-html");
  expect(http.content).toContain("Orchards");
  const before = reads;
  const browser = await json(["get", base, "--js", "--no-warmup"]);
  expect(browser.acquisitionMode).toBe("browser");
  expect(reads - before).toBe(1);
  const help = await cli(["get", "--help"]);
  expect(help.exit).toBe(0);
  expect(help.out).toContain("--http");
  expect(help.out).toContain("--no-warmup");
  expect(help.out).toContain("--js");
  const conflict = await cli(["get", base, "--http", "--js", "--json"]);
  expect(conflict.exit).toBe(2);
  expect(JSON.parse(conflict.out).error).toMatchObject({
    code: "USAGE",
    message: expect.stringContaining("Conflicting --http and --js"),
  });
}, 20000);
test("get redacts decoded email and secret URL query values", async () => {
  const page = await json([
    "get",
    `${base}/pii?email=bob@example.com&token=secret123`,
    "--redact-pii",
  ]);
  for (const key of ["url", "requestedUrl", "finalUrl"])
    for (const value of ["bob@example.com", "bob%40example.com", "secret123"])
      expect(page[key]).not.toContain(value);
});
test("schema extraction, baseline and diff", async () => {
  const args = ["get", base, "--schema", '{"name":{"selector":"h1"}}'];
  const page = await json([...args, "--save-baseline", "baseline.json"]);
  expect(page.json.name).toBe("Article /");
  const next = await json([...args, "--diff", "baseline.json"]);
  expect(next.diff.changes).toEqual([]);
});
test("get accepts bounded browser readiness", async () => {
  expect(
    (await json(["get", base + "/delayed", "--wait-until", "networkidle"]))
      .content,
  ).toContain("Delayed data");
  const traffic = await cli([
    "get",
    base + "/traffic",
    "--wait-until",
    "networkidle",
    "--timeout",
    "2200",
    "--allow-private-network",
    "--json",
  ]);
  expect(traffic.out).toContain("DEADLINE_EXCEEDED");
  expect((await cli(["get", base, "--wait-until", "invalid"])).exit).toBe(2);
}, 15000);
test("get escalates SPA shell to the local browser", async () => {
  const page = await json(["get", base + "/spa"]);
  expect(page.acquisitionMode).toBe("browser");
  expect(page.content).toContain("Rendered inside");
}, 15000);
test("preview saves the full file, 0 disables truncation", async () => {
  const args = ["get", base, "--allow-private-network", "--max-chars"];
  const { out, exit } = await cli([...args, "30"]);
  expect(exit).toBe(0);
  const match =
    /\[\[truncated: showing 30 of (\d+) chars; full content: (.*)\]\]/.exec(
      out,
    )!;
  expect(match[2]).toStartWith(join(root, "obx/runs/"));
  const full = await Bun.file(match[2]).text();
  expect(full.length).toBe(Number(match[1]));
  expect((await cli([...args, "0"])).out.trim()).toBe(full.trim());
});
test("inspect retains exit 3, invalid flags exit 2 and transport failure exits 1", async () => {
  const args = ["get", base + "/tiny", "--allow-private-network"];
  const result = await cli([...args, "--inspect"]);
  expect(result.exit).toBe(3);
  expect(result.out).toContain("small");
  expect((await cli(args)).out).toBe("");
  await json(["get", base, "--max-chars", "-1"], 2);
  await json(["get", "http://127.0.0.1:1/"], 1);
});
test("batch reads both a file and stdin with ordered duplicates and honest mixed exits", async () => {
  const urls = [base + "/a", base + "/b", base + "/a"];
  const input = urls.join("\n") + "\n";
  await Bun.write(join(root, "urls.txt"), input);
  for (const source of ["urls.txt", "-"]) {
    const batch = await json(["batch", source], 0, source === "-" ? input : "");
    expect(batch.items.map((item: { url: string }) => item.url)).toEqual(urls);
  }
  await json(["batch", "-"], 3, input + "bad\n");
  await json(["batch", "-"], 1, "bad\n");
});
test("batch resolves inline URLs, implicit stdin, comments, fragments and bare filenames", async () => {
  for (const urls of [[base + "/a"], [base + "/b", base + "/a", base + "/b"]]) {
    const batch = await json(["batch", ...urls]);
    expect(batch.items.map((item: { url: string }) => item.url)).toEqual(urls);
  }
  const input = `\n# URLs to read\n  # indented comment\n${base}/a#fragment\n\n${base}/b\n`;
  await Bun.write(join(root, "example.com"), input);
  for (const source of [[], ["-"], ["example.com"]]) {
    const batch = await json(["batch", ...source], 0, input);
    expect(batch.items).toHaveLength(2);
    expect(batch.items[0].requestedUrl).toBe(base + "/a#fragment");
    expect(batch.items[1].requestedUrl).toBe(base + "/b");
  }
  expect((await cli(["batch", base, "example.com", "--json"])).exit).toBe(2);
  expect((await cli(["batch", "--json"], "\n# nothing\n")).exit).toBe(2);
});
test("batch rejects empty TTY input immediately", async () => {
  const tty = process.stdin.isTTY;
  process.stdin.isTTY = true;
  try {
    await expect(runBatch([])).rejects.toMatchObject({ code: "USAGE" });
  } finally {
    process.stdin.isTTY = tty;
  }
});
test("out-dir emits only compact manifests for batch and crawl", async () => {
  for (const command of ["batch", "crawl"]) {
    const dir = join(root, `manifest-${command}`);
    const args = [command, base, "--out-dir", dir];
    if (command === "crawl") args.push("--max-pages", "1");
    for (const structured of [false, true]) {
      const result = await cli([
        ...args,
        "--allow-private-network",
        ...(structured ? ["--json"] : []),
      ]);
      expect(result.exit).toBe(0);
      const manifest = structured
        ? JSON.parse(result.out).data
        : JSON.parse(result.out);
      expect(manifest.outDir).toBe(dir);
      expect(manifest.status.counts).toMatchObject({ ok: 1, failed: 0 });
      expect(manifest.status.counts.total).toBeGreaterThanOrEqual(1);
      expect(manifest.items).toHaveLength(1);
      expect(manifest.items[0]).toMatchObject({
        url: base + "/",
        state: "ok",
        title: "Example",
      });
      expect(manifest.items[0][command === "batch" ? "index" : "depth"]).toBe(
        0,
      );
      expect(result.out).not.toContain('"content"');
      expect(result.out).not.toContain("Orchards");
      const page = await Bun.file(manifest.items[0].file).json();
      expect(page.recordId).toBe(manifest.items[0].recordId);
      expect(page.content).toContain("Orchards");
    }
  }
});
test("failed get preserves existing output unless inspection or JSON is requested", async () => {
  const file = join(root, "sentinel.txt");
  await Bun.write(file, "keep me");
  const get = (url: string, ...args: string[]) =>
    cli(["get", url, "--http", "--allow-private-network", "-o", file, ...args]);
  for (const [url, exit] of [
    ["http://127.0.0.1:1/", 1],
    [base + "/500", 3],
    [base + "/tiny", 3],
  ] as const) {
    expect((await get(url)).exit).toBe(exit);
    expect(await Bun.file(file).text()).toBe("keep me");
  }
  expect((await get(base + "/tiny", "--inspect")).exit).toBe(3);
  expect(await Bun.file(file).text()).toContain("small");
  expect((await get(base + "/500", "--json")).exit).toBe(3);
  expect(await Bun.file(file).json()).toMatchObject({
    ok: false,
    error: { code: "HTTP_ERROR" },
  });
});
test("failed output rename removes the staged file", async () => {
  const dir = mkdtempSync(join(root, "rename-"));
  const target = mkdtempSync(join(dir, "directory-"));
  const before = readdirSync(dir);
  const result = await cli([
    "get",
    base,
    "--allow-private-network",
    "-o",
    target,
  ]);
  expect(result.exit).toBe(1);
  expect(readdirSync(dir)).toEqual(before);
});
test("-o follows the serializer and preserves binary get downloads", async () => {
  for (const command of ["get", "batch", "crawl", "map", "search"]) {
    const file = join(root, `${command}-envelope.json`);
    const args =
      command === "search"
        ? [command, "orchards", "--engine", "exa"]
        : [command, base, ...(command === "crawl" ? ["--max-pages", "1"] : [])];
    const result = await cli([
      ...args,
      "--allow-private-network",
      "-o",
      file,
      "--json",
    ]);
    expect(result.exit).toBe(0);
    expect(result.out).toBe("");
    expect(await Bun.file(file).json()).toMatchObject({
      ok: true,
      command,
      data: expect.anything(),
    });
  }
  const textFile = join(root, "page.txt");
  expect(
    (await cli(["get", base, "--allow-private-network", "-o", textFile])).out,
  ).toBe("");
  expect(await Bun.file(textFile).text()).toContain("Orchards");
  const binaryDefaultFile = join(root, "download-default.png");
  const binaryDefault = await json([
    "get",
    base + "/download",
    "-o",
    binaryDefaultFile,
  ]);
  expect(binaryDefault.acquisitionMode).toBe("http-media");
  expect(binaryDefault.content).toBeUndefined();
  expect([...(await Bun.file(binaryDefaultFile).bytes())]).toEqual([
    137, 80, 78, 71, 13, 10, 26, 10,
  ]);
  const binaryFile = join(root, "download.png");
  const binary = await json([
    "get",
    base + "/download",
    "--http",
    "-o",
    binaryFile,
  ]);
  expect(binary.acquisitionMode).toBe("http-media");
  expect(binary.content).toBeUndefined();
  expect([...(await Bun.file(binaryFile).bytes())]).toEqual([
    137, 80, 78, 71, 13, 10, 26, 10,
  ]);
  const unusedState = join(root, "unused-state.sqlite");
  await json(["get", base, "--state-path", unusedState]);
  expect(await Bun.file(unusedState).exists()).toBe(false);
});
test("batch forwards run IDs, run deadlines and forced browser options", async () => {
  const batch = await json([
    "batch",
    base,
    "--run-id",
    "phase5-browser",
    "--run-timeout",
    "15000",
    "--js",
    "--format",
    "text",
    "--full",
    "--redact-pii",
  ]);
  expect(batch.runId).toBe("phase5-browser");
  expect(batch.items[0].acquisitionMode).toBe("browser");
  expect(batch.items[0].content).toContain("[REDACTED_EMAIL]");
  const timeout = await json(
    [
      "batch",
      base + "/a",
      "--run-id",
      "phase5-timeout",
      "--run-timeout",
      "1",
      "--js",
    ],
    1,
  );
  expect(timeout.runId).toBe("phase5-timeout");
  expect(timeout.status.status).toBe("cancelled");
  const timedOut = await cli([
    "batch",
    base + "/b",
    "--run-id",
    "phase5-timeout-message",
    "--run-timeout",
    "25",
    "--js",
    "--allow-private-network",
    "--json",
  ]);
  expect(timedOut.exit).toBe(1);
  expect(JSON.parse(timedOut.out).error).toMatchObject({
    code: "RUN_TIMEOUT",
    message: expect.stringContaining("timed out after 25ms"),
  });
}, 15000);
test("crawl and map stay HTTP-first by default but --js forces browser mode", async () => {
  const crawl = await json([
    "crawl",
    base,
    "--max-pages",
    "1",
    "--run-id",
    "crawl-js",
    "--js",
  ]);
  expect(crawl.items[0].acquisitionMode).toBe("browser");
  const mapped = await json(["map", base, "--js"]);
  expect(mapped.urls).toEqual([base + "/", base + "/a", base + "/b"]);
  const conflict = await cli(["crawl", base, "--http", "--js", "--json"]);
  expect(conflict.exit).toBe(2);
}, 20000);
test("NDJSON streams ordered batch items and crawl events with a final summary", async () => {
  for (const command of ["batch", "crawl"]) {
    const args =
      command === "batch"
        ? [command, base + "/b", base + "/a"]
        : [command, base, "--max-pages", "2"];
    const result = await cli([
      ...args,
      "--allow-private-network",
      "--ndjson",
      "--json",
    ]);
    expect(result.exit).toBe(0);
    const events = result.out
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events.map((event) => event.type)).toEqual([
      "item",
      "item",
      "summary",
    ]);
    expect(events[0].content).toContain("Orchards");
    expect(events[2]).toMatchObject({
      ok: true,
      exit: 0,
      runId: expect.any(String),
      status: { status: "completed", counts: { ok: 2 } },
    });
    if (command === "batch")
      expect(events.slice(0, 2).map((event) => event.index)).toEqual([0, 1]);
  }
  const failed = await cli(
    ["batch", "-", "--ndjson", "--allow-private-network"],
    `${base}\nbad\n`,
  );
  expect(failed.exit).toBe(3);
  expect(JSON.parse(failed.out.trim().split("\n").at(-1)!)).toMatchObject({
    type: "summary",
    ok: false,
    exit: 3,
    error: { code: "JOB_INCOMPLETE" },
  });
  const invalid = await cli(["batch", base, "--foo", "--ndjson"]);
  expect(JSON.parse(invalid.out)).toMatchObject({
    type: "summary",
    exit: 2,
    error: { code: "USAGE" },
  });
});
test("NDJSON compact manifests follow -o and replace an existing stream file", async () => {
  const file = join(root, "events.ndjson");
  const dir = join(root, "stream-pages");
  await Bun.write(file, "old trailing content".repeat(2000));
  const result = await cli([
    "batch",
    base,
    "--allow-private-network",
    "--ndjson",
    "--out-dir",
    dir,
    "-o",
    file,
  ]);
  expect(result.exit).toBe(0);
  expect(result.out).toBe("");
  const body = await Bun.file(file).text();
  const events = body
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(events.map((event) => event.type)).toEqual(["item", "summary"]);
  expect(body).not.toContain('"content"');
  expect(events[0].index).toBe(0);
  expect(typeof events[0].file).toBe("string");
  expect((await Bun.file(events[0].file).json()).content).toContain("Orchards");
});
test("NDJSON batch acknowledges each receipt only after its file and event are written", async () => {
  const statePath = join(root, "stream-ack.sqlite");
  const file = join(root, "stream-ack.ndjson");
  const runtime = createRuntime({ allowPrivateNetwork: true, statePath });
  const state = new StateDatabase(statePath);
  const job = runtime.batch([base + "/b", base + "/a"], {
    runId: "stream-ack",
  });
  let delivered = 0;
  try {
    const output = await collect(
      {
        ...job,
        ack(recordId) {
          const events = readFileSync(file, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
          expect(events.at(-1).type).toBe("summary");
          const event = events[delivered++];
          expect(event.recordId).toBe(recordId);
          expect(JSON.parse(readFileSync(event.file, "utf8")).recordId).toBe(
            recordId,
          );
          expect(
            state.db
              .query("SELECT state FROM requests WHERE record_id=?")
              .get(recordId),
          ).toEqual({ state: "committed" });
          job.ack(recordId);
        },
      },
      { ndjson: true, out: file, "out-dir": join(root, "stream-ack-pages") },
    );
    expect(output.exit).toBe(0);
    expect(delivered).toBe(2);
    expect(state.db.query("SELECT DISTINCT state FROM requests").all()).toEqual(
      [{ state: "acknowledged" }],
    );
  } finally {
    state.close();
    await runtime.close();
  }
});
test("NDJSON page sink failure emits a summary and leaves the item replayable", async () => {
  const statePath = join(root, "stream-failure.sqlite");
  const file = join(root, "stream-failure.ndjson");
  const blocker = join(root, "not-a-directory");
  await Bun.write(blocker, "blocked");
  let runtime = createRuntime({ allowPrivateNetwork: true, statePath });
  try {
    const output = await collect(
      runtime.batch([base + "/b"], { runId: "stream-failure" }),
      { ndjson: true, out: file, "out-dir": blocker },
    );
    expect(output.exit).toBe(1);
    expect(JSON.parse(await Bun.file(file).text())).toMatchObject({
      type: "summary",
      ok: false,
      runId: "stream-failure",
      exit: 1,
      error: { code: "ENOTDIR", message: expect.stringContaining(blocker) },
    });
  } finally {
    await runtime.close();
  }
  const state = new StateDatabase(statePath);
  try {
    expect(state.db.query("SELECT state,outcome FROM requests").all()).toEqual([
      { state: "committed", outcome: "ok" },
    ]);
  } finally {
    state.close();
  }
  const count = reads;
  runtime = createRuntime({ allowPrivateNetwork: true, statePath });
  try {
    const output = await collect(
      runtime.batch([base + "/b"], { runId: "stream-failure" }),
      { ndjson: true, out: file },
    );
    expect(output.exit).toBe(0);
    expect(reads).toBe(count);
    expect((await Bun.file(file).text()).trim().split("\n")).toHaveLength(2);
  } finally {
    await runtime.close();
  }
});
test("out-dir manifests follow the active file serializer without preview truncation", async () => {
  for (const structured of [false, true]) {
    const file = join(root, `file-manifest-${structured}.json`);
    const dir = join(root, `file-manifest-${structured}`);
    const result = await cli([
      "batch",
      base,
      "--allow-private-network",
      "--out-dir",
      dir,
      "--max-chars",
      "1",
      "-o",
      file,
      ...(structured ? ["--json"] : []),
    ]);
    expect(result.exit).toBe(0);
    expect(result.out).toBe("");
    const saved = await Bun.file(file).json();
    const manifest = structured ? saved.data : saved;
    expect(manifest).toMatchObject({
      outDir: dir,
      items: [{ state: "ok", file: expect.any(String) }],
    });
    expect(JSON.stringify(saved)).not.toContain('"content"');
  }
});
test("batch aggregate sink failure leaves receipts replayable", async () => {
  const statePath = join(root, "aggregate.sqlite");
  let runtime = createRuntime({
    allowPrivateNetwork: true,
    statePath,
  });
  try {
    await expect(
      collect(runtime.batch([base + "/a"], { runId: "aggregate" }), {
        out: root,
      }).then((output) => emit("batch", false, output)),
    ).rejects.toThrow();
  } finally {
    await runtime.close();
  }
  let state = new StateDatabase(statePath);
  try {
    expect(
      state.db
        .query("SELECT state,outcome FROM requests WHERE run_id=?")
        .get("aggregate"),
    ).toEqual({ state: "committed", outcome: "ok" });
  } finally {
    state.close();
  }

  const readsAfterFailure = reads;
  runtime = createRuntime({ allowPrivateNetwork: true, statePath });
  try {
    const output = await collect(
      runtime.batch([base + "/a"], { runId: "aggregate" }),
      { out: join(root, "aggregate.txt") },
    );
    await emit("batch", false, output);
  } finally {
    await runtime.close();
  }
  expect(reads).toBe(readsAfterFailure);
  state = new StateDatabase(statePath);
  try {
    expect(
      state.db
        .query("SELECT state,outcome FROM requests WHERE run_id=?")
        .get("aggregate"),
    ).toEqual({ state: "acknowledged", outcome: "ok" });
  } finally {
    state.close();
  }
});
test("map merges sitemap and anchors", async () => {
  const data = await json(["map", base]);
  expect(data.urls).toEqual([base + "/", base + "/a", base + "/b"]);
  await json(["map", "http://127.0.0.1:1/"], 1);
});
test("crawl resumes durable receipts by URL or run ID without refetching", async () => {
  const args = [
    "crawl",
    base,
    "--max-pages",
    "3",
    "--run-id",
    "fixture",
    "--include",
    "/(a|b)$",
    "--state-path",
    "crawl.sqlite",
  ];
  const run = await json(args);
  expect(run.items.length).toBe(3);
  const count = reads;
  const receipts = (items: { recordId: string }[]) =>
    items.toSorted((a, b) => a.recordId.localeCompare(b.recordId));
  expect(receipts((await json(args)).items)).toEqual(receipts(run.items));
  expect(
    receipts(
      (await json(["crawl", "fixture", "--state-path", "crawl.sqlite"])).items,
    ),
  ).toEqual(receipts(run.items));
  expect(reads).toBe(count);
});
test("search uses local SSE and fetches locally", async () => {
  const data = await json([
    "search",
    "apple",
    "orchards",
    "--top",
    "1",
    "--engine",
    "exa",
    "--fetch",
    "always",
  ]);
  expect(data.level).toBe("exa-keyless");
  expect(data.results[0].content).toContain("Orchards");
});
test("shot preserves the fitted phone viewport and requires paired Android overrides", async () => {
  const phone = ["shot", base + "/tiny", "--platform", "android"];
  for (const flags of [
    ["--width", "500"],
    ["--height", "700"],
    ["--no-stealth"],
  ]) {
    const result = await cli([...phone, ...flags, "--json"]);
    expect(result.exit).toBe(2);
    expect(JSON.parse(result.out).error.code).toBe("INVALID_OPTION");
  }
  const path = join(root, "phone.png");
  async function size(args: string[]) {
    await json([...args, "-o", path]);
    const header = readFileSync(path);
    return [header.readUInt32BE(16), header.readUInt32BE(20)];
  }
  const [width, height] = await size(phone);
  expect(Math.abs(width - 1082)).toBeLessThanOrEqual(1);
  expect(Math.abs(height - 2202)).toBeLessThanOrEqual(1);
  expect(await size([...phone, "--width", "500", "--height", "700"])).toEqual([
    500, 700,
  ]);
  expect(await size(["shot", base, "--width", "500"])).toEqual([500, 720]);
}, 20000);

test("shot PNG and PDF signatures", async () => {
  for (const pdf of [false, true]) {
    const path = join(root, pdf ? "shot.pdf" : "shot.png");
    await json([
      "shot",
      base,
      "-o",
      path,
      "--width",
      "640",
      "--height",
      "480",
      pdf ? "--pdf" : "--full-page",
    ]);
    expect([...(await Bun.file(path).slice(0, 4).bytes())]).toEqual(
      pdf ? [37, 80, 68, 70] : [137, 80, 78, 71],
    );
  }
}, 20000);
test("engine and doctor report versions without printing environment values", async () => {
  const engine = await json(["engine", "status"]);
  expect(engine.sha256).toMatch(/^[a-f0-9]{64}$/);
  const doctor = await json(["doctor"]);
  expect(doctor.engine.version).toBe(engine.version);
  expect(doctor.sqlite.healthy).toBe(true);
  expect(Object.values(doctor.env)).toEqual([true, true, true, true]);
});
test("identity add, list and rm never echo proxy credentials", async () => {
  const name = `test-${crypto.randomUUID().slice(0, 8)}`;
  await json([
    "identity",
    "add",
    name,
    "--proxy",
    `http://example:${secret}@127.0.0.1:1234`,
  ]);
  expect((await json(["identity", "list"])).output).toContain(name);
  await json(["identity", "rm", name]);
  expect((await json(["identity", "list"])).output).not.toContain(name);
});
test("collect reports JOB_CANCELLED instead of RUN_TIMEOUT on manual cancel", async () => {
  const runtime = createRuntime({
    allowPrivateNetwork: true,
    statePath: ":memory:",
  });
  try {
    const job = runtime.batch([base + "/a"], { runTimeoutMs: 60_000 });
    job.cancel();
    const result = await collect(job, { json: true, "run-timeout": "60000" });
    expect(result.exit).toBe(1);
    expect(result.error).toEqual({
      code: "JOB_CANCELLED",
      message: `Run ${job.runId} was cancelled`,
    });
  } finally {
    await runtime.close();
  }
});
