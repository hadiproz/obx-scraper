import { afterAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BrowseSession,
  observePage,
  type BrowseStep,
  callSession,
  listSessions,
  stopAllSessions,
  stopSession,
} from "../src";

const tempDir = mkdtempSync(join(tmpdir(), "obx-browse-test-"));

function browseFixture() {
  let scriptLoads = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === "/slow-tab") {
        await Bun.sleep(450);
        return new Response("late tab");
      }
      if (pathname === "/matches") {
        return new Response("<p hidden>Result</p><p>Result</p><p>Result</p>", {
          headers: { "content-type": "text/html" },
        });
      }
      if (pathname === "/blocking") {
        return new Response(
          '<!doctype html><title>Pending</title><main id="marker">Pending</main><script src="/blocking.js"></script>',
          {
            headers: {
              "content-type": "text/html",
              "cache-control": "no-store",
            },
          },
        );
      }
      if (pathname === "/blocking.js") {
        const load = ++scriptLoads;
        await Bun.sleep(150);
        return new Response(
          `document.getElementById('marker').textContent = 'Ready ${load}'; document.title = 'Loaded ${load}';`,
          {
            headers: {
              "content-type": "application/javascript",
              "cache-control": "no-store",
            },
          },
        );
      }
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
      if (pathname === "/recon-page") {
        return new Response(
          `<!doctype html>
          <html>
            <head>
              <title>Recon Page</title>
            </head>
            <body>
              <main><h1>Recon Page</h1></main>
              <script src="/app.js"></script>
              <script>
                console.log("recon-hello");
                fetch("/api/items").then((r) => r.json());
              </script>
            </body>
          </html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      if (pathname === "/app.js") {
        return new Response("window.__loaded = true;", {
          headers: { "content-type": "application/javascript" },
        });
      }
      if (pathname === "/api/items") {
        return new Response(JSON.stringify({ items: [1, 2, 3] }), {
          headers: { "content-type": "application/json" },
        });
      }
      if (pathname === "/state-seed") {
        return new Response(
          `<!doctype html>
          <html>
            <head><title>State Seed</title></head>
            <body>
              <main>Seeded</main>
              <script>localStorage.setItem("theme", "dark");</script>
            </body>
          </html>`,
          {
            headers: {
              "content-type": "text/html; charset=utf-8",
              "set-cookie": "sid=abc123; Path=/",
            },
          },
        );
      }
      if (pathname === "/state-check") {
        return new Response(
          `<!doctype html>
          <html>
            <head><title>State Check</title></head>
            <body>
              <div id="cookie">${req.headers.get("cookie") ?? ""}</div>
              <div id="theme"></div>
              <script>document.getElementById("theme").textContent = localStorage.getItem("theme") || "";</script>
            </body>
          </html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      if (pathname === "/heal") {
        const drifted = new URL(req.url).searchParams.get("drifted") === "1";
        return new Response(
          `<!doctype html>
          <html>
            <head><title>Heal Page</title></head>
            <body>
              <main>
                <button id="${drifted ? "buy-v2" : "buy-v1"}" data-testid="checkout-btn" aria-label="Complete Purchase" onclick="window.__bought = true">Complete Purchase</button>
              </main>
            </body>
          </html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      if (pathname === "/huge-svg") {
        const svgs = Array.from(
          { length: 400 },
          (_, i) =>
            `<svg width="16" height="16"><g><path d="M0 0 L${i} ${i}"/><path d="M1 1 L2 2"/><circle cx="4" cy="4" r="2"/></g></svg>`,
        ).join("");
        const scripts = Array.from(
          { length: 40 },
          (_, i) =>
            `<script>window.__noise_${i} = "${"x".repeat(400)}";</script>`,
        ).join("");
        const nextPayload = JSON.stringify({
          props: {
            pageProps: {
              story: {
                body: [
                  {
                    text: "Embedded story paragraph preserved even when thousands of SVG and script nodes are skipped during fast capture.",
                  },
                ],
              },
            },
          },
        });
        const ldPayload = JSON.stringify({
          "@type": "NewsArticle",
          articleBody:
            "Structured ld+json article body preserved during fast capture.",
        });
        return new Response(
          `<!doctype html>
          <html>
            <head>
              <title>Huge SVG Portal</title>
              <style>${".noise { color: red; }\n".repeat(200)}</style>
              <script type="application/ld+json">${ldPayload}</script>
              <script id="__NEXT_DATA__" type="application/json">${nextPayload}</script>
            </head>
            <body>
              <main><h1>Huge SVG Portal</h1><p>Primary portal content rendered cleanly with plenty of prose.</p>${svgs}</main>
              ${scripts}
            </body>
          </html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      if (pathname === "/overlay") {
        return new Response(
          `<!doctype html>
          <html>
            <head>
              <title>Overlay Page</title>
              <style>
                #target-btn { position: fixed; top: 20px; left: 20px; width: 160px; height: 44px; z-index: 1; }
                #sticky-cover { position: fixed; top: 0; left: 0; width: 300px; height: 100px; background: rgba(0,0,0,0.4); z-index: 9999; }
              </style>
            </head>
            <body>
              <div id="sticky-cover" onclick="window.__coverHit = (window.__coverHit || 0) + 1">Sticky Header Overlay</div>
              <button id="target-btn" onclick="window.__overlayClicked = (window.__overlayClicked || 0) + 1">Covered Action</button>
            </body>
          </html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      if (pathname === "/carousel") {
        return new Response(
          `<!doctype html>
          <html>
            <head>
              <title>Carousel Page</title>
              <style>
                .track { position: relative; width: 400px; height: 80px; overflow: hidden; }
                .slide-offscreen { position: absolute; left: 5000px; top: 0; width: 200px; height: 40px; }
              </style>
            </head>
            <body>
              <div class="track">
                <a id="offscreen-link" class="slide-offscreen" href="/next" onclick="window.__carouselClicked = true">Offscreen Video Slide</a>
              </div>
            </body>
          </html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      if (pathname === "/status-link") {
        return new Response(
          '<!doctype html><html><head><title>Status Link</title></head><body><a href="/missing-page">Missing page</a></body></html>',
          { headers: { "content-type": "text/html" } },
        );
      }
      if (pathname === "/aria-keys") {
        return new Response(
          '<!doctype html><html><body><button>Save: Draft</button><div role="listbox" aria-label="Region"><div role="option">West</div></div></body></html>',
          { headers: { "content-type": "text/html" } },
        );
      }
      if (pathname === "/form") {
        return new Response(
          '<!doctype html><html><body><button>Main action</button><iframe id="child-frame" src="/child"></iframe></body></html>',
          { headers: { "content-type": "text/html" } },
        );
      }
      if (pathname === "/child") {
        return new Response(
          "<!doctype html><html><body><button>Child action</button></body></html>",
          {
            headers: { "content-type": "text/html" },
          },
        );
      }
      if (pathname === "/warmup/deep") {
        if (!req.headers.get("cookie")?.includes("warmed=yes"))
          return new Response("blocked", { status: 403 });
        return new Response(
          "<!doctype html><html><head><title>Warm</title></head><body><main>Warm retry succeeded with enough content to read.</main></body></html>",
          { headers: { "content-type": "text/html" } },
        );
      }
      if (pathname === "/") {
        return new Response("warm", {
          headers: { "set-cookie": "warmed=yes; Path=/" },
        });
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

test("observePage parses quoted YAML ARIA keys and listbox roles", async () => {
  const frame = {
    url: () => "http://fixture.test/",
    parentFrame: () => null,
  };
  const page = {
    mainFrame: () => frame,
    on() {},
    locator: () => ({
      ariaSnapshot: async () =>
        `- 'button "Save: Draft"'\n- 'link "Foo: Bar"':\n  - /url: "/foo"\n- listbox "Region"`,
    }),
  } as unknown as import("playwright-core").Page;
  const observation = await observePage(page);
  expect(
    observation.recipes.map(({ role, name, url }) => ({ role, name, url })),
  ).toEqual([
    { role: "button", name: "Save: Draft", url: undefined },
    { role: "link", name: "Foo: Bar", url: "/foo" },
    { role: "listbox", name: "Region", url: undefined },
  ]);
});

afterAll(async () => {
  await stopAllSessions(tempDir);
  site.close();
  rmSync(tempDir, { recursive: true, force: true });
});

test("external page close releases its lease and the session can reopen", async () => {
  const session = new BrowseSession({
    allowPrivateNetwork: true,
    statePath: ":memory:",
  });
  try {
    await session.open(site.origin + "/page");
    expect(session.stats()).toMatchObject({ pages: 1, activeLeases: 1 });
    await session["pages"][0].close();
    expect(session.stats()).toMatchObject({ pages: 0, activeLeases: 0 });
    const reopened = await session.open(site.origin + "/other");
    expect(reopened.title).toBe("Other Page");
    expect(session.stats()).toMatchObject({ pages: 1, activeLeases: 1 });
    expect((await session.snapshot()).tree).toContain("Other Page");
    await session.tabsClose();
    expect(session.stats()).toMatchObject({ pages: 1, activeLeases: 1 });
  } finally {
    await session.close();
  }
  expect(session.stats().activeLeases).toBe(0);
});

test("page setup failure closes the unpublished page and releases its lease", async () => {
  const session = new BrowseSession({
    allowPrivateNetwork: true,
    statePath: ":memory:",
  });
  const wire = session["wireManagedPage"];
  let failedPage: import("playwright-core").Page | undefined;
  try {
    session["wireManagedPage"] = (page) => {
      failedPage = page;
      throw new Error("wiring failed");
    };
    await expect(session.open(site.origin + "/page")).rejects.toThrow(
      "wiring failed",
    );
    expect(failedPage?.isClosed()).toBe(true);
    expect(session.stats()).toMatchObject({ pages: 0, activeLeases: 0 });
    session["wireManagedPage"] = wire;
    expect((await session.open(site.origin + "/other")).status).toBe(200);
    expect(session.stats().activeLeases).toBe(1);
  } finally {
    await session.close();
  }
});

test("open and reload wait for a blocking classic script after document commit", async () => {
  const session = new BrowseSession({
    allowPrivateNetwork: true,
    statePath: ":memory:",
  });
  try {
    const url = site.origin + "/blocking";
    for (const load of [1, 2]) {
      const result =
        load === 1
          ? await session.open(url, { warmup: false })
          : await session.reload();
      expect(result).toMatchObject({
        url,
        status: 200,
        title: `Loaded ${load}`,
      });
      expect(
        (await session.eval("document.getElementById('marker').textContent"))
          .value,
      ).toBe(`Ready ${load}`);
    }
  } finally {
    await session.close();
  }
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

    await session.wait({ ms: 120, timeout: 200 });
    await expect(session.wait({ ms: 200, timeout: 200 })).rejects.toThrow(
      "deadline",
    );
    const fullSnap = await session.snapshot();
    expect(fullSnap.tree).toContain("[ref=@e1]");
    expect(fullSnap.refs.length).toBeGreaterThanOrEqual(4);

    const compact = await session.snapshot({ interactiveOnly: true });
    expect(compact.tree).toContain('@e1 [button] "Add"');
    expect(compact.tree).toContain('@e2 [button] "Add"');
    const nextLink = compact.refs.find(
      (r) => r.role === "link" && r.name === "Next Page",
    );
    expect(nextLink?.url).toBe("/other");
    expect(compact.tree).toContain(
      `${nextLink!.ref} [link] "Next Page" -> /other`,
    );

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

test("browse tracks link navigation, matches URL substrings, and accepts interactive snapshots", async () => {
  const session = new BrowseSession({
    allowPrivateNetwork: true,
    statePath: ":memory:",
  });
  try {
    await session.open(site.origin + "/page");
    await session.wait({ url: "/page", timeout: 1000 });
    await session.wait({ url: "**/page", timeout: 1000 });
    const snap = await session.act([{ kind: "snapshot", interactive: true }]);
    const delta = await session.snapshot({
      interactiveOnly: true,
      delta: true,
    });
    expect(delta.mode).toBe("unchanged");
    expect(
      (snap.steps[0] as { result: { tree: string } }).result.tree,
    ).toContain("[link]");
    const link = (await session.snapshot({ interactive: true })).refs.find(
      (ref) => ref.name === "Next Page",
    )!;
    await session.click(link.ref);
    await session.wait({ url: "/other", timeout: 2000 });
    expect(session.url).toBe(site.origin + "/other");
    expect((await session.back()).url).toBe(site.origin + "/page");
    expect((await session.forward()).url).toBe(site.origin + "/other");
    await expect(
      session.snapshot({ interactive: true, interactiveOnly: false }),
    ).rejects.toMatchObject({ code: "INVALID_OPTION" });
  } finally {
    await session.close();
  }
}, 15000);

test("in-page history traversal preserves the guarded forward and back entries", async () => {
  const session = new BrowseSession({
    allowPrivateNetwork: true,
    statePath: ":memory:",
  });
  try {
    for (const path of ["/page", "/other", "/matches"])
      await session.open(site.origin + path);
    for (const [method, destination] of [
      ["back", "/other"],
      ["forward", "/matches"],
      ["back", "/other"],
    ]) {
      await session.eval(`history.${method}()`);
      await session.wait({ url: site.origin + destination, timeout: 2000 });
    }
    expect(await session.forward()).toMatchObject({
      navigated: true,
      url: site.origin + "/matches",
    });
    expect((await session.back()).url).toBe(site.origin + "/other");
    expect((await session.back()).url).toBe(site.origin + "/page");
  } finally {
    await session.close();
  }
}, 15000);

test("text waits check all visible matches even after a hidden first match", async () => {
  const session = new BrowseSession({
    allowPrivateNetwork: true,
    statePath: ":memory:",
  });
  try {
    await session.open(site.origin + "/matches");
    await session.wait({ text: "Result", timeout: 1000 });
    await session.eval("document.querySelectorAll('p')[1].hidden = true");
    await expect(
      session.wait({ textGone: "Result", timeout: 300 }),
    ).rejects.toThrow();
    await session.eval("document.querySelectorAll('p')[2].hidden = true");
    await session.wait({ textGone: "Result", timeout: 1000 });
  } finally {
    await session.close();
  }
}, 10000);

test("failed tabs new releases the lease and restores the previous non-last tab", async () => {
  const session = new BrowseSession({
    allowPrivateNetwork: true,
    statePath: ":memory:",
  });
  try {
    await session.open(site.origin + "/page");
    await session.tabsNew(site.origin + "/other");
    await session.tabsSwitch("t1");
    const before = await session.tabsList();
    await expect(
      session.tabsNew(site.origin + "/slow-tab", { timeoutMs: 150 }),
    ).rejects.toThrow();
    await Bun.sleep(500);
    expect(await session.tabsList()).toEqual(before);
    expect(session.stats()).toMatchObject({
      pages: 2,
      activeLeases: 2,
      activeIndex: 0,
    });
  } finally {
    await session.close();
  }
}, 10000);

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

    for (const invalid of [
      { kind: "unknown" },
      { kind: "fill", target: "#note" },
      { kind: "open", url: "invalid" },
      { kind: "wait", ms: "5" },
      { kind: "recon", limit: 201 },
      { kind: "click", target: "#go", force: "yes" },
    ]) {
      await expect(
        session.act([
          { kind: "open", url: site.origin + "/page" },
          invalid as BrowseStep,
        ]),
      ).rejects.toThrow("Step 1");
      expect(session.url).toBeNull();
    }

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

test("cold concurrent opens recover a dead owner and share one daemon and tab", async () => {
  const dir = mkdtempSync(join(tmpdir(), "obx-cold-"));
  const options = {
    sessionDir: dir,
    allowPrivateNetwork: true,
    statePath: ":memory:",
  };
  const lock = join(dir, "cold.lock");
  writeFileSync(lock, JSON.stringify({ pid: 99999999 }));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response(
        `<html><head><script>document.title=String(sessionStorage.count=Number(sessionStorage.count||0)+1)</script></head></html>`,
        { headers: { "content-type": "text/html" } },
      );
    },
  });
  const open = async () => {
    const result = (await callSession(
      "cold",
      "open",
      { url: server.url.href },
      options,
    )) as { title: string };
    const ping = (await callSession("cold", "ping", {}, options)) as {
      pid: number;
    };
    return { ...result, ...ping };
  };
  try {
    const pair = await Promise.all([open(), open()]);
    expect(pair.map((item) => item.title).sort()).toEqual(["1", "2"]);
    const { pid } = JSON.parse(readFileSync(lock, "utf8"));
    expect(pair.map((item) => item.pid)).toEqual([pid, pid]);
    expect(await listSessions(dir)).toMatchObject([{ name: "cold", pid }]);
    await expect(
      callSession(
        "cold",
        "open",
        { url: server.url.href },
        { ...options, allowPrivateNetwork: false },
      ),
    ).rejects.toMatchObject({ code: "SESSION_CONFIG_MISMATCH" });
  } finally {
    await stopSession("cold", dir);
    server.stop(true);
    expect(existsSync(lock)).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);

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

test("BrowseSession Phase 2: tabs, recon, shot, state persistence, and self-healing hints", async () => {
  const stateFile = join(tempDir, "storage-state.json");
  const hintDb = join(tempDir, "heal-hints.sqlite");
  const session = new BrowseSession({
    allowPrivateNetwork: true,
    statePath: hintDb,
  });
  try {
    // 1. Multi-tab management: open, new, list, switch, close (including closing last tab safely).
    await session.open(site.origin + "/page");
    const tab1 = await session.tabsNew(site.origin + "/other");
    expect(tab1.index).toBe(1);
    expect(tab1.title).toBe("Other Page");

    const listed = await session.tabsList();
    expect(listed.tabs).toHaveLength(2);
    expect(listed.activeIndex).toBe(1);

    await session.tabsSwitch(0);
    expect((await session.tabsList()).activeIndex).toBe(0);
    expect(session.url).toContain("/page");

    const closed1 = await session.tabsClose(1);
    expect(closed1.remaining).toBe(1);
    const closedLast = await session.tabsClose(0);
    expect(closedLast.remaining).toBe(1); // Safe fallback blank tab.

    // 2. Recon: network requests, API endpoint classification, console logs, and readOnly act support.
    await session.open(site.origin + "/recon-page");
    await session.wait({ ms: 150 });
    const recon = await session.recon({ limit: 50 });
    expect(recon.requests.some((r) => r.url.endsWith("/app.js"))).toBe(true);
    expect(recon.apiEndpoints.some((r) => r.url.endsWith("/api/items"))).toBe(
      true,
    );
    expect(recon.apiEndpoints.some((r) => r.url.endsWith("/app.js"))).toBe(
      false,
    );
    expect(recon.console.some((c) => c.text.includes("recon-hello"))).toBe(
      true,
    );
    const reconAct = await session.act([{ kind: "recon", limit: 20 }], {
      readOnly: true,
    });
    expect(reconAct.ok).toBe(true);

    // 3. Shot: viewport/fullPage, ref, selector, pdf, and conflicting options.
    await session.open(site.origin + "/page");
    await session.snapshot({ interactiveOnly: true });
    const fullPng = await session.shot({
      path: join(tempDir, "full.png"),
      fullPage: true,
    });
    expect(fullPng.format).toBe("png");
    expect(fullPng.bytes).toBeGreaterThan(100);

    const refPng = await session.shot({
      path: join(tempDir, "ref.png"),
      ref: "@e1",
    });
    expect(refPng.bytes).toBeGreaterThan(50);

    const selPng = await session.shot({
      path: join(tempDir, "sel.png"),
      selector: "#dups",
    });
    expect(selPng.bytes).toBeGreaterThan(50);

    const pdfShot = await session.shot({
      path: join(tempDir, "page.pdf"),
      pdf: true,
    });
    expect(pdfShot.format).toBe("pdf");
    expect(pdfShot.bytes).toBeGreaterThan(100);

    await expect(
      session.shot({ ref: "@e1", selector: "#dups" }),
    ).rejects.toMatchObject({ code: "INVALID_OPTION" });
    await expect(
      session.shot({ ref: "@e1", fullPage: true }),
    ).rejects.toMatchObject({ code: "INVALID_OPTION" });

    // 4. Storage state save.
    await session.open(site.origin + "/state-seed");
    const saved = await session.stateSave(stateFile);
    expect(saved.cookies).toBeGreaterThanOrEqual(1);
    expect(saved.origins).toBeGreaterThanOrEqual(1);

    // 5. SQLite self-healing hints: record on #buy-v1, then heal when drifted to #buy-v2.
    await session.open(site.origin + "/heal");
    await session.click("#buy-v1");
    expect((await session.eval("window.__bought")).value).toBe(true);

    // Reload same route with drifted ID (#buy-v1 -> #buy-v2).
    // Note: routeKey uses pathname + search, so mutate ID in-place on same route URL.
    await session.open(site.origin + "/heal");
    await session.eval("document.getElementById('buy-v1').id = 'buy-v2'");
    // With heal: false, #buy-v1 must fail.
    await expect(
      session.click("#buy-v1", { heal: false, timeoutMs: 800 }),
    ).rejects.toThrow();
    // With default heal: true, #buy-v1 self-heals to #buy-v2 via SQLite hint!
    await session.click("#buy-v1");
    expect((await session.eval("window.__bought")).value).toBe(true);
  } finally {
    await session.close();
  }

  // 4b. Load saved storage state in a brand-new session and verify cookie + localStorage round-trip.
  const restored = new BrowseSession({
    allowPrivateNetwork: true,
    statePath: ":memory:",
    storageStatePath: stateFile,
  });
  try {
    await restored.open(site.origin + "/state-check");
    const cookieText = (
      await restored.eval("document.getElementById('cookie').textContent")
    ).value;
    const themeText = (
      await restored.eval("document.getElementById('theme').textContent")
    ).value;
    expect(String(cookieText)).toContain("sid=abc123");
    expect(themeText).toBe("dark");
    await restored.eval("localStorage.removeItem('theme')");
    await restored.reload();
    expect(
      (await restored.eval("localStorage.getItem('theme')")).value,
    ).toBeNull();
    await restored.tabsNew(site.origin + "/state-check");
    expect(
      (await restored.eval("localStorage.getItem('theme')")).value,
    ).toBeNull();
  } finally {
    await restored.close();
  }
}, 25000);

test("fast capture skips SVG/script bloat while preserving __NEXT_DATA__/ld+json, and click recovers from overlays", async () => {
  const session = new BrowseSession({
    allowPrivateNetwork: true,
    statePath: ":memory:",
  });
  try {
    await session.open(site.origin + "/huge-svg");
    const t0 = performance.now();
    const read = await session.read();
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(2000);
    expect(read.text).toContain("Primary portal content");
    expect(read.rawHtml).toContain('id="__NEXT_DATA__"');
    expect(read.rawHtml).toContain('type="application/ld+json"');
    expect(read.rawHtml).not.toContain("<svg");
    expect(read.rawHtml).not.toContain("window.__noise_0");

    // Overlay-intercepted click recovers via force retry without hanging 30s, and supports explicit force: true.
    await session.open(site.origin + "/overlay");
    const snap = await session.snapshot({ interactiveOnly: true });
    const btnRef = snap.refs.find((r) => r.name === "Covered Action")!;
    const c0 = performance.now();
    await session.click(btnRef.ref, { timeoutMs: 3000 });
    expect(performance.now() - c0).toBeLessThan(3000);
    expect(
      (
        await session.eval(
          "(window.__overlayClicked || 0) + (window.__coverHit || 0)",
        )
      ).value,
    ).toBe(1);

    await session.click("#target-btn", { force: true, timeoutMs: 2000 });
    expect(
      (
        await session.eval(
          "(window.__overlayClicked || 0) + (window.__coverHit || 0)",
        )
      ).value,
    ).toBe(2);

    // Off-screen horizontal carousel link succeeds via horizontal scroll / DOM .click() fallback (both default and --force).
    await session.open(site.origin + "/carousel");
    const cSnap = await session.snapshot({ interactiveOnly: true });
    const slideRef = cSnap.refs.find(
      (r) => r.name === "Offscreen Video Slide",
    )!;
    await session.click(slideRef.ref, { timeoutMs: 4000 });
    await session.wait({ url: "**/next", timeout: 3000 });
    expect(session.url).toBe(site.origin + "/next");

    await session.open(site.origin + "/carousel");
    const cSnap2 = await session.snapshot({ interactiveOnly: true });
    const slideRef2 = cSnap2.refs.find(
      (r) => r.name === "Offscreen Video Slide",
    )!;
    await session.click(slideRef2.ref, { force: true, timeoutMs: 3000 });
    await session.wait({ url: "**/next", timeout: 3000 });
    expect(session.url).toBe(site.origin + "/next");
  } finally {
    await session.close();
  }
}, 20000);

test("browse never forces a second click after an ambiguous ref or CSS dispatch", async () => {
  const session = new BrowseSession({ statePath: ":memory:" });
  let calls = 0;
  const frame = {
    url: () => "https://fixture.test/",
    parentFrame: () => null,
    childFrames: () => [],
  };
  const locator = {
    ariaSnapshot: async () => '- button "Save"',
    nth: () => locator,
    first: () => locator,
    count: async () => 1,
    waitFor: async () => {},
    elementHandle: async () => locator,
    dispose: async () => {},
    evaluate: async () => true,
    click: async () => {
      calls++;
      throw Error(
        "waiting for element to be visible, enabled and stable\nperforming click action\nlost response",
      );
    },
  };
  const page = {
    url: frame.url,
    mainFrame: () => frame,
    on() {},
    isClosed: () => false,
    title: async () => "",
    locator: () => locator,
    getByRole: () => locator,
  };
  session["pages"].push(page as unknown as import("playwright-core").Page);
  try {
    await session.snapshot();
    for (const target of ["@e1", "#save"])
      await expect(
        session.click(target, { heal: false }),
      ).rejects.toMatchObject({ code: "ACTION_UNCERTAIN" });
    expect(calls).toBe(2);
  } finally {
    await session.close();
  }
});

test("browse keeps durable refs and parses quoted keys and listboxes", async () => {
  const session = new BrowseSession({
    allowPrivateNetwork: true,
    statePath: ":memory:",
  });
  try {
    await session.open(site.origin + "/page");
    const first = await session.snapshot({ interactiveOnly: true });
    const save = first.refs.find((ref) => ref.name === "Add")!;
    await session.eval(
      `document.querySelector('button').textContent = 'Renamed'`,
    );
    const second = await session.snapshot({ interactiveOnly: true });
    const renamed = second.refs.find((ref) => ref.name === "Renamed")!;
    expect(renamed.ref).not.toBe(save.ref);
    await expect(session.click(save.ref)).rejects.toMatchObject({
      code: "STALE_TARGET",
    });

    await session.open(site.origin + "/aria-keys");
    const aria = await session.snapshot({ interactiveOnly: true });
    expect(aria.refs[0].name).toBe("Save: Draft");
    expect(aria.refs.some((ref) => ref.role === "listbox")).toBe(true);
    const stable = await session.snapshot();
    expect(stable.refs).toEqual(aria.refs);
    expect(stable.tree).toContain("[ref=" + aria.refs[0].ref + "]");
    expect(
      (
        await session.eval(
          `(()=>{const old=document.querySelector('button');old.parentNode.replaceChild(old.cloneNode(true),old);return old!==document.querySelector('button')})()`,
        )
      ).value,
    ).toBe(true);
    expect((await session.snapshot()).refs[0].ref).not.toBe(aria.refs[0].ref);
  } finally {
    await session.close();
  }
});

test("browse tracks navigation status and warms deep 403s", async () => {
  const session = new BrowseSession({
    allowPrivateNetwork: true,
    statePath: ":memory:",
  });
  try {
    await session.open(site.origin + "/status-link");
    await session.click('a[href="/missing-page"]');
    expect((await session.read({ full: true })).status).toBe(404);

    await session.open(site.origin + "/warmup/deep", {
      timeoutMs: 10_000,
      warmup: false,
    });
    expect((await session.read({ full: true })).status).toBe(403);
    expect((await session.open(site.origin + "/warmup/deep")).status).toBe(200);
    expect((await session.read({ full: true })).status).toBe(200);
  } finally {
    await session.close();
  }
});

test("child refs are read-only for all actions and element screenshots", async () => {
  const frameSession = new BrowseSession({
    allowPrivateNetwork: true,
    statePath: ":memory:",
  });
  try {
    await frameSession.open(site.origin + "/form");
    const frameSnapshot = await frameSession.snapshot({
      interactiveOnly: true,
    });
    expect(frameSnapshot.url).toBe(site.origin + "/form");
    expect(frameSnapshot.refs.length).toBeGreaterThan(0);
    const child = frameSnapshot.refs.find(
      (ref) => ref.name === "Child action",
    )!;
    expect(child.frameIndex).toBeDefined();
    expect(child.readOnly).toBe(true);
    expect(frameSnapshot.tree).toContain("Child action");
    await expect(frameSession.click(child.ref)).rejects.toMatchObject({
      code: "CHILD_FRAME_ACTION_UNSUPPORTED",
    });
    await expect(frameSession.shot({ ref: child.ref })).rejects.toMatchObject({
      code: "CHILD_FRAME_ACTION_UNSUPPORTED",
    });
    for (const action of [
      () => frameSession.click(child.ref, { force: true }),
      () => frameSession.fill(child.ref, "x"),
      () => frameSession.press(child.ref, "Enter"),
      () => frameSession.hover(child.ref),
      () => frameSession.select(child.ref, "x"),
    ])
      await expect(action()).rejects.toMatchObject({
        code: "CHILD_FRAME_ACTION_UNSUPPORTED",
      });
  } finally {
    await frameSession.close();
  }
}, 30000);

test("daemon answers ping and lists sessions during a slow open while snapshot waits", async () => {
  const started = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      started.resolve();
      await Bun.sleep(2000);
      return new Response("<html><body><button>Loaded</button></body></html>", {
        headers: { "content-type": "text/html" },
      });
    },
  });
  const options = {
    sessionDir: tempDir,
    allowPrivateNetwork: true,
    idleTimeoutSec: 1,
  };
  try {
    const opening = callSession(
      "busy",
      "open",
      { url: server.url.href },
      options,
    );
    await Promise.race([started.promise, opening]);
    const start = performance.now();
    const ping = (await callSession("busy", "ping", {}, options)) as {
      pid: number;
      pong: boolean;
    };
    expect(ping.pong).toBe(true);
    expect(performance.now() - start).toBeLessThan(400);
    await expect(
      callSession(
        "busy",
        "eval",
        { expression: "window.late=true", timeoutMs: 75 },
        options,
      ),
    ).rejects.toMatchObject({ code: "DEADLINE_EXCEEDED" });
    expect(await listSessions(tempDir)).toMatchObject([
      { name: "busy", pid: ping.pid },
    ]);
    const snapshot = callSession(
      "busy",
      "snapshot",
      { interactiveOnly: true },
      options,
    );
    const [, result] = await Promise.all([opening, snapshot]);
    expect(result).toMatchObject({ tree: expect.stringContaining("Loaded") });
    await expect(
      callSession(
        "busy",
        "act",
        {
          steps: [
            { kind: "wait", ms: 75 },
            { kind: "wait", ms: 100 },
            { kind: "eval", expression: "window.late=true" },
          ],
          timeoutMs: 150,
        },
        options,
      ),
    ).rejects.toThrow("1/3 completed steps");
    expect(
      await callSession(
        "busy",
        "eval",
        { expression: "!!window.late" },
        options,
      ),
    ).toMatchObject({ value: false });
    expect(await listSessions(tempDir)).toMatchObject([{ pid: ping.pid }]);
  } finally {
    server.stop(true);
    await stopSession("busy", tempDir);
  }
}, 15000);

test("a missed ping cannot evict a live daemon or replace its socket", async () => {
  const options = { sessionDir: tempDir };
  const { pid } = (await callSession("paused", "ping", {}, options)) as {
    pid: number;
  };
  try {
    process.kill(pid, "SIGSTOP");
    try {
      expect(await listSessions(tempDir)).toMatchObject([
        { name: "paused", pid },
      ]);
      await expect(
        callSession("paused", "ping", {}, options),
      ).rejects.toMatchObject({ code: "SESSION_BUSY" });
    } finally {
      process.kill(pid, "SIGCONT");
    }
    expect(await callSession("paused", "ping", {}, options)).toMatchObject({
      pid,
    });
  } finally {
    await stopSession("paused", tempDir);
  }
}, 10000);

test("daemon round trips large multibyte requests and responses across socket chunks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "obx-large-rpc-"));
  try {
    await callSession(
      "large-rpc",
      "open",
      { url: site.origin + "/app" },
      { allowPrivateNetwork: true, sessionDir: dir, idleTimeoutSec: 30 },
    );
    const payload = "Selamat pagi, café 日本語🙂".repeat(30000);
    const t0 = performance.now();
    const res = (await callSession(
      "large-rpc",
      "eval",
      { expression: JSON.stringify(payload) },
      { sessionDir: dir, timeoutMs: 5000 },
    )) as { ok: boolean; value: string };
    expect(performance.now() - t0).toBeLessThan(5000);
    expect(res.ok).toBe(true);
    expect(res.value.includes("\uFFFD")).toBe(false);
    expect(res.value === payload).toBe(true);
  } finally {
    await stopAllSessions(dir);
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);
