import { afterAll, expect, test } from "bun:test";
import { acquireHttp, collectBody } from "../src/acquire/http";
import {
  isBotBlock,
  isCloudflareChallenge,
  isVercelChallenge,
  isVercelCheckpointHtml,
  isThinShell,
} from "../src/acquire/bot-block";
import { sniffMedia, isTextual } from "../src/acquire/media";
import { validateUrl } from "../src/acquire/network-policy";
import { fixtureServer } from "./fixture-server";

const site = fixtureServer();
const other = fixtureServer();
afterAll(() => {
  site.close();
  other.close();
});
const local = { allowPrivateNetwork: true };
const get = (path: string) => acquireHttp(site.origin + path, local);

test("URL validation rejects credentials, unsupported schemes and private address forms", () => {
  for (const input of [
    "file:///etc",
    "not a URL",
    "https://u:p@host",
    "http://user@host",
  ])
    expect(() => validateUrl(input, true)).toThrow();
  for (const host of [
    "localhost.",
    "a.localhost",
    "127.1",
    "2130706433",
    "0x7f000001",
    "10.1.2.3",
    "172.31.1.1",
    "192.168.9.1",
    "[::1]",
    "[fd12::1]",
    "[::ffff:127.0.0.1]",
  ]) {
    expect(() => validateUrl(`http://${host}`)).toThrow("Private");
    expect(() => validateUrl(`http://${host}`, true)).not.toThrow();
  }
  for (const host of [
    "169.254.169.254",
    "169.254.1.1",
    "metadata.google.internal",
    "[fe90::1]",
    "[fd00:ec2::254]",
    "[::ffff:169.254.169.254]",
  ])
    expect(() => validateUrl(`http://${host}`, true)).toThrow("blocked");
});

test("manual redirects check every target, enforce a hop limit and remove cross-origin headers", async () => {
  const headers = { "x-custom": "test", authorization: "Bearer example" };
  await acquireHttp(site.origin + "/redirect", { ...local, headers });
  expect(site.hits.at(-1)?.headers.get("x-custom")).toBe("test");
  await acquireHttp(site.origin + "/redirect?to=" + other.origin + "/static", {
    ...local,
    headers,
  });
  expect(other.hits.at(-1)?.headers.has("x-custom")).toBe(false);
  expect(other.hits.at(-1)?.headers.has("authorization")).toBe(false);
  await expect(get("/redirect?to=http://169.254.169.254")).rejects.toThrow(
    "blocked",
  );
  await expect(get("/redirect?to=http://bad@localhost")).rejects.toThrow(
    "credentials",
  );
  await expect(get("/loop")).rejects.toThrow("10 HTTP redirects");
  expect(site.hits.filter((h) => h.path === "/loop")).toHaveLength(11);
});

test("body cap cancels declared overflow before reading and chunked overflow midstream", async () => {
  for (const declared of [true, false]) {
    let cancelled = false,
      pulls = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          pulls++;
          c.enqueue(new Uint8Array(8));
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const response = new Response(
      stream,
      declared ? { headers: { "content-length": "32" } } : {},
    );
    await expect(collectBody(response, 12)).rejects.toThrow("exceeds");
    expect(cancelled).toBe(true);
    expect(pulls).toBe(declared ? 0 : 2);
  }
  await expect(
    acquireHttp(site.origin + "/large", { ...local, maxBytes: 100 }),
  ).rejects.toThrow("exceeds");
});

test("Markdown sibling then index discovery, negotiation and explicit opt-out", async () => {
  expect(await get("/docs/direct")).toMatchObject({
    mode: "md-suffix",
    title: "/docs/direct.md",
  });
  expect(await get("/docs/indexed")).toMatchObject({
    mode: "llms-txt",
    title: "/docs/indexed.mdx",
  });
  expect(await get("/negotiate")).toMatchObject({
    mode: "http-markdown",
    markdown: "# Negotiated",
  });
  expect(site.hits.at(-1)?.headers.get("accept")).toBe(
    "text/markdown;q=1.0, text/x-markdown;q=0.9, text/plain;q=0.8, text/html;q=0.7, */*;q=0.1",
  );
  expect(
    await acquireHttp(site.origin + "/docs/direct", {
      ...local,
      probeMarkdownSiblings: false,
    }),
  ).toMatchObject({ title: "Negotiated" });
});

test("llms.txt cannot replace a current page with an archived suffix match", async () => {
  expect(await get("/docs/guide")).toMatchObject({
    mode: "http-html",
    text: expect.stringContaining("Current guide"),
  });
  expect(site.hits.some((hit) => hit.path === "/archive/docs/guide.md")).toBe(
    false,
  );
});

test("one meta refresh and immediate Cloudflare escalation", async () => {
  expect(await get("/refresh")).toMatchObject({
    finalUrl: site.origin + "/static",
  });
  expect(await get("/double")).toMatchObject({
    finalUrl: site.origin + "/refresh",
  });
  expect(await get("/cf-always")).toMatchObject({
    escalate: true,
    reason: "cf-challenge",
    status: 403,
  });
  expect(site.hits.filter((h) => h.path === "/cf-always")).toHaveLength(1);
  expect(isCloudflareChallenge(403, new Headers())).toBe(false);
  expect(
    isCloudflareChallenge(429, new Headers({ "cf-mitigated": "challenge" })),
  ).toBe(false);
});

test("Vercel Security Checkpoint header and title escalate without body false positives", async () => {
  expect(
    isVercelChallenge(429, new Headers({ "x-vercel-mitigated": "challenge" })),
  ).toBe(true);
  expect(
    isVercelChallenge(403, new Headers({ "x-vercel-mitigated": "Challenge" })),
  ).toBe(true);
  expect(
    isVercelChallenge(503, new Headers({ "x-vercel-mitigated": "challenge" })),
  ).toBe(true);
  expect(
    isVercelChallenge(200, new Headers({ "x-vercel-mitigated": "challenge" })),
  ).toBe(false);
  expect(isVercelChallenge(429, new Headers())).toBe(false);
  expect(
    isVercelChallenge(200, new Headers({ "x-vercel-mitigated": "allow" })),
  ).toBe(false);
  expect(
    isVercelCheckpointHtml(
      "<html><head><title>Vercel Security Checkpoint</title></head></html>",
    ),
  ).toBe(true);
  expect(
    isBotBlock("<title>Vercel Security Checkpoint</title><p>blocked</p>"),
  ).toBe(true);
  expect(
    isBotBlock(
      "<article><p>This article mentions DataDome, Cloudflare, and the Vercel Security Checkpoint product in prose.</p></article>",
    ),
  ).toBe(false);
  expect(await get("/vercel")).toMatchObject({
    escalate: true,
    reason: "vercel-challenge",
    status: 429,
  });
  expect(site.hits.filter((h) => h.path === "/vercel")).toHaveLength(1);
  expect(await get("/vercel-title")).toMatchObject({
    escalate: true,
    reason: "vercel-challenge",
    status: 429,
  });
});

test("status fallback handles all body types and excludes ordinary errors", async () => {
  for (const code of [403, 429, 503]) {
    for (const query of [
      "",
      "&body=busy",
      "&type=application/json&body={}",
      "&type=text/html&body=<p>busy</p>",
      "&type=application/octet-stream&body=abc",
    ]) {
      expect(await get(`/status?code=${code}${query}`)).toMatchObject({
        escalate: true,
        reason: `http-${code}`,
        status: code,
      });
    }
  }
  for (const status of [404, 410, 500]) {
    expect(
      await get(
        `/status?code=${status}&type=text/html&body=<title>Captcha</title>`,
      ),
    ).toMatchObject({ status, mode: "http-html" });
  }
});

test("HTTP-only returns challenge pages, errors and shells directly", async () => {
  for (const path of [
    "/cf-always",
    "/vercel",
    "/vercel-title",
    "/bot",
    "/spa",
    "/status?code=403",
    "/status?code=429",
    "/status?code=503",
  ]) {
    const before = site.hits.length;
    const result = await acquireHttp(site.origin + path, {
      ...local,
      httpOnly: true,
    });
    expect(result).toMatchObject({ mode: expect.stringMatching(/^http-/) });
    expect(site.hits.length).toBe(before + 1);
  }
});

test("bot gates and thin shells use visible text and strict boundaries", async () => {
  for (const sample of ["cf-turnstile", "px-captcha", "Complete this captcha"])
    expect(isBotBlock(sample)).toBe(true);
  expect(
    isBotBlock("This article explains DataDome and Cloudflare products."),
  ).toBe(false);
  expect(
    isBotBlock("<title>Access denied</title><p>Cloudflare security check</p>"),
  ).toBe(true);
  expect(await get("/bot")).toMatchObject({ reason: "bot-block" });
  expect(await get("/spa")).toMatchObject({ reason: "thin-shell" });
  expect(isThinShell(3000, 199)).toBe(true);
  expect(isThinShell(3000, 200)).toBe(false);
  expect(isThinShell(100000, 499)).toBe(true);
  expect(isThinShell(100000, 500)).toBe(false);
});

test("magic bytes override MIME labels and preserve the source", async () => {
  expect(sniffMedia(Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10))).toBe(
    "image/png",
  );
  expect(sniffMedia(Uint8Array.of(255, 216, 255))).toBe("image/jpeg");
  for (const [raw, mime] of [
    ["GIF89a", "image/gif"],
    ["RIFF1234WEBP", "image/webp"],
    ['<?xml version="1.0"?><svg/>', "image/svg+xml"],
  ])
    expect(sniffMedia(new TextEncoder().encode(raw))).toBe(mime);
  expect(await get("/pdf")).toMatchObject({
    mode: "http-media",
    contentType: "application/pdf",
    transportBytes: 8,
  });
  expect(isTextual("application/ld+json; charset=utf-8")).toBe(true);
  expect(isTextual("application/octet-stream")).toBe(false);
});
