import { marked } from "marked";
import { expect, test } from "bun:test";
import { compileHtml } from "../src";
import { htmlToMarkdown, MAX_MARKDOWN_BYTES } from "../src/content/html-stream";

test("streaming conversion preserves inline elements, nested lists and disclosure contents", () => {
  const markdown = htmlToMarkdown(`<h1>Title</h1><h6>Topic</h6>
  <p><b>Bold</b> and <em>italic</em> <del>gone</del><br><a href="/a b">link</a> <img src="a.png" alt="cat"></p>
  <ol start="3"><li>First<ul><li>nested</li></ul></li><li>Second</li></ol>
  <blockquote><p>Quoted</p></blockquote><hr><details><summary>More</summary>Other text</details>`);
  for (const expected of [
    "# Title",
    "###### Topic",
    "**Bold** and *italic* ~~gone~~  \n[link](/a%20b) ![cat](a.png)",
    "3. First\n   - nested\n4. Second",
    "> Quoted",
    "---",
    "**More**\n\nOther text",
  ])
    expect(markdown).toContain(expected);
});

test("suppressed subtrees and void elements cannot leak or swallow following siblings", () => {
  const tags = ["script", "style", "noscript", "iframe", "object", "template"];
  const html = tags.map((tag) => `<${tag}><b>hidden</b></${tag}>`).join("");
  expect(
    htmlToMarkdown(
      `${html}<embed src="other"><div hidden><span>secret</span></div><p aria-hidden="TRUE">private</p><p>公開 &amp; umum</p>`,
    ),
  ).toBe("公開 & umum");
});

test("the compiler lexes GFM blocks and preserves code indentation, language, backticks and table alignment", async () => {
  const doc = await compileHtml(
    `<h2>API</h2><p>Use <code>a\`b</code>.</p><pre><code class="token language-ts">if (x &lt; y) {\n  show(\"\`\`\`\");\n}</code></pre>
  <table><tr><th>Name</th><th align="right">Total</th></tr><tr><td>a|b</td><td>2</td></tr></table><ul><li>Item</li></ul><blockquote>Note</blockquote><hr>`,
    { mode: "full" },
  );
  expect(doc.gear).toBe("html-stream");
  expect(doc.blocks.map((block) => block.type)).toEqual([
    "heading",
    "paragraph",
    "code",
    "table",
    "list",
    "blockquote",
    "raw",
  ]);
  expect(doc.markdown).toContain("``a`b``");
  expect(doc.markdown).toContain(
    '````ts\nif (x < y) {\n  show("```");\n}\n````',
  );
  expect(doc.markdown).toContain("| --- | ---: |\n| a\\|b | 2 |");
  expect(Object.isFrozen(doc)).toBe(true);
  expect(Object.isFrozen(doc.blocks[0])).toBe(true);
  const ragged = await compileHtml(
    "<table><tr><th>Key</th></tr><tr><td>one</td><td>two</td></tr></table>",
    { onlyMainContent: false },
  );
  expect(ragged.markdown).toContain("one · two");
  expect(ragged.blocks.some((block) => block.type === "table")).toBe(false);
});

test("nesting is bounded and Unicode survives chunk boundaries and output limits", () => {
  expect(htmlToMarkdown("<div>".repeat(10000) + "end")).toBe("end");
  expect(() => htmlToMarkdown("<div>".repeat(10001))).toThrow("10000");
  const prefix = "x".repeat(65535);
  expect(htmlToMarkdown(prefix + "🐳日本語")).toBe(prefix + "🐳日本語");
  expect(htmlToMarkdown("🐳🐳🐳", 9)).toBe("🐳🐳");
  const result = htmlToMarkdown("日".repeat(1400000));
  expect(new TextEncoder().encode(result).length).toBe(MAX_MARKDOWN_BYTES - 1);
  expect(result).not.toContain("�");
});

test("compiler reports when its Markdown output limit clips content", async () => {
  const complete = await compileHtml("<p>Useful content.</p>", {
    mode: "full",
    maxMarkdownBytes: 8,
  });
  expect(complete.truncated).toBe(true);
  expect(
    new TextEncoder().encode(complete.markdown).length,
  ).toBeLessThanOrEqual(8);
});

const article = `<!doctype html><html lang="id"><head><title>Marine report</title><link rel="canonical" href="/report">
<meta property="og:site_name" content="Ocean News"><meta name="description" content="Weekly review"><meta name="author" content="Ayu Putri">
<meta property="article:published_time" content="2026-01-01"><script type="application/ld+json">{"@type":"Article","headline":"Marine report"}</script></head>
<body><nav>Menu links</nav><article><h1>Reef survey</h1><p>Para peneliti menghitung jumlah ikan di antara terumbu karang. 珊瑚礁の調査が始まりました。</p></article>
<aside id="notes">Extra notes</aside><script>fetch('https://remote.invalid/')</script><img src="https://remote.invalid/image.png"></body></html>`;

test("main extraction stays offline and retains multilingual article metadata", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  try {
    globalThis.fetch = Object.assign(async (): Promise<Response> => {
      calls++;
      throw new Error("Network request");
    }, original);
    const doc = await compileHtml(article, { url: "https://example.org/page" });
    expect(doc.gear).toBe("defuddle");
    expect(doc.markdown).toContain("terumbu karang");
    expect(doc.text).toContain("珊瑚礁");
    expect(doc.text).not.toContain("Menu links");
    expect(doc.html).not.toContain("Extra notes");
    expect(doc.rawHtml).toBe(article);
    expect(doc.metadata).toMatchObject({
      title: "Marine report",
      lang: "id",
      author: "Ayu Putri",
      site: "Ocean News",
      description: "Weekly review",
      published: "2026-01-01",
      canonical: "https://example.org/report",
      openGraph: { "og:site_name": "Ocean News" },
      jsonLd: [{ "@type": "Article", headline: "Marine report" }],
    });
    expect(Object.isFrozen(doc.metadata.jsonLd![0])).toBe(true);
    await compileHtml("<html><body></body></html>", {
      url: "https://www.youtube.com/watch?v=example",
    });
    expect(calls).toBe(0);
  } finally {
    globalThis.fetch = original;
  }
});

const misfire =
  "onlyMainContent misfire: fell back to pruned full-page extraction";

test("a specification with less than 15% retained recovers all sections and Defuddle metadata", async () => {
  const sections = Array.from(
    { length: 80 },
    (_, i) =>
      `<section><h2>Chapter ${i}</h2><p>Servers must send the field in each response.</p></section>`,
  ).join("");
  const html = article.replace(
    /<article>.*<\/article>/,
    `<article><p>${"Clients must validate each response before forwarding it. ".repeat(10)}</p></article>${sections}`,
  );
  const url = "https://example.org/report";
  const original = await compileHtml(html, { url, format: "html" });
  const doc = await compileHtml(html, { url });
  expect(original.text.length).toBeGreaterThanOrEqual(250);
  expect(original.text.length / doc.text.length).toBeLessThan(0.15);
  expect(doc.gear).toBe("html-stream");
  expect(doc.warnings).toEqual([misfire]);
  expect(doc.metadata).toEqual(original.metadata);
  expect(doc.metadata.author).toBe("Ayu Putri");
  expect(doc.blocks.filter((block) => block.type === "heading")).toHaveLength(
    80,
  );
  expect(doc.html).toContain("Chapter 79");
  expect(doc.markdown).toContain("## Chapter 0");
  expect(
    (await compileHtml(html, { contentSelector: "article" })).warnings,
  ).toBeUndefined();
});

test("a collapsed portal recovers cards and tables without page chrome", async () => {
  const cards = Array.from(
    { length: 14 },
    (_, i) =>
      `<section><h2>Region ${i}</h2><p>Rain and strong winds are expected overnight.</p><table><tr><td>Station ${i}</td></tr></table></section>`,
  ).join("");
  const html = `<header>Noise</header><nav>Noise</nav><aside>Noise</aside>
    <div role="navigation">Noise</div><div role="banner">Noise</div><div role="contentinfo">Noise</div>
    <div class="panel modal active">Noise</div><div class="breadcrumb">Noise</div>
    <div class="cookie">Noise</div><div class="navbar">Noise</div><div class="sidebar">Noise</div>
    <article><header>Weather alerts</header><p>Check the latest forecast before travelling.</p></article>
    ${cards}<main><header>Resources</header><ul><li><a href="/map">Map</a></li></ul></main><footer>Noise</footer>`;
  expect(
    (await compileHtml(html, { format: "html" })).text.length,
  ).toBeLessThan(250);
  const doc = await compileHtml(html, { format: "text" });
  expect(doc.text.length).toBeLessThan(2500);
  expect(doc.warnings).toEqual([misfire]);
  expect(doc.text).not.toContain("Noise");
  expect(doc.text).toContain("Weather alerts");
  expect(doc.text).toContain("Resources");
  expect(doc.markdown).toContain("- [Map](/map)");
  expect(doc.text).toContain("Station 13");
  expect(doc.blocks.some((block) => block.type === "table")).toBe(true);
  expect((await compileHtml(html, { mode: "full" })).text).toContain("Noise");
});

test("heavy navigation and sidebars do not trigger recovery on a short article", async () => {
  const noise = "Unrelated links and announcements. ".repeat(100);
  const html = article
    .replace("Menu links", noise)
    .replace("Extra notes", noise)
    .replace("</body>", `<footer>${noise}</footer></body>`);
  const doc = await compileHtml(html);
  expect(doc.gear).toBe("defuddle");
  expect(doc.warnings).toBeUndefined();
  expect(doc.text).toContain("terumbu karang");
  expect(doc.text).not.toContain("Unrelated");
});

test("an explicit selector is honored and a selector miss never falls back", async () => {
  for (const onlyMainContent of [true, false]) {
    const doc = await compileHtml(article, {
      onlyMainContent,
      contentSelector: "#notes",
    });
    expect(doc.text).toBe("Extra notes");
    await expect(
      compileHtml(article, { onlyMainContent, contentSelector: "#missing" }),
    ).rejects.toMatchObject({ code: "SELECTOR_MISS" });
    await expect(
      compileHtml(article, { onlyMainContent, contentSelector: "[" }),
    ).rejects.toMatchObject({ code: "INVALID_SELECTOR" });
  }
});

test("embedded JSON fallback recovers truncated ld+json and __NEXT_DATA__ articles without overriding full DOM", async () => {
  const richParagraph =
    "Coastal restoration teams measured significant sediment recovery across the northern marsh after tidal gates were reopened in spring. ".repeat(
      6,
    );
  const ldHtml = `<!doctype html><html><head><title>Marsh Recovery</title>
    <script type="application/ld+json">${JSON.stringify({
      "@context": "https://schema.org",
      "@graph": [
        { "@type": "WebSite", name: "Daily Field" },
        {
          "@type": "NewsArticle",
          headline: "Marsh Recovery",
          articleBody: [richParagraph],
        },
      ],
    })}</script></head>
    <body><article><h1>Marsh Recovery</h1><p>Regional agencies published a brief summary of spring restoration work along the northern estuary. Subscribe to continue reading the complete field report and full dataset.</p></article></body></html>`;

  const ldDoc = await compileHtml(ldHtml, { url: "https://example.org/marsh" });
  expect(ldDoc.text).toContain("Coastal restoration teams measured");
  expect(ldDoc.warnings).toContain(
    "Used embedded JSON article content (rendered DOM appeared truncated)",
  );

  const nextHtml = `<!doctype html><html><head><title>Next Story</title>
    <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
      props: {
        pageProps: {
          story: {
            aiSummary: [
              "Grid operators added record battery capacity across regional substations this quarter.",
            ],
            body: [
              { type: "css", text: ".hero { display: flex; margin: 0; }" },
              { type: "url", text: "https://cdn.example.org/banner.png" },
              {
                type: "paragraph",
                text: "Utility engineers commissioned four new lithium iron phosphate storage sites designed to absorb midday solar peaks and stabilize evening demand across the coastal corridor.",
              },
              {
                type: "paragraph",
                text: "Independent monitors reported that wholesale price volatility declined sharply during the first sixty days of operation while backup diesel dispatch dropped to historic lows.",
              },
              {
                type: "paragraph",
                text: "Additional interconnection upgrades are scheduled for autumn so rural feeders can draw directly from the new storage reserves during storm outages.",
              },
            ],
          },
        },
      },
    })}</script></head>
    <body><main><p>Short teaser.</p></main></body></html>`;

  const nextDoc = await compileHtml(nextHtml, {
    url: "https://example.org/grid",
  });
  expect(nextDoc.markdown).toContain("- Grid operators added record battery");
  expect(nextDoc.text).toContain("Utility engineers commissioned four new");
  expect(nextDoc.text).not.toContain("display: flex");
  expect(nextDoc.text).not.toContain("https://cdn.example.org/banner.png");
  expect(nextDoc.warnings).toContain(
    "Used embedded JSON article content (rendered DOM appeared truncated)",
  );

  // When rendered DOM is already rich (>= 1200 chars), never override with embedded JSON.
  const fullDomBody =
    "Rendered DOM already contains the full, authoritative investigation with interviews, field measurements, and peer-reviewed conclusions. ".repeat(
      14,
    );
  const fullDomHtml = `<!doctype html><html><head><title>Full Article</title>
    <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
      props: {
        pageProps: {
          story: {
            body: [
              {
                text: "Different embedded JSON copy that should not win. ".repeat(
                  40,
                ),
              },
            ],
          },
        },
      },
    })}</script></head>
    <body><article><h1>Full Article</h1><p>${fullDomBody}</p></article></body></html>`;
  const fullDoc = await compileHtml(fullDomHtml, {
    url: "https://example.org/full",
  });
  expect(fullDoc.text).toContain("authoritative investigation");
  expect(fullDoc.text).not.toContain("Different embedded JSON copy");
  expect(fullDoc.warnings).toBeUndefined();
});

test("huge HTML falls back cleanly from Defuddle to streaming html-stream", async () => {
  const huge =
    "<!doctype html><html><head><title>Huge</title></head><body><main><p>" +
    "word ".repeat(320_000) +
    "</p></main></body></html>";
  expect(huge.length).toBeGreaterThan(1_500_000);
  const doc = await compileHtml(huge, { url: "https://example.org/huge" });
  expect(doc.gear).toBe("html-stream");
  expect(doc.metadata.title).toBe("Huge");
  expect(doc.text.length).toBeGreaterThan(1000);
});

test("embedded __NEXT_DATA__ preserves inline links and short entity fragments within paragraphs", async () => {
  const html = `<!doctype html><html><head><title>Inline Test</title>
    <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
      props: {
        pageProps: {
          story: {
            body: {
              content: [
                {
                  nodeType: "paragraph",
                  content: [
                    { nodeType: "text", value: "US President " },
                    {
                      nodeType: "link",
                      content: [{ nodeType: "text", value: "Donald Trump" }],
                    },
                    {
                      nodeType: "text",
                      value:
                        " said this week he had no immediate plans to resume tariffs, sending markets higher across Asia and Europe.",
                    },
                  ],
                },
                {
                  nodeType: "paragraph",
                  content: [
                    { nodeType: "text", value: "Traders are bracing for " },
                    {
                      nodeType: "entity",
                      content: [{ nodeType: "text", value: "the expiration" }],
                    },
                    {
                      nodeType: "text",
                      value:
                        " of about $9.4 billion in options on Friday amid thin holiday liquidity and heightened volatility across venues.",
                    },
                  ],
                },
                {
                  nodeType: "paragraph",
                  content: [
                    {
                      nodeType: "text",
                      value:
                        "Market makers noted that order-book depth remained thin across major exchanges throughout the week, amplifying intraday swings whenever institutional desks rebalanced hedges ahead of year-end settlement windows. Analysts expect normal liquidity to return only after the New Year holiday concludes.",
                    },
                  ],
                },
              ],
            },
          },
        },
      },
    })}</script></head><body><article><p>Short teaser.</p></article></body></html>`;
  const doc = await compileHtml(html, {
    url: "https://example.org/inline-next",
  });
  expect(doc.text).toContain("US President Donald Trump said this week");
  expect(doc.text).toContain("Traders are bracing for the expiration of about");
});

test("card links render one destination with a separate description", () => {
  const markdown = htmlToMarkdown(
    '<a href="/products/1"><h3>Title</h3><p>Desc</p></a>',
  );
  expect(markdown).toBe("[Title](/products/1)\n\nDesc");
  expect(marked.parser(marked.lexer(markdown))).toContain(
    '<a href="/products/1">Title</a>',
  );
});
