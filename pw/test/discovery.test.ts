import { test, expect } from "bun:test";
import { createRuntime, extractLinks, parseSitemap, mapDomain } from "../src";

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
