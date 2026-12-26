import { test, expect } from "bun:test";
import { createRuntime, extractLinks, parseSitemap, mapDomain } from "../src";
import { canonicalSeed, discoveryScope } from "../src/discovery/links";

test("canonical scope permits upgrades and www aliases but rejects unrelated hosts and downgrades", () => {
  const start = "http://example.org/";
  const alias = "https://www.example.org/docs/";
  expect(canonicalSeed(start, alias)).toBe(alias);
  expect(discoveryScope(start, alias, true)).toBe(start);
  const docs = "https://docs.example.org/";
  expect(canonicalSeed(start, docs, true)).toBe(docs);
  expect(canonicalSeed(alias, start)).toBe(alias);
  expect(canonicalSeed(start, "https://other.example.org/")).toBe(start);
  expect(canonicalSeed(start, "https://example.org.evil.test/")).toBe(start);
});

test("map and crawl negotiate HTML and discover scoped links from Markdown-only pages", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const { origin, pathname } = new URL(req.url);
      if (pathname === "/robots.txt" || pathname === "/sitemap.xml")
        return new Response(null, { status: 404 });
      if (pathname === "/md")
        return Response.redirect(origin + "/docs/index.md");
      if (pathname === "/docs/index.md")
        return new Response(
          `# Documentation\n[One](one#part) [Skip](skip) [Outside](/other) [Offsite](https://elsewhere.test/docs/x)\n\n${origin}/docs/two.`,
          { headers: { "content-type": "text/markdown" } },
        );
      if (req.headers.get("accept")?.includes("text/markdown"))
        return new Response("# No navigation in this representation", {
          headers: { "content-type": "text/markdown" },
        });
      return new Response(
        `<html><body><a href='/docs/one'>Full documentation for this site</a></body></html>`,
        { headers: { "content-type": "text/html" } },
      );
    },
  });
  const runtime = createRuntime({
    allowPrivateNetwork: true,
    statePath: ":memory:",
  });
  const root = server.url.origin;
  try {
    for (const path of ["/", "/md"]) {
      const request = {
        url: root + path,
        include: /\/docs\//,
        exclude: /skip|index/,
        httpOnly: true,
      };
      const expected =
        path === "/"
          ? [root + "/docs/one"]
          : [root + "/docs/one", root + "/docs/two"];
      expect(await runtime.map(request)).toEqual(expected);
      const pages = [];
      for await (const item of runtime.crawl({
        ...request,
        maxDepth: 1,
        format: "markdown",
        sitemaps: false,
      })) {
        if (item.depth) pages.push(item.url);
        else
          expect(item.result.content.payload).toBe(
            item.result.content.markdown,
          );
      }
      expect(pages.sort()).toEqual(expected);
    }
  } finally {
    await runtime.close();
    server.stop(true);
  }
});

test("optional discovery timeouts retain page links and honor parent abort", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === "/robots.txt")
        return new Response(null, { status: 404 });
      if (pathname === "/sitemap.xml") await Bun.sleep(1000);
      return new Response(
        `<html><body><a href='/guide'>Read the complete guide</a></body></html>`,
        { headers: { "content-type": "text/html" } },
      );
    },
  });
  const runtime = createRuntime({
    allowPrivateNetwork: true,
    statePath: ":memory:",
  });
  const url = server.url.href;
  const warnings: string[] = [];
  try {
    expect(
      await runtime.map({
        url,
        timeoutMs: 600,
        onWarning: (w) => warnings.push(w),
      }),
    ).toEqual([url, url + "guide"]);
    expect(warnings).toHaveLength(1);
    const pages = [];
    for await (const item of runtime.crawl({ url, runTimeoutMs: 600 })) {
      pages.push(item.url);
      if (!item.depth) expect(item.result.warnings.join()).toContain("Sitemap");
    }
    expect(pages).toEqual([url, url + "guide"]);
    await expect(
      runtime.map({ url }, AbortSignal.timeout(50)),
    ).rejects.toMatchObject({ code: "DEADLINE_EXCEEDED" });
  } finally {
    await runtime.close();
    server.stop(true);
  }
});

test("links respect the first base, normalized origin, regex filters and credentials", () => {
  const html = `<a href='one#x'>Read <b>more</b></a><base href='/docs/'><base href='/ignored/'>
    <a href='./one#y'>Repeated</a><a href='//sub.example.org/docs/two'>Two</a>
    <a href='/docs/private'>Hidden</a><a href='/outside'>Home</a><a href='//fakeexample.org/docs/foo'>Wrong</a>
    <a href='https://me:secret@example.org/docs/data'>Secret</a><a href='javascript:void(0)'>Skip</a>`;
  const opts = { include: /\/docs\//g, exclude: [/private/] };
  const url = "https://EXAMPLE.org:443/index.html";
  expect(extractLinks(html, url, opts)).toEqual([
    { url: "https://example.org/docs/one", anchor: "Read more" },
  ]);
  expect(
    extractLinks(html, url, { ...opts, entireDomain: true }).map(
      (l) => l.anchor,
    ),
  ).toEqual(["Read more", "Two"]);
});

test("XML locations tolerate whitespace, bare ampersands, CDATA and namespaces", () => {
  expect(
    parseSitemap(
      ` \n<?xml version="1.0"?><urlset><url><loc>https://example.org/?a=1&b=2&amp;c=3</loc><image:image><image:loc>image</image:loc></image:image></url><url><loc><![CDATA[/foo?x&y]]></loc></url></urlset>`,
    ),
  ).toEqual({
    index: false,
    urls: ["https://example.org/?a=1&b=2&c=3", "/foo?x&y"],
  });
  expect(
    parseSitemap(
      `<sitemapindex><sitemap><loc>list.xml</loc></sitemap><sitemap><loc>2.xml</loc></sitemap></sitemapindex>`,
      1,
    ),
  ).toEqual({ index: true, urls: ["list.xml"] });
});

test("map combines robots, cyclic indexes, and start-page links with bounded BM25 ranking", async () => {
  const hits: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const { origin, pathname } = new URL(req.url);
      hits.push(pathname);
      switch (pathname) {
        case "/robots.txt":
          return new Response(
            ` User-agent: *\n SItemap: ${origin}/nested.xml # custom`,
          );
        case "/nested.xml":
          return new Response(
            "<sitemapindex><sitemap><loc>/nested.xml</loc></sitemap><sitemap><loc>/list.xml</loc></sitemap></sitemapindex>",
          );
        case "/list.xml":
          return new Response(
            "<urlset><url><loc>/library?a=1&b=2</loc></url><url><loc>https://other.test/</loc></url></urlset>",
          );
        case "/sitemap.xml":
          return new Response("<urlset><url><loc>/index</loc></url></urlset>");
        default:
          return new Response(
            `<html><body><a href='/science'>Astronomy handbook</a><a href='/index'>Index</a></body></html>`,
            { headers: { "content-type": "text/html" } },
          );
      }
    },
  });
  const runtime = createRuntime({ allowPrivateNetwork: true });
  const url = server.url.origin + "/";
  try {
    expect(await mapDomain(runtime, { url, query: "astronomy" })).toEqual([
      url + "science",
      url,
      url + "index",
      url + "library?a=1&b=2",
    ]);
    expect(hits.filter((x) => x === "/nested.xml")).toHaveLength(1);
    expect(await runtime.map({ url, maxSitemapDepth: 0 })).not.toContain(
      url + "library?a=1&b=2",
    );
    expect(await runtime.map({ url, maxUrls: 1, query: "astronomy" })).toEqual([
      url + "science",
    ]);
    expect(runtime.stats().browserSpawns).toBe(0);
  } finally {
    await runtime.close();
    server.stop(true);
  }
});

test("sitemap file and HTTP gzip respect the decoded size limit", async () => {
  const xml = `<urlset><!--${" ".repeat(2200000)}--><url><loc>/entry</loc></url></urlset>`;
  const gzip = Bun.gzipSync(xml);
  let coding = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      return req.url.endsWith("robots.txt")
        ? new Response("")
        : new Response(gzip, {
            headers: coding ? { "content-encoding": "gzip" } : {},
          });
    },
  });
  const runtime = createRuntime({ allowPrivateNetwork: true });
  const url = server.url.href;
  try {
    expect(await runtime.sitemapUrls({ url })).toEqual([url + "entry"]);
    const warnings: string[] = [];
    expect(
      await runtime.sitemapUrls({
        url,
        maxSitemapBytes: 65536,
        onWarning: (m) => warnings.push(m),
      }),
    ).toEqual([]);
    expect(warnings.join()).toContain("65536");
    coding = true;
    expect(await runtime.sitemapUrls({ url })).toEqual([url + "entry"]);
  } finally {
    await runtime.close();
    server.stop(true);
  }
});
