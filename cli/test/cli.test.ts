import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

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
      case "/mcp":
        return new Response(
          `data: {"method":"progress"}\n\ndata: ${JSON.stringify({ id: 1, result: { content: [{ type: "text", text: `Title: Example\nURL: ${origin}/a\nHighlights:\nSample result` }] } })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      case "/sitemap.xml":
        return new Response(
          `<urlset><url><loc>${origin}/b</loc></url></urlset>`,
        );
      case "/spa":
        return html(
          `Loading…<script>document.querySelector('main').textContent='Rendered inside the local browser.';/*${"x".repeat(3200)}*/</script>`,
        );
      case "/tiny":
        return html("small");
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
test("get static page, BM25 highlights and redaction", async () => {
  const page = await json(["get", base, "--query", "orchards", "--redact-pii"]);
  expect(page.acquisitionMode).toBe("http-html");
  expect(page.highlights.count).toBe(1);
  expect(page.content).toContain("Orchards");
  expect(page.content).not.toContain("Fresh fruit");
  const full = await json(["get", base, "--redact-pii"]);
  expect(full.content).toContain("[REDACTED_EMAIL]");
  expect(JSON.stringify(full)).not.toContain("author@example.org");
});
test("schema extraction, baseline and diff", async () => {
  const args = ["get", base, "--schema", '{"name":{"selector":"h1"}}'];
  const page = await json([...args, "--save-baseline", "baseline.json"]);
  expect(page.json.name).toBe("Article /");
  const next = await json([...args, "--diff", "baseline.json"]);
  expect(next.diff.changes).toEqual([]);
});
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
