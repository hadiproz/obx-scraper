import { expect, test } from "bun:test";
import { createObxCodeModeTools } from "../src/opencode-adapter";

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
    const batch = await call("batch", { urls: [base + "/a", base + "/b"] });
    expect(batch.output).toMatchObject([
      { url: base + "/a" },
      { url: base + "/b" },
    ]);
  } finally {
    if (old === undefined) delete Bun.env.EXA_MCP_URL;
    else Bun.env.EXA_MCP_URL = old;
    await obx.close();
    server.stop(true);
  }
});
