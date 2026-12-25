import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { StateDatabase } from "@obx/core";
import { createObxCodeModeTools } from "../src/opencode-adapter";

function assertJsonValue(value: unknown, path = "$"): void {
  expect(value).not.toBeUndefined();
  if (value === null || typeof value !== "object") {
    if (typeof value === "number") expect(Number.isFinite(value)).toBe(true);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertJsonValue(item, `${path}[${index}]`));
    return;
  }
  for (const [key, item] of Object.entries(value))
    assertJsonValue(item, `${path}.${key}`);
}

test("Code Mode gates requests before execution and returns composable output", async () => {
  let requests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      requests++;
      if (req.method === "POST")
        return Response.json({
          id: 1,
          result: {
            structuredContent: {
              results: [{ url: new URL("/a", req.url).href, title: "Apple" }],
            },
          },
        });
      return new Response(
        `<html><body><main>${"Apple harvest is in autumn. ".repeat(10)}<a href="/a">See also</a></main></body></html>`,
        { headers: { "content-type": "text/html" } },
      );
    },
  });
  const base = `http://127.0.0.1:${server.port}`;
  const old = Bun.env.EXA_MCP_URL;
  Bun.env.EXA_MCP_URL = base + "/mcp";
  const obx = createObxCodeModeTools({
    allowPrivateNetwork: true,
    statePath: ":memory:",
  });
  const approved: string[] = [];
  const context = { sessionID: "s", messageID: "m", id: "t", agent: "a" };
  let denied = base + "/b";
  const tools = obx.tools({
    async assert(permission) {
      expect(permission.action).toBe("webfetch");
      expect(permission.save).toEqual([base, base + "/*"]);
      if (permission.resources[0] === denied) throw new Error("Denied");
      approved.push(...permission.resources);
    },
  });
  const call = (name: string, input: unknown) =>
    tools.find((tool) => tool.name === name)!.execute(input, context);
  try {
    await expect(
      call("batch", { urls: [base + "/a", base + "/b"] }),
    ).rejects.toThrow("Denied");
    denied = base + "/mcp";
    await expect(call("search", { query: "apple" })).rejects.toThrow("Denied");
    expect(requests).toBe(0);
    denied = "";
    const [page, map] = await Promise.all([
      call("get", { url: base + "/a#fragment" }),
      call("map", { url: base }),
    ]);
    expect(page.content).toContain("Apple");
    expect(page.output).toMatchObject({ ok: true, url: base + "/a" });
    expect(map.output).toMatchObject({ urls: [base + "/", base + "/a"] });
    expect(approved).not.toContain(base + "/a#fragment");
    const result = await call("search", { query: "apple", engine: "exa" });
    expect(result.output).toMatchObject({ level: "exa-keyless" });
    const batch = await call("batch", {
      urls: [base + "/a", base + "/b"],
      runId: "adapter-batch",
      runTimeoutMs: 5000,
    });
    expect(batch.output).toMatchObject({
      runId: "adapter-batch",
      status: { counts: { total: 2, ok: 2, partial: 0, failed: 0 } },
      items: [
        { index: 0, recordId: expect.any(String), url: base + "/a" },
        { index: 1, recordId: expect.any(String), url: base + "/b" },
      ],
    });
    for (const output of [page.output, map.output, result.output, batch.output])
      assertJsonValue(output);
  } finally {
    if (old === undefined) delete Bun.env.EXA_MCP_URL;
    else Bun.env.EXA_MCP_URL = old;
    await obx.close();
    server.stop(true);
  }
});

test("Code Mode batch retains safe actionable transport errors", async () => {
  const statePath = `/tmp/opencode/obx-adapter-errors-${crypto.randomUUID()}.sqlite`;
  const obx = createObxCodeModeTools({ allowPrivateNetwork: true, statePath });
  const tools = obx.tools({ async assert() {} });
  const tool = tools.find((tool) => tool.name === "batch")!;
  try {
    const result = await tool.execute(
      { urls: ["http://127.0.0.1:1/"] },
      { sessionID: "s", messageID: "m", id: "t" },
    );
    expect(result.output).toMatchObject({
      runId: expect.any(String),
      status: { counts: { total: 1, failed: 1 } },
      items: [
        {
          index: 0,
          recordId: expect.any(String),
          state: "failed",
          errors: [
            { code: "ACQUISITION_FAILED", message: "Connection refused" },
          ],
        },
      ],
    });
    const get = tools.find((candidate) => candidate.name === "get")!;
    await expect(
      get.execute(
        { url: "http://127.0.0.1:1/", http: true },
        { sessionID: "s", messageID: "m", id: "get" },
      ),
    ).rejects.toThrow(
      "[ACQUISITION_FAILED] Connection refused (http://127.0.0.1:1/)",
    );
    const state = new StateDatabase(statePath);
    try {
      expect(
        state.db.query("SELECT state,outcome FROM requests").all(),
      ).toEqual([{ state: "acknowledged", outcome: "failed" }]);
    } finally {
      state.close();
    }
  } finally {
    await obx.close();
    for (const suffix of ["", "-wal", "-shm"])
      rmSync(statePath + suffix, { force: true });
  }
});

test("oversized batch responses remain unacknowledged", async () => {
  const limit = 5 * 1024 * 1024;
  const body = "x".repeat(limit);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response(body, {
        headers: {
          "content-length": String(limit),
          "content-type": "text/plain",
        },
      });
    },
  });
  const base = `http://127.0.0.1:${server.port}`;
  const statePath = `${Bun.env.TMPDIR || "/tmp"}/obx-adapter-${crypto.randomUUID()}.sqlite`;
  const obx = createObxCodeModeTools({
    allowPrivateNetwork: true,
    statePath,
  });
  const tool = obx
    .tools({ async assert() {} })
    .find((candidate) => candidate.name === "batch")!;
  try {
    await expect(
      tool.execute(
        { urls: [base] },
        { sessionID: "s", messageID: "m", id: "t" },
      ),
    ).rejects.toThrow("RESPONSE_TOO_LARGE");
  } finally {
    await obx.close();
    server.stop(true);
  }
  const state = new StateDatabase(statePath);
  try {
    expect(state.db.query("SELECT state,outcome FROM requests").all()).toEqual([
      { state: "committed", outcome: "ok" },
    ]);
  } finally {
    state.close();
    rmSync(statePath, { force: true });
    rmSync(statePath + "-wal", { force: true });
    rmSync(statePath + "-shm", { force: true });
  }
});

test("Code Mode rejects aborted get, map, search, and batch calls", async () => {
  const obx = createObxCodeModeTools({
    allowPrivateNetwork: true,
    statePath: ":memory:",
  });
  const tools = obx.tools({ async assert() {} });
  const controller = new AbortController();
  controller.abort();
  const context = {
    sessionID: "s",
    messageID: "m",
    id: "t",
    signal: controller.signal,
  };
  const input = {
    get: { url: "http://127.0.0.1/" },
    map: { url: "http://127.0.0.1/" },
    search: { query: "anything" },
    batch: { urls: ["http://127.0.0.1/"] },
  };
  try {
    for (const [name, value] of Object.entries(input)) {
      const tool = tools.find((candidate) => candidate.name === name)!;
      await expect(tool.execute(value, context)).rejects.toThrow();
    }
  } finally {
    await obx.close();
  }
});

test("Code Mode propagates aborts through active get, map, search, and batch calls", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      await Bun.sleep(500);
      if (new URL(request.url).pathname === "/mcp")
        return Response.json({
          id: 1,
          result: { structuredContent: { results: [] } },
        });
      return new Response("<html><body><main>Slow</main></body></html>", {
        headers: { "content-type": "text/html" },
      });
    },
  });
  const base = `http://127.0.0.1:${server.port}`;
  const old = Bun.env.EXA_MCP_URL;
  Bun.env.EXA_MCP_URL = base + "/mcp";
  const obx = createObxCodeModeTools({
    allowPrivateNetwork: true,
    statePath: ":memory:",
  });
  const tools = obx.tools({ async assert() {} });
  const inputs = {
    get: { url: base + "/get" },
    map: { url: base + "/map" },
    search: { query: "slow", engine: "exa" },
    batch: { urls: [base + "/batch"] },
  };
  try {
    for (const [name, input] of Object.entries(inputs)) {
      const controller = new AbortController();
      const start = performance.now();
      const pending = tools
        .find((candidate) => candidate.name === name)!
        .execute(input, {
          sessionID: "s",
          messageID: "m",
          id: "t",
          signal: controller.signal,
        });
      setTimeout(() => controller.abort(), 50);
      await expect(pending).rejects.toThrow();
      expect(performance.now() - start).toBeLessThan(300);
    }
  } finally {
    if (old === undefined) delete Bun.env.EXA_MCP_URL;
    else Bun.env.EXA_MCP_URL = old;
    await obx.close();
    server.stop(true);
  }
});

test("Code Mode get and batch default to HTTP and respect explicit modes", async () => {
  const seen = new Set<string>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (/^\/(403|429|503|404|strict)$/.test(path) && !seen.has(path)) {
        seen.add(path);
        return new Response("busy", {
          status: path === "/strict" ? 403 : Number(path.slice(1)),
        });
      }
      return new Response(
        `<html><head><title>Example</title></head><body><main>${"Static page content. ".repeat(12)}</main></body></html>`,
        { headers: { "content-type": "text/html" } },
      );
    },
  });
  const base = `http://127.0.0.1:${server.port}`;
  const obx = createObxCodeModeTools({
    allowPrivateNetwork: true,
    statePath: ":memory:",
  });
  const tools = obx.tools({ async assert() {} });
  const context = { sessionID: "s", messageID: "m", id: "t" };
  const get = tools.find((tool) => tool.name === "get")!;
  const batch = tools.find((tool) => tool.name === "batch")!;
  try {
    const page = await get.execute({ url: base + "/a" }, context);
    expect(page.output).toMatchObject({
      ok: true,
      acquisitionMode: "http-html",
    });
    assertJsonValue(page.output);
    for (const status of [403, 429, 503]) {
      const result = await get.execute({ url: `${base}/${status}` }, context);
      expect(result.output).toMatchObject({ acquisitionMode: "browser" });
      assertJsonValue(result.output);
    }
    await expect(get.execute({ url: base + "/404" }, context)).rejects.toThrow(
      "404",
    );
    await expect(
      get.execute({ url: base + "/strict", http: true }, context),
    ).rejects.toThrow("403");
    const http = await get.execute({ url: base + "/a", http: true }, context);
    expect(http.output).toMatchObject({
      ok: true,
      acquisitionMode: "http-html",
    });
    assertJsonValue(http.output);
    const noJs = await get.execute({ url: base + "/a", js: false }, context);
    expect(noJs.output).toMatchObject({
      ok: true,
      acquisitionMode: "http-html",
    });
    assertJsonValue(noJs.output);
    await expect(
      get.execute({ url: base + "/a", js: true, http: true }, context),
    ).rejects.toThrow("[USAGE] Conflicting js and http");
    const batchResult = await batch.execute(
      { urls: [base + "/a"], runId: "adapter-http-batch" },
      context,
    );
    expect(batchResult.output).toMatchObject({
      items: [{ acquisitionMode: "http-html" }],
    });
    assertJsonValue(batchResult.output);
    const warmed = await get.execute(
      { url: base + "/a", js: true, warmup: false },
      context,
    );
    expect(warmed.output).toMatchObject({
      ok: true,
      acquisitionMode: "browser",
    });
    assertJsonValue(warmed.output);
  } finally {
    await obx.close();
    server.stop(true);
  }
}, 20000);
