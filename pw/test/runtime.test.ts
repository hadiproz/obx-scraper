import { afterAll, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { createRuntime } from "../src";
import { fixtureServer } from "./fixture-server";
import { outcome } from "../src/runtime/result";

const site = fixtureServer();
const local = { allowPrivateNetwork: true };
afterAll(() => site.close());

test("transport failures expose only curated causes, including wrapped errors", () => {
  for (const [code, message] of Object.entries({
    ECONNREFUSED: "Connection refused",
    ENOTFOUND: "Host not found",
    ETIMEDOUT: "Connection timed out",
    ECONNRESET: "Connection reset",
  })) {
    const cause = Object.assign(
      new Error("secret header value and #private-selector"),
      { code },
    );
    for (const error of [cause, { cause }, { cause: { cause } }]) {
      const result = outcome(
        "https://example.org/",
        performance.now(),
        [],
        [],
        undefined,
        error,
      );
      expect(result.errors).toEqual([{ code: "ACQUISITION_FAILED", message }]);
      expect(JSON.stringify(result)).not.toContain("secret");
      expect(JSON.stringify(result)).not.toContain("private-selector");
    }
  }
  const cyclic: { cause?: unknown } = {};
  cyclic.cause = cyclic;
  const result = outcome(
    "https://example.org/",
    performance.now(),
    [],
    [],
    undefined,
    cyclic,
  );
  expect(result.errors[0].message).toBe(
    "Unable to acquire the requested source",
  );
});

test("HTTP decoding honors BOM, header and HTML charset precedence and reports data loss", async () => {
  let body = new Uint8Array();
  let type = "";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(body, { headers: { "content-type": type } }),
  });
  const runtime = createRuntime(local);
  const read = (bytes: number[], contentType: string) => {
    body = Uint8Array.from(bytes);
    type = contentType;
    return runtime.scrape({ url: server.url.href, httpOnly: true });
  };
  try {
    for (const [label, bytes, expected] of [
      ["Shift_JIS", [0x93, 0xfa, 0x96, 0x7b], "日本"],
      ["ISO-8859-1", [0x63, 0x61, 0x66, 0xe9], "café"],
    ] as const) {
      for (const [type, meta] of [
        [`text/html; charset="${label}"`, '<meta charset="utf-8">'],
        ["text/html", `<meta charset="${label}">`],
        [
          "text/html",
          `<meta content="text/html; charset=${label}" http-equiv="Content-Type">`,
        ],
      ]) {
        const result = await read(
          [
            ...Buffer.from(`<html><head>${meta}</head><body><main>`),
            ...bytes,
            ...Buffer.from("</main></body></html>"),
          ],
          type,
        );
        expect(result.content.rawHtml).toContain(`<main>${expected}</main>`);
        expect(result.content.rawHtml).not.toContain("\uFFFD");
      }
    }
    for (const bytes of [
      [0xef, 0xbb, 0xbf, 0xc3, 0xa9],
      [0xff, 0xfe, 0xe9, 0],
      [0xfe, 0xff, 0, 0xe9],
    ]) {
      expect(
        (await read(bytes, "text/plain; charset=Shift_JIS")).content.text,
      ).toBe("é");
    }
    const unsupported = await read(
      [0xc3, 0xa9],
      "text/plain; charset=unknown-test",
    );
    expect(unsupported.content.text).toBe("é");
    expect(unsupported.warnings.join()).toContain("Unsupported charset");
    expect((await read([0xff], "text/plain")).warnings.join()).toContain(
      "Lossy decoding",
    );
  } finally {
    server.stop(true);
    await runtime.close();
  }
});

test("static, invalid and oversized requests finish without spawning a browser", async () => {
  const runtime = createRuntime(local);
  try {
    const result = await runtime.scrape({ url: site.origin + "/static" });
    expect(result).toMatchObject({
      version: 1,
      ok: true,
      state: "ok",
      status: 200,
      acquisitionMode: "http-html",
      content: { text: "Complete & public café.", title: "Fixture & test" },
    });
    expect(result.source.transportBytes).toBe(
      new TextEncoder().encode(result.content.rawHtml).length,
    );
    const invalid = await runtime.scrape({
      url: "http://username:secret@localhost/",
    });
    expect(invalid.errors[0].code).toBe("INVALID_URL");
    expect(JSON.stringify(invalid)).not.toContain("secret");
    const large = await runtime.scrape({
      url: site.origin + "/large",
      maxBytes: 64,
    });
    expect(large.errors[0].code).toBe("BODY_TOO_LARGE");
    expect(runtime.stats().browserSpawns).toBe(0);
  } finally {
    await runtime.close();
  }
});

test("HTTP-only overrides rendering hints and only selected errors trigger fallback", async () => {
  const runtime = createRuntime(local);
  try {
    const url = site.origin + "/status?code=403&body=busy";
    const conflict = await runtime.scrape({ url, js: true, httpOnly: true });
    expect(conflict.errors[0].code).toBe("INVALID_OPTION");
    await expect(runtime.openPage({ url, httpOnly: true })).rejects.toThrow(
      "openPage requires a browser",
    );
    expect(
      await runtime.scrape({ url, httpOnly: true, waitUntil: "load" }),
    ).toMatchObject({ status: 403, acquisitionMode: "http-markdown" });
    for (const status of [404, 410, 500]) {
      expect(
        await runtime.scrape({
          url: site.origin + `/status?code=${status}&body=missing`,
        }),
      ).toMatchObject({ status, acquisitionMode: "http-markdown" });
    }
    expect(runtime.stats().browserSpawns).toBe(0);
    for (const status of [403, 429, 503]) {
      expect(
        await runtime.scrape({
          url: site.origin + `/status?code=${status}&body=busy`,
          warmup: false,
        }),
      ).toMatchObject({
        acquisitionMode: "browser",
        warnings: [`http-${status}`],
      });
    }
  } finally {
    await runtime.close();
  }
});

test("identity and storage scoped static requests use browser acquisition", async () => {
  const identityRuntime = createRuntime({
    ...local,
    identity: "phase4-test-identity",
  });
  try {
    const identityResult = await identityRuntime.scrape({
      url: site.origin + "/static",
    });
    // The test environment has no registered identity, so browser startup is
    // the observable proof that identity-scoped acquisition selected the engine.
    expect(identityResult.errors[0].code).toBe("ENGINE_START_FAILED");
  } finally {
    await identityRuntime.close();
  }
  const storageDir = `/tmp/opencode/obx-storage-test-${crypto.randomUUID()}`;
  const runtime = createRuntime({
    ...local,
    storageDir,
  });
  try {
    const result = await runtime.scrape({ url: site.origin + "/static" });
    expect(result.acquisitionMode).toBe("browser");
    expect(runtime.stats().browserSpawns).toBe(1);
  } finally {
    await runtime.close();
    rmSync(storageDir, { recursive: true, force: true });
  }
});

test("compiler output truncation produces partial results and bypasses cache", async () => {
  let hits = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      hits++;
      return new Response(
        `<html><body><main>${"useful article content ".repeat(190000)}</main></body></html>`,
        { headers: { "content-type": "text/html" } },
      );
    },
  });
  const runtime = createRuntime({ ...local, statePath: ":memory:" });
  const request = {
    url: server.url.href,
    onlyMainContent: false,
    maxAgeMs: 60_000,
  };
  try {
    const first = await runtime.scrape(request);
    const second = await runtime.scrape(request);
    for (const result of [first, second])
      expect(result).toMatchObject({
        state: "partial",
        source: { truncated: true },
        warnings: ["OUTPUT_TRUNCATED"],
      });
    expect(first.quality?.reason).toBe("OUTPUT_TRUNCATED");
    expect(hits).toBe(2);
  } finally {
    await runtime.close();
    server.stop(true);
  }
});

test("HTML negotiation preserves structured SPA escalation and static matches", async () => {
  const table = "<table><tr><th>Fruit</th></tr><tr><td>Apple</td></tr></table>";
  const hits: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      hits.push(`${path} ${req.headers.get("accept")}`);
      return new Response(
        `<html><title>Fruit catalog</title><body>${path === "/static" ? table : ""}<script>document.body.innerHTML = '<p>Fresh orchard produce available today.</p>${table}'</script></body></html>`,
        { headers: { "content-type": "text/html" } },
      );
    },
  });
  const runtime = createRuntime({ ...local, probeMarkdownSiblings: true });
  const request = { url: server.url.href, includeTables: true };
  try {
    expect(await runtime.scrape({ ...request, httpOnly: true })).toMatchObject({
      acquisitionMode: "http-html",
    });
    expect(
      await runtime.scrape({
        ...request,
        url: request.url + "static",
        format: "json",
      }),
    ).toMatchObject({ acquisitionMode: "http-html", state: "ok" });
    expect(hits).toEqual([
      expect.stringMatching(/^\/ text\/html/),
      expect.stringMatching(/^\/static text\/html/),
    ]);
    expect(runtime.stats().browserSpawns).toBe(0);
    for (const format of [undefined, "json"] as const) {
      const result = await runtime.scrape({ ...request, format });
      expect(result).toMatchObject({
        state: "ok",
        acquisitionMode: "browser",
        warnings: ["thin-shell"],
      });
      expect(result.content.tables).toHaveLength(1);
    }
  } finally {
    await runtime.close();
    server.stop(true);
  }
}, 15000);

test("parallel SPA escalation and repeated calls share a single owned engine", async () => {
  const runtime = createRuntime(local);
  const scrape = () => runtime.scrape({ url: site.origin + "/spa" });
  try {
    const parallel = await Promise.all([scrape(), scrape()]);
    for (const result of [...parallel, await scrape()]) {
      expect(result).toMatchObject({
        state: "ok",
        acquisitionMode: "browser",
        content: { text: "Rendered /spa" },
        source: { transportBytes: null },
        warnings: ["thin-shell"],
      });
    }
    expect(runtime.stats()).toMatchObject({
      browserSpawns: 1,
      cdpConnections: 1,
      activeLeases: 0,
    });
    const limited = await runtime.scrape({
      url: site.origin + "/large",
      js: true,
      maxBytes: 256,
    });
    expect(limited).toMatchObject({
      ok: false,
      state: "partial",
      source: { truncated: true },
    });
  } finally {
    await runtime.close();
  }
  expect(runtime.stats().pid).toBeNull();
  expect((await scrape()).errors[0].code).toBe("RUNTIME_CLOSED");
});

test("global deadline covers HTTP, escalation and browser wait without replenishment", async () => {
  const runtime = createRuntime(local);
  try {
    const slow = await runtime.scrape({
      url: site.origin + "/slow",
      timeoutMs: 50,
    });
    expect(slow.errors[0].code).toBe("DEADLINE_EXCEEDED");
    await runtime.scrape({ url: site.origin + "/static", js: true });
    const result = await runtime.scrape({
      url: site.origin + "/delayed-spa",
      timeoutMs: 300,
    });
    expect(result.errors[0].code).toBe("DEADLINE_EXCEEDED");
    expect(result.warnings).toContain("thin-shell");
    expect(result.timingMs).toBeLessThan(450);
  } finally {
    await runtime.close();
  }
});

test("browser navigation cancellation closes the page promptly", async () => {
  const runtime = createRuntime(local);
  const controller = new AbortController();
  const start = performance.now();
  const pending = runtime.scrape(
    { url: site.origin + "/slow", js: true, timeoutMs: 5000 },
    controller.signal,
  );
  setTimeout(() => controller.abort(), 50);
  try {
    const result = await pending;
    expect(result.errors[0].code).toBe("DEADLINE_EXCEEDED");
    expect(performance.now() - start).toBeLessThan(300);
  } finally {
    await runtime.close();
  }
});

test("runtime close aborts and drains in-flight execution before closing state", async () => {
  const runtime = createRuntime(local);
  const pending = runtime.scrape({
    url: site.origin + "/slow",
    js: true,
    timeoutMs: 5000,
  });
  await Bun.sleep(30);
  await runtime.close();
  const result = await pending;
  expect(result.errors[0].code).toBe("DEADLINE_EXCEEDED");
});

test("admission bounds per-host HTTP and browser work and expires queued waiters", async () => {
  let active = 0;
  let peak = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      peak = Math.max(peak, ++active);
      await Bun.sleep(100);
      active--;
      return new Response(
        "<!doctype html><html><body><main>Enough content for a complete fixture page.</main><script>document.title='ready'</script></body></html>",
        { headers: { "content-type": "text/html" } },
      );
    },
  });
  const url = server.url.origin + "/page";
  let runtime = createRuntime({
    ...local,
    maxHttpConcurrency: 8,
    maxBrowserConcurrency: 2,
    maxHostConcurrency: 1,
  });
  try {
    const one = runtime.scrape({ url });
    const queuedController = new AbortController();
    const queued = runtime.scrape(
      { url, timeoutMs: 50 },
      queuedController.signal,
    );
    const [first, second] = await Promise.all([one, queued]);
    expect(first.state).toBe("ok");
    expect(second.errors[0].code).toBe("DEADLINE_EXCEEDED");
    expect(peak).toBe(1);

    await runtime.close();
    runtime = createRuntime({
      ...local,
      maxHttpConcurrency: 8,
      maxBrowserConcurrency: 2,
      maxHostConcurrency: 4,
    });
    peak = 0;
    const pages = await Promise.all(
      Array.from({ length: 4 }, () => runtime.scrape({ url, js: true })),
    );
    expect(pages.every((result) => result.state === "ok")).toBe(true);
    expect(peak).toBeLessThanOrEqual(2);
  } finally {
    await runtime.close();
    server.stop(true);
  }
});

test("persistent challenge pages escalate once and retain failure evidence", async () => {
  const runtime = createRuntime(local);
  try {
    const challenge = await runtime.scrape({ url: site.origin + "/cf-always" });
    expect(challenge).toMatchObject({
      state: "failed",
      status: 403,
      acquisitionMode: "browser",
      warnings: ["cf-challenge"],
    });
    const gate = await runtime.scrape({ url: site.origin + "/bot" });
    expect(gate).toMatchObject({
      state: "failed",
      status: 200,
      acquisitionMode: "browser",
      warnings: ["bot-block"],
    });
    expect(gate.errors[0].code).toBe("BOT_BLOCKED");
    expect(runtime.stats().browserSpawns).toBe(1);
  } finally {
    await runtime.close();
  }
});

test("browser auto-warmup retries a 403 deep path after visiting the origin", async () => {
  const blockedRuntime = createRuntime(local);
  try {
    const blocked = await blockedRuntime.scrape({
      url: site.origin + "/warmup-protected",
      js: true,
      warmup: false,
      warmupDelayMs: 10,
    });
    expect(blocked.state).toBe("failed");
    expect(blocked.status).toBe(403);
  } finally {
    await blockedRuntime.close();
  }
  const runtime = createRuntime(local);
  try {
    const warmed = await runtime.scrape({
      url: site.origin + "/warmup-protected",
      js: true,
      warmupDelayMs: 10,
    });
    expect(warmed).toMatchObject({
      state: "ok",
      status: 200,
      acquisitionMode: "browser",
    });
    expect(warmed.content.text).toContain("Warmed content");
    expect(site.hits.map((hit) => hit.path)).toContain("/");
  } finally {
    await runtime.close();
  }
}, 20000);

test("browser warmup uses post-redirect origin, isolates warmup failures, respects explicit delay, and avoids double capture", async () => {
  const targetHits: { path: string; referer: string | null }[] = [];
  const targetServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      targetHits.push({
        path: pathname,
        referer: request.headers.get("referer"),
      });
      if (pathname === "/") {
        return new Response(
          "<!doctype html><html><head><title>Target home</title></head><body><main>Home</main></body></html>",
          {
            headers: {
              "content-type": "text/html; charset=utf-8",
              "set-cookie": "target_warmed=1; Path=/",
            },
          },
        );
      }
      if (pathname === "/deep") {
        if ((request.headers.get("cookie") ?? "").includes("target_warmed=1")) {
          return new Response(
            "<!doctype html><html><head><title>Target deep</title></head><body><main>Cross-origin warmed target content with plenty of prose to pass checks.</main></body></html>",
            { headers: { "content-type": "text/html; charset=utf-8" } },
          );
        }
        return new Response(
          "<!doctype html><html><head><title>Access denied</title></head><body><main>Blocked</main></body></html>",
          {
            status: 403,
            headers: { "content-type": "text/html; charset=utf-8" },
          },
        );
      }
      if (pathname === "/count-capture") {
        return new Response(
          `<!doctype html><html><head><title>Single capture</title></head><body><main>Enough content on this deep page to pass quality checks without issues.</main><script>
            setTimeout(()=>document.querySelector("main").textContent="Updated deep page",120);
            window.__walks = 0;
            const desc = Object.getOwnPropertyDescriptor(Node.prototype, "firstChild");
            Object.defineProperty(document, "firstChild", {
              get() {
                window.__walks++;
                if (document.body) document.body.dataset.walks = String(window.__walks);
                return desc.get.call(this);
              }
            });
          </script></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      return new Response("missing", { status: 404 });
    },
  });
  let redirectorHits = 0;
  const redirector = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      redirectorHits++;
      return new Response(null, {
        status: 302,
        headers: { location: `http://127.0.0.1:${targetServer.port}/deep` },
      });
    },
  });
  const brokenRoot = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/") {
        return new Response(null, {
          status: 302,
          headers: { location: "/" },
        });
      }
      return new Response(
        "<!doctype html><html><head><title>Blocked page</title></head><body><main>Original inspectable 403 body</main></body></html>",
        {
          status: 403,
          headers: { "content-type": "text/html; charset=utf-8" },
        },
      );
    },
  });
  const runtime = createRuntime(local);
  try {
    // 1. Cross-origin redirect warms up the post-redirect origin (not the redirector) and respects explicit warmupDelayMs > 1500.
    const started = performance.now();
    const redirected = await runtime.scrape({
      url: `http://127.0.0.1:${redirector.port}/go`,
      js: true,
      warmupDelayMs: 1600,
    });
    expect(performance.now() - started).toBeGreaterThanOrEqual(1550);
    expect(redirected).toMatchObject({
      state: "ok",
      status: 200,
      acquisitionMode: "browser",
    });
    expect(redirected.content.text).toContain(
      "Cross-origin warmed target content",
    );
    expect(redirectorHits).toBe(1);
    expect(targetHits.map((h) => h.path)).toEqual(["/deep", "/", "/deep"]);

    // 2. Failed warmup root navigation preserves the original 403 page instead of crashing.
    const preserved = await runtime.scrape({
      url: `http://127.0.0.1:${brokenRoot.port}/protected`,
      js: true,
      warmupDelayMs: 0,
    });
    expect(preserved.state).toBe("failed");
    expect(preserved.status).toBe(403);
    expect(preserved.content.text).toContain("Original inspectable 403 body");

    // 3. Normal 200 OK deep-path load runs capture() once, not twice.
    const url = `http://127.0.0.1:${targetServer.port}/count-capture`;
    expect(
      (await runtime.scrape({ url, js: true, format: "rawHtml" })).content
        .payload,
    ).toContain('data-walks="1"');
    const lease = await runtime.openPage({
      url,
      js: true,
    });
    try {
      await Bun.sleep(180);
      const read = await lease.read();
      expect(read.text).toContain("Updated deep page");
      expect(read.rawHtml).toContain('data-walks="2"');
      // A second read must run a fresh capture.
      const readAgain = await lease.read();
      expect(readAgain.rawHtml).toContain('data-walks="3"');
    } finally {
      await lease.close();
    }
  } finally {
    await runtime.close();
    targetServer.stop(true);
    redirector.stop(true);
    brokenRoot.stop(true);
  }
}, 25000);

test("page leases expose post-action state and close idempotently", async () => {
  const runtime = createRuntime(local);
  try {
    const lease = await runtime.openPage({ url: site.origin + "/form" });
    expect(await lease.observe({ frameSelector: "#frame" })).toContain(
      "Child action",
    );
    expect((await lease.read()).text).toContain("Pending");
    const receipt = await lease.act({ kind: "click", selector: "#go" });
    expect(receipt.status).toBe("confirmed");
    expect((await lease.read()).text).toContain("Submitted");
    await lease.close();
    await lease.close();
    await expect(lease.read()).rejects.toMatchObject({ code: "LEASE_CLOSED" });
    const open = await runtime.openPage({ url: site.origin + "/static" });
    await runtime.close();
    await expect(open.read()).rejects.toThrow("closed");
    expect(runtime.stats().activeLeases).toBe(0);
  } finally {
    await runtime.close();
  }
});

test("explicit actions skip HTTP, stop after failure and keep receipts free of filled values", async () => {
  const runtime = createRuntime(local);
  try {
    const result = await runtime.scrape({
      url: site.origin + "/form",
      actions: [
        { kind: "fill", selector: "#q", value: "private query" },
        { kind: "press", selector: "#q", key: "Tab" },
        { kind: "selectOption", selector: "#s", value: "b" },
        { kind: "hover", selector: "#go" },
        { kind: "wait", ms: 5 },
        {
          kind: "evaluate",
          expression: 'document.querySelector("output").textContent="Updated"',
        },
        { kind: "click", selector: "#missing", timeoutMs: 100 },
        { kind: "click", selector: "#go" },
      ],
    });
    expect(result.state).toBe("partial");
    expect(result.actions).toHaveLength(7);
    expect(result.actions.at(-1)?.status).toBe("failed");
    expect(JSON.stringify(result.actions)).not.toContain("private query");
    expect(result.content.text).toContain("Updated");
    const scroll = await runtime.scrape({
      url: site.origin + "/static",
      maxScrollSteps: 1,
    });
    expect(scroll.actions[0]).toMatchObject({
      kind: "scroll",
      status: "confirmed",
    });
  } finally {
    await runtime.close();
  }
});

test("browser headers apply only to the initial document", async () => {
  const hits: string[] = [];
  const target = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      hits.push(`${path}:${req.headers.get("x-example")}`);
      return new Response(
        path === "/image"
          ? "image"
          : '<html><body>Document with a subresource.<img src="/image"></body></html>',
        {
          headers: {
            "content-type": path === "/image" ? "text/plain" : "text/html",
          },
        },
      );
    },
  });
  const source = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      hits.push(`start:${req.headers.get("x-example")}`);
      return Response.redirect(target.url.href);
    },
  });
  const runtime = createRuntime(local);
  try {
    const url = source.url.href;
    expect(
      (
        await runtime.scrape({
          url,
          js: true,
          headers: { authorization: "private" },
        })
      ).errors[0].code,
    ).toBe("INVALID_OPTION");
    const lease = await runtime.openPage({
      url,
      headers: { "x-example": "example" },
    });
    await lease.close();
    expect(hits).toContain("start:example");
    expect(hits).toContain("/:null");
    expect(hits).toContain("/image:null");
    hits.length = 0;
    const direct = await runtime.scrape({
      url: target.url.href,
      js: true,
      headers: { "x-example": "example" },
    });
    expect(direct.content.text).toContain("Document with a subresource");
    expect(hits).toContain("/:example");
    expect(hits).toContain("/image:null");
  } finally {
    await runtime.close();
    source.stop(true);
    target.stop(true);
  }
}, 15000);

test("Retry-After delays one retry, shares cooldown and respects cancellation", async () => {
  const hits: number[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      hits.push(Date.now());
      return new Response("busy", {
        status: 429,
        headers: {
          "retry-after":
            hits.length === 1
              ? "1"
              : new Date(Date.now() + 60000).toUTCString(),
        },
      });
    },
  });
  const runtime = createRuntime(local),
    url = server.url.href;
  try {
    const pending = runtime.scrape({ url });
    await Bun.sleep(100);
    expect((await runtime.scrape({ url, timeoutMs: 200 })).errors[0].code).toBe(
      "RATE_LIMITED",
    );
    expect(
      (await runtime.scrape({ url }, AbortSignal.timeout(50))).errors[0].code,
    ).toBe("DEADLINE_EXCEEDED");
    expect(await pending).toMatchObject({ status: 429, state: "failed" });
    expect(hits[1] - hits[0]).toBeGreaterThanOrEqual(990);
    expect((await runtime.scrape({ url })).status).toBe(429);
    expect(hits).toHaveLength(2);
    expect(runtime.stats().browserSpawns).toBe(0);
  } finally {
    await runtime.close();
    server.stop(true);
  }
});

test("fast hosts run alongside slow queues in direct and ordered batch work", async () => {
  const hits: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      hits.push(path);
      if (path !== "/fast") await Bun.sleep(60);
      return new Response("Enough text for a successful response.");
    },
  });
  const runtime = createRuntime({
    ...local,
    maxHostConcurrency: 1,
    maxHttpConcurrency: 2,
    statePath: ":memory:",
  });
  const urls = [
    ...Array.from({ length: 6 }, (_, i) => server.url.origin + "/slow" + i),
    `http://localhost:${server.port}/fast`,
  ];
  try {
    await Promise.all(
      urls.map((url) => runtime.scrape({ url, httpOnly: true })),
    );
    expect(hits.slice(0, 2)).toContain("/fast");
    hits.length = 0;
    const ordered = [];
    for await (const item of runtime.batch(urls, { concurrency: 2 }))
      ordered.push(item.index);
    expect(hits.slice(0, 2)).toContain("/fast");
    expect(ordered).toEqual([0, 1, 2, 3, 4, 5, 6]);
  } finally {
    await runtime.close();
    server.stop(true);
  }
});
