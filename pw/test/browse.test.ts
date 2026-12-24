import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BrowseSession,
  callSession,
  listSessions,
  stopAllSessions,
  stopSession,
} from "../src";

const tempDir = mkdtempSync(join(tmpdir(), "obx-browse-test-"));

function browseFixture() {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === "/page") {
        return new Response(
          `<!doctype html>
          <html>
            <head><title>Browse Fixture</title></head>
            <body>
              <main>
                <h1>Interactive Fixture</h1>
                <p>Orchards produce crisp apples in autumn. Contact grower@example.org for wholesale orders.</p>
                <div id="dups">
                  <button onclick="window.__hits.push('first')">Add</button>
                  <button onclick="window.__hits.push('second')">Add</button>
                </div>
                <label for="email">Email</label>
                <input id="email" type="text" />
                <select id="tier">
                  <option value="free">Free</option>
                  <option value="pro">Pro</option>
                </select>
                <button id="reveal" onclick="setTimeout(() => { document.getElementById('status').style.display='block'; document.getElementById('loading').style.display='none'; }, 60)">Reveal</button>
                <span id="loading">Loading...</span>
                <div id="status" style="display:none">Ready now</div>
                <a href="/other">Next Page</a>
              </main>
              <script>
                window.__hits = [];
                window.__mutations = 0;
                const observer = new MutationObserver((records) => {
                  window.__mutations += records.length;
                });
                observer.observe(document.documentElement, {
                  attributes: true,
                  childList: true,
                  subtree: true,
                });
              </script>
            </body>
          </html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      if (pathname === "/other") {
        return new Response(
          `<!doctype html>
          <html>
            <head><title>Other Page</title></head>
            <body><main><h1>Other Page</h1><p>Arrived at the second page with plenty of prose content.</p></main></body>
          </html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      return new Response("Not found", { status: 404 });
    },
  });
  return {
    origin: `http://127.0.0.1:${server.port}`,
    close: () => server.stop(true),
  };
}

const site = browseFixture();

afterAll(async () => {
  await stopAllSessions(tempDir);
  site.close();
  rmSync(tempDir, { recursive: true, force: true });
});

test("BrowseSession achieves zero DOM mutations across snapshot, duplicate-role click, and fill", async () => {
  const session = new BrowseSession({
    allowPrivateNetwork: true,
    statePath: ":memory:",
  });
  try {
    const opened = await session.open(site.origin + "/page");
    expect(opened.status).toBe(200);
    expect(opened.title).toBe("Browse Fixture");

    const fullSnap = await session.snapshot();
    expect(fullSnap.tree).toContain("[ref=@e1]");
    expect(fullSnap.refs.length).toBeGreaterThanOrEqual(4);

    const compact = await session.snapshot({ interactiveOnly: true });
    expect(compact.tree).toContain('@e1 [button] "Add"');
    expect(compact.tree).toContain('@e2 [button] "Add"');

    // Duplicate-role disambiguation: click second "Add" (@e2), then first (@e1).
    const addRefs = compact.refs.filter(
      (r) => r.role === "button" && r.name === "Add",
    );
    expect(addRefs).toHaveLength(2);
    expect(addRefs[0].nth).toBe(0);
    expect(addRefs[1].nth).toBe(1);

    await session.click(addRefs[1].ref);
    await session.click(addRefs[0].ref);

    const emailRef = compact.refs.find((r) => r.role === "textbox")!;
    await session.fill(emailRef.ref, "hello@example.com");

    const hits = await session.eval("window.__hits");
    expect(hits.value).toEqual(["second", "first"]);

    const emailVal = await session.eval(
      "document.getElementById('email').value",
    );
    expect(emailVal.value).toBe("hello@example.com");

    // Zero DOM mutations injected by snapshot/click/fill.
    const mutations = await session.eval("window.__mutations");
    expect(mutations.value).toBe(0);

    // Select, press, hover, scroll, wait, and JSON-safe eval.
    const tierRef = compact.refs.find((r) => r.role === "combobox")!;
    await session.select(tierRef.ref, "pro");
    expect(
      (await session.eval("document.getElementById('tier').value")).value,
    ).toBe("pro");

    await session.hover("#reveal");
    await session.click("#reveal");
    await session.wait({
      text: "Ready now",
      textGone: "Loading...",
      timeout: 5000,
    });
    await session.scroll("down", 200);

    const read = await session.read({ query: "orchards", redactPII: true });
    expect(read.quality.state).toBe("ok");
    expect(read.text).toContain("Orchards");
    expect(read.text).not.toContain("grower@example.org");

    // Epoch invalidation after navigation.
    await session.open(site.origin + "/other");
    await expect(session.click(addRefs[0].ref)).rejects.toMatchObject({
      code: "STALE_TARGET",
    });
  } finally {
    await session.close();
  }
}, 20000);

test("BrowseSession.act runs compound steps and enforces readOnly before any step executes", async () => {
  const session = new BrowseSession({
    allowPrivateNetwork: true,
    statePath: ":memory:",
  });
  try {
    // readOnly rejects mutating step up front before executing open!
    await expect(
      session.act(
        [
          { kind: "open", url: site.origin + "/page" },
          { kind: "click", target: "#reveal" },
        ],
        { readOnly: true },
      ),
    ).rejects.toMatchObject({ code: "READ_ONLY" });
    expect(session.url).toBeNull();

    // Valid read-only compound batch succeeds.
    const batch = await session.act(
      [
        { kind: "open", url: site.origin + "/page" },
        { kind: "snapshot", interactiveOnly: true },
        { kind: "scroll", direction: "down", amount: 100 },
        { kind: "read", query: "orchards" },
      ],
      { readOnly: true },
    );
    expect(batch.ok).toBe(true);
    expect(batch.steps).toHaveLength(4);
    expect(batch.steps[0].kind).toBe("open");
    expect(batch.steps[1].kind).toBe("snapshot");
  } finally {
    await session.close();
  }
}, 20000);

test("Browse daemon supports warm RPC, stale socket cleanup, and auto-idle shutdown", async () => {
  // Plant a stale socket + meta file and verify listSessions cleans it up.
  writeFileSync(join(tempDir, "stale-one.sock"), "");
  writeFileSync(
    join(tempDir, "stale-one.json"),
    JSON.stringify({
      name: "stale-one",
      pid: 999999,
      createdAt: "",
      idleTimeoutSec: 30,
      url: null,
    }),
  );
  expect(await listSessions(tempDir)).toEqual([]);

  // Start warm daemon with 1-second auto-idle timeout.
  const opened = (await callSession(
    "idle-test",
    "open",
    { url: site.origin + "/page" },
    {
      allowPrivateNetwork: true,
      statePath: ":memory:",
      idleTimeoutSec: 1,
      sessionDir: tempDir,
    },
  )) as { title: string };
  expect(opened.title).toBe("Browse Fixture");

  const active = await listSessions(tempDir);
  expect(active.map((s) => s.name)).toEqual(["idle-test"]);

  // Wait for auto-idle shutdown (>1s).
  const deadline = Date.now() + 4000;
  while ((await listSessions(tempDir)).length > 0 && Date.now() < deadline) {
    await Bun.sleep(100);
  }
  expect(await listSessions(tempDir)).toEqual([]);
  await stopSession("idle-test", tempDir);
}, 20000);
