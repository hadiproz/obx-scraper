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
