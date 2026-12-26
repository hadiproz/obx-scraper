import { expect, test } from "bun:test";
import {
  compileHtml,
  createRuntime,
  createSnapshot,
  diffSnapshot,
  evaluateQuality,
  extractHighlights,
  extractMicrodata,
  extractSchema,
  extractTables,
  rankByBM25,
  redactPII,
  scoreBM25,
  tokenize,
  type Schema,
} from "../src";
import { redactUrlPII } from "../src/content/projections";

test("JSON format projects native JSON while preserving HTML and empty-body behavior", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/json")
        return Response.json({ answer: 42, contact: "reader@example.org" });
      if (path === "/empty") return new Response(null, { status: 204 });
      if (path === "/plain-empty")
        return new Response("", { headers: { "content-type": "text/plain" } });
      return new Response(
        "<html><head><title>HTML title</title></head><body><main>Readable HTML content.</main></body></html>",
        { headers: { "content-type": "text/html" } },
      );
    },
  });
  const runtime = createRuntime({ allowPrivateNetwork: true });
  const base = server.url.href;
  try {
    const native = await runtime.scrape({
      url: base + "json",
      format: "json",
      redactPII: true,
    });
    expect(native.state).toBe("ok");
    expect(native.content.json).toEqual({
      answer: 42,
      contact: "[REDACTED_EMAIL]",
    });
    for (const path of ["empty", "plain-empty"]) {
      const empty = await runtime.scrape({ url: base + path, format: "json" });
      expect(empty.quality?.reason).toBe("EMPTY_STRUCTURE");
    }
    const html = await runtime.scrape({ url: base + "html", format: "json" });
    expect(html.content.json).toMatchObject({
      metadata: { title: "HTML title" },
    });
    expect(html.content.json).toHaveProperty("tables");
    expect(html.content.json).toHaveProperty("microdata");
  } finally {
    await runtime.close();
    server.stop(true);
  }
});

test("source floors, HTTP density boundaries and independent projection provenance", () => {
  for (const [stage, min] of [
    ["markdown-probe", 60],
    ["prose", 16],
    ["static-html", 60],
  ] as const) {
    expect(
      evaluateQuality({
        stage,
        markdown: "a".repeat(min - 1),
        selectedPayloadChars: 2000,
      }).state,
    ).toBe("partial");
    expect(
      evaluateQuality({
        stage,
        markdown: "a".repeat(min),
        selectedPayloadChars: 0,
      }),
    ).toMatchObject({
      state: "ok",
      sourceMarkdownChars: min,
      selectedPayloadChars: 0,
    });
  }
  const title = "A".repeat(150);
  expect(
    evaluateQuality({
      stage: "static-html",
      title,
      text: title + "b".repeat(49),
    }).state,
  ).toBe("partial");
  expect(
    evaluateQuality({
      stage: "static-html",
      title,
      text: title + "b".repeat(50),
    }).state,
  ).toBe("ok");
  for (const [transportBytes, length, state] of [
    [2999, 199, "ok"],
    [3000, 199, "partial"],
    [3000, 200, "ok"],
    [50000, 200, "ok"],
    [50001, 250, "partial"],
    [100000, 500, "ok"],
    [null, 60, "ok"],
  ] as const) {
    expect(
      evaluateQuality({
        stage: "static-html",
        text: "x".repeat(length),
        transportBytes,
        documentBytes: 200000,
      }),
    ).toMatchObject({ transportBytes, documentBytes: 200000, state });
  }
  expect(
    evaluateQuality({
      text: "x".repeat(200),
      status: 403,
      selectedPayloadChars: 0,
    }).state,
  ).toBe("failed");
  for (const stage of ["rawHtml", "html", "media", "metadata"] as const) {
    expect(evaluateQuality({ stage, transportBytes: 8 }).state).toBe("ok");
    expect(
      evaluateQuality({ stage, structural: false, text: "x".repeat(200) })
        .state,
    ).toBe("partial");
  }
});

const product = `<article itemscope itemtype="https://schema.org/Product"><h2 itemprop="name">Field guide</h2><a itemprop="url" href="/guide">Details</a>
  <div itemprop="offers" itemscope itemtype="https://schema.org/Offer"><span itemprop="price">0</span><span class="sold">false</span></div>
  <p>Write to editor@example.org for a printed copy of this field guide.</p></article>
  <table><tr><th>ID</th><th>Cost</th></tr><tr><td>42</td><td>Free</td></tr></table>
  <script type="application/ld+json">invalid</script><script type="application/ld+json">{"@type":"Product","sku":"42"}</script>`;
const schema: Schema = {
  title: { selector: "h2", required: true },
  link: { selector: "a", attr: "href" },
  offers: {
    selector: "[itemprop=offers]",
    multiple: true,
    fields: {
      price: { selector: "[itemprop=price]", type: "number", required: true },
      sold: { selector: ".sold", type: "boolean", required: true },
    },
  },
  tags: { selector: ".tag", type: "array", required: true },
};

test("schema validation distinguishes zero, false, and declared empty arrays from missing values", () => {
  const result = extractSchema(product, schema);
  expect(result.data).toEqual({
    title: "Field guide",
    link: "/guide",
    offers: [{ price: 0, sold: false }],
    tags: [],
  });
  expect(evaluateQuality({ stage: "schema", schema: result }).state).toBe("ok");
  const missing = extractSchema(product.replace('class="sold"', ""), schema);
  expect(missing.missing).toEqual(["offers[0].sold"]);
  for (const invalid of [
    missing,
    extractSchema(product, { missing: { selector: ".none" } }),
  ])
    expect(evaluateQuality({ stage: "schema", schema: invalid }).state).toBe(
      "partial",
    );
});

test("structured tables and nested itemscope properties stay separate from JSON-LD", () => {
  expect(extractTables(product)).toEqual([
    { headers: ["ID", "Cost"], rows: [["42", "Free"]] },
  ]);
  expect(extractMicrodata(product)).toEqual({
    items: [
      {
        type: "https://schema.org/Product",
        properties: {
          name: "Field guide",
          url: "/guide",
          offers: {
            type: "https://schema.org/Offer",
            properties: { price: "0" },
          },
        },
      },
    ],
    jsonLd: [{ "@type": "Product", sku: "42" }],
  });
});

test("BM25 scores Unicode, CJK substrings and empty corpora without nonfinite scores", () => {
  expect(tokenize("Café 123 海洋保護")).toEqual([
    "café",
    "123",
    "海洋",
    "洋保",
    "保護",
  ]);
  expect(scoreBM25("洋保", "海洋保護")).toBeGreaterThan(0);
  expect(scoreBM25("海", "深海魚")).toBeGreaterThan(0);
  expect(scoreBM25("abc", "")).toBe(0);
  expect(rankByBM25("", ["", ""])).toEqual([]);
  const ranked = rankByBM25("reef", [
    "a remote reef",
    "reef reef",
    "unrelated",
  ]);
  expect(ranked.map((item) => item.index)).toEqual([1, 0]);
  expect(ranked.every((item) => Number.isFinite(item.score))).toBe(true);
});

test("highlights retain heading hierarchy and source order, intact code and selected table rows", async () => {
  const { blocks } = await compileHtml(
    `<h1>Guide</h1><p>Unrelated sentence. Find the coral reef. Skip this.</p><h2>Example</h2><pre><code class="language-ts">const reef = 1;\nshow(reef);</code></pre>
  <table><tr><th>Key</th><th align="center">Location</th></tr><tr><td>reef</td><td>East</td></tr><tr><td>bay</td><td>West</td></tr></table><p>昨日。海洋保護が必要です。明日。</p>`,
    { mode: "full" },
  );
  expect(extractHighlights(blocks, "reef").markdown).toBe(
    "# Guide\n\nFind the coral reef.\n\n## Example\n\n```ts\nconst reef = 1;\nshow(reef);\n```\n\n| Key | Location |\n| --- | :---: |\n| reef | East |",
  );
  expect(extractHighlights(blocks, "海洋").markdown).toBe(
    "# Guide\n\n## Example\n\n海洋保護が必要です。",
  );
  expect(extractHighlights(blocks, "absent")).toEqual({
    markdown: "",
    count: 0,
    matches: [],
  });
});

test("redaction covers textual fields and metadata, reports only counts and preserves ordinary numbers", () => {
  const input = {
    markdown: "[email](mailto:user+news@example.org)",
    metadata: { author: "author@example.net" },
    json: ["+62 812-3456-7890", false, 0],
    text: "+1 (212) 555-0100 or 2026-01-01",
  };
  const output = redactPII(input);
  expect(output.value).toEqual({
    markdown: "[email](mailto:[REDACTED_EMAIL])",
    metadata: { author: "[REDACTED_EMAIL]" },
    json: ["[REDACTED_PHONE]", false, 0],
    text: "[REDACTED_PHONE] or 2026-01-01",
  });
  expect(output.diagnostics).toEqual({ total: 4, email: 2, phone: 2 });
  expect(redactPII(output.value).diagnostics.total).toBe(0);
  const safeUrl = redactUrlPII(
    "https://person:password@example.org/path?token=secret&contact=team@example.org",
  );
  expect(safeUrl).not.toContain("person");
  expect(safeUrl).not.toContain("password");
  expect(safeUrl).not.toContain("secret");
  expect(safeUrl).not.toContain("team@example.org");
  const encodedEmail = redactUrlPII(
    "http://example.org/pii?email=bob@example.com&token=secret123",
  );
  for (const value of ["bob@example.com", "bob%40example.com", "secret123"])
    expect(encodedEmail).not.toContain(value);
  expect(input.metadata.author).toBe("author@example.net");
  expect(redactPII("team\\_desk@example.org").value).toBe("[REDACTED_EMAIL]");
});

test("versioned snapshots have stable hashes, escaped pointers, ordered array indices and a hard change limit", () => {
  const before = createSnapshot(
    "url",
    { "a/b~": [1, 2], old: 1, timingMs: 1 },
    schema,
  );
  const saved = JSON.stringify(before);
  const same = createSnapshot(
    "url",
    { old: 1, "a/b~": [1, 2], fetchedAt: 10 },
    schema,
  );
  expect(same).toEqual(before);
  const after = createSnapshot(
    "url",
    { "a/b~": [3, 2, 4], timingMs: 20 },
    schema,
  );
  expect(diffSnapshot(before, after)).toEqual({
    changes: [
      { op: "change", path: "/a~1b~0/0", before: 1, after: 3 },
      { op: "add", path: "/a~1b~0/2", after: 4 },
      { op: "remove", path: "/old", before: 1 },
    ],
    truncated: false,
  });
  expect(JSON.stringify(before)).toBe(saved);
  const many = diffSnapshot(
    createSnapshot("url", []),
    createSnapshot("url", Array(1001).fill(1)),
  );
  expect(many.changes).toHaveLength(1000);
  expect(many.changes.at(-1)?.path).toBe("/999");
  expect(many.truncated).toBe(true);
});

test("a small selector is scored independently of catalog transport bytes", async () => {
  const detail = "Seasonal apples from the valley";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response(
        `<html><body><article id="detail">${detail}</article><div id="empty"></div>${"<p>Other catalog entries with unrelated prose.</p>".repeat(1200)}</body></html>`,
        { headers: { "content-type": "text/html" } },
      );
    },
  });
  const runtime = createRuntime({ allowPrivateNetwork: true });
  try {
    for (const onlyMainContent of [true, false]) {
      const request = { url: server.url.href, onlyMainContent };
      const result = await runtime.scrape({
        ...request,
        contentSelector: "#detail",
      });
      expect(result.source.transportBytes).toBeGreaterThan(50000);
      expect(result).toMatchObject({
        state: "ok",
        content: { text: detail },
        acquisitionMode: "http-html",
      });
      expect(
        (await runtime.scrape({ ...request, contentSelector: "#empty" }))
          .quality?.reason,
      ).toBe("INSUFFICIENT_CONTENT");
    }
  } finally {
    await runtime.close();
    server.stop(true);
  }
});

test("HTTP and browser reads share quality, redaction, schema projections and change tracking", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      return new Response(
        `<html><head><title>Catalog</title></head><body>${req.url.endsWith("thin") ? "<p>Tiny</p>" : product}</body></html>`,
        { headers: { "content-type": "text/html" } },
      );
    },
  });
  const runtime = createRuntime({ allowPrivateNetwork: true });
  const url = server.url.href;
  try {
    const miss = await runtime.scrape({ url, query: "absent" });
    expect(miss.state).toBe("ok");
    expect(miss.content.payload).toBe("");
    expect(miss.source.selectedPayloadChars).toBe(0);
    expect(miss.source.sourceMarkdownChars).toBeGreaterThan(0);
    expect(
      (await runtime.scrape({ url: url + "thin", query: "absent" })).state,
    ).toBe("partial");
    const request = {
      url,
      format: "json" as const,
      schema,
      includeMicrodata: true,
      includeTables: true,
      redactPII: true,
      baseline: createSnapshot(url, { title: "Previous title" }),
    };
    const result = await runtime.scrape(request);
    expect(result.state).toBe("ok");
    const lease = await runtime.openPage(request);
    const read = await lease.read();
    expect(read.quality.state).toBe("ok");
    for (const content of [read, result.content]) {
      expect(content.payload).toMatchObject({ title: "Field guide" });
      expect(content.tables).toHaveLength(1);
      expect(content.microdata?.items).toHaveLength(1);
      expect(content.diff?.changes).toContainEqual({
        op: "change",
        path: "/title",
        before: "Previous title",
        after: "Field guide",
      });
      expect(JSON.stringify(content)).not.toContain("editor@example.org");
    }
    await lease.close();
    const privateUrl = `${url}?contact=visitor@example.org&access_token=private-token`;
    const redacted = await runtime.scrape({
      url: privateUrl,
      redactPII: true,
    });
    expect(redacted.requestedUrl).not.toContain("visitor@example.org");
    expect(redacted.requestedUrl).not.toContain("private-token");
    expect(redacted.finalUrl).not.toContain("visitor@example.org");
    expect(redacted.finalUrl).not.toContain("private-token");
    expect(redacted.content.snapshot?.url).not.toContain("visitor@example.org");
    expect(redacted.content.snapshot?.url).not.toContain("private-token");
    expect(JSON.stringify(redacted)).not.toContain("editor@example.org");
    expect(
      (await runtime.scrape({ url, contentSelector: "#absent" })).errors[0]
        .code,
    ).toBe("SELECTOR_MISS");
    for (const format of ["rawHtml", "html", "text", "markdown"] as const) {
      const { content } = await runtime.scrape({
        url,
        format,
        onlyMainContent: false,
      });
      expect(content.payload).toBe(content[format]);
      expect(content.gear).toBe("html-stream");
    }
  } finally {
    await runtime.close();
    server.stop(true);
  }
});
