import { Deadline, ObxError, positive } from "../runtime/deadline";
import {
  followRedirects,
  validateUrl,
  type HttpOptions,
} from "./network-policy";
import {
  isBotBlock,
  isCloudflareChallenge,
  isVercelChallenge,
  isVercelCheckpointHtml,
} from "./bot-block";
import { evaluateQuality } from "../content/quality";
import { isTextual, sniffMedia } from "./media";
import { inspectHtml } from "./html";
import type { AcquiredSource, Escalation } from "./source";

export const MARKDOWN_ACCEPT =
  "text/markdown;q=1.0, text/x-markdown;q=0.9, text/plain;q=0.8, text/html;q=0.7, */*;q=0.1";
export const OPENCODE_USER_AGENT =
  "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OpenCode-User/1.0; +https://opencode.ai";
const docs =
  /(?:^|\/)(?:docs?|guides?|guidebook|references?|apis?|changelog|blog|faq|manuals?|learn|tutorials?|sdks?|quickstart|getting-started|handbook|book|courses?|wiki)(?:\/|$)/i;
const decoder = new TextDecoder();
const htmlStart =
  /^\s*(?:<!doctype html|<html\b|<head\b|<body\b|<main\b|<div\b)/i;

export async function collectBody(
  response: Response,
  maxBytes = 5 * 1024 * 1024,
) {
  positive(maxBytes, "maxBytes");
  const overflow = new ObxError(
    "BODY_TOO_LARGE",
    `Response exceeds ${maxBytes} bytes`,
  );
  const size = Number(response.headers.get("content-length"));
  if (size > maxBytes) {
    await response.body?.cancel();
    throw overflow;
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  let body = new Uint8Array(Math.min(maxBytes, 64 * 1024));
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return body.subarray(0, length);
      const next = length + value.byteLength;
      if (next > maxBytes) {
        void reader.cancel().catch(() => {});
        throw overflow;
      }
      if (next > body.length) {
        const grown = new Uint8Array(
          Math.min(maxBytes, Math.max(next, body.length * 2)),
        );
        grown.set(body);
        body = grown;
      }
      body.set(value, length);
      length = next;
    }
  } finally {
    reader.releaseLock();
  }
}

function markdown(text: string) {
  return {
    text,
    markdown: text,
    title:
      text
        .match(/^#[ \t]+(.+)$/m)?.[1]
        .trim()
        .slice(0, 512) ?? "",
  };
}

function indexEntry(body: string, url: URL) {
  const path = url.pathname.replace(/\/+$/, "");
  let best: URL | undefined;
  for (const match of body.matchAll(
    /\]\(\s*<?([^\s)>]+)|^\s*(https?:\/\/\S+)\s*$/gm,
  )) {
    const entry = URL.parse(match[1] ?? match[2], url.origin);
    if (
      !entry ||
      entry.origin !== url.origin ||
      entry.username ||
      entry.password
    )
      continue;
    const normalized = entry.pathname
      .replace(/\/+$/, "")
      .replace(/\.mdx?$/i, "");
    if (!normalized.endsWith(path)) continue;
    if (!/\.mdx?$/i.test(entry.pathname)) entry.pathname = normalized + ".md";
    if (normalized === path) return entry;
    if (!best || best.pathname.length < entry.pathname.length) best = entry;
  }
  return best;
}

async function probe(url: URL, options: HttpOptions, deadline: Deadline) {
  const path = url.pathname.replace(/\/+$/, "");
  if (
    !(
      options.probeMarkdownSiblings ??
      (options.format ?? "markdown") === "markdown"
    ) ||
    !docs.test(path) ||
    /\.(mdx?|txt)$/i.test(path) ||
    deadline.remainingMs() < 1600
  )
    return;
  const window = new Deadline(
    Math.min(1200, deadline.remainingMs() - 1500),
    deadline.signal(),
  );
  async function get(target: URL): Promise<AcquiredSource | undefined> {
    try {
      const budget = new Deadline(
        Math.min(600, window.timeout()),
        window.signal(),
      );
      const { response, url: final } = await followRedirects(
        target,
        { allowPrivateNetwork: options.allowPrivateNetwork },
        budget,
        {
          Accept: MARKDOWN_ACCEPT,
          "Accept-Language": "en-US,en;q=0.9",
          "User-Agent": OPENCODE_USER_AGENT,
        },
        true,
      );
      const contentType =
        response.headers.get("content-type") ?? "text/markdown";
      if (response.status !== 200 || /html/i.test(contentType)) {
        await response.body?.cancel();
        return;
      }
      const bytes = await collectBody(
        response,
        Math.min(options.maxBytes ?? Infinity, 2 * 1024 * 1024),
      );
      const text = decoder.decode(bytes);
      if (
        !text.trim() ||
        htmlStart.test(text) ||
        sniffMedia(bytes) ||
        text.includes("\0")
      )
        return;
      return {
        mode: "md-suffix",
        finalUrl: final.href,
        status: 200,
        contentType,
        transportBytes: bytes.length,
        documentBytes: bytes.length,
        truncated: false,
        ...markdown(text),
      };
    } catch {
      return;
    } // A probe miss must leave time for the main request.
  }
  const sibling = new URL(url);
  sibling.pathname = path + ".md";
  const hit = await get(sibling);
  if (hit) return hit;
  const index = await get(new URL("/llms.txt", url));
  const entry = index && indexEntry(index.text, url);
  if (entry && entry.href !== sibling.href) {
    const match = await get(entry);
    if (match) {
      match.mode = "llms-txt";
      return match;
    }
  }
}

function refreshTarget(value: string, from: URL) {
  const match = /^(\d+(?:\.\d+)?)\s*;\s*url\s*=\s*(.+)$/i.exec(value);
  if (!match || Number(match[1]) > 1) return;
  const target = URL.parse(match[2].replace(/^['"]|['"]$/g, ""), from);
  if (target && target.host === from.host && target.href !== from.href)
    return target;
}

export async function acquireHttp(
  input: string,
  options: HttpOptions = {},
  deadline = new Deadline(),
): Promise<AcquiredSource | Escalation> {
  let target = validateUrl(input, options.allowPrivateNetwork);
  const hit = await probe(target, options, deadline);
  if (hit) return hit;
  let custom = options.headers;
  let refreshed = false;
  const accept =
    options.format === "html" ||
    options.format === "rawHtml" ||
    options.format === "json"
      ? "text/html, application/xhtml+xml;q=0.9, */*;q=0.1"
      : MARKDOWN_ACCEPT;
  while (true) {
    const headers = new Headers(custom);
    const hop = await followRedirects(
      target,
      { ...options, headers },
      deadline,
      {
        accept,
        "accept-language": "en-US,en;q=0.9",
        "user-agent": OPENCODE_USER_AGENT,
      },
    );
    const { response, url } = hop;
    custom = hop.custom;
    const status = response.status;
    const canEscalate = !options.httpOnly && ![404, 410, 500].includes(status);
    const vercelChallenge = isVercelChallenge(status, response.headers);
    if (
      canEscalate &&
      (vercelChallenge || isCloudflareChallenge(status, response.headers))
    ) {
      await response.body?.cancel();
      return {
        escalate: true,
        reason: vercelChallenge ? "vercel-challenge" : "cf-challenge",
        status,
        finalUrl: url.href,
      };
    }
    if (canEscalate && (status === 403 || status === 429 || status === 503)) {
      // Inspect only a bounded prefix for a more specific reason. The status
      // alone is sufficient even if the body is empty, binary or oversized.
      const reader = response.body?.getReader();
      // A slow or broken error stream must not consume the browser budget.
      const prefix =
        reader &&
        (await Promise.race([
          reader.read().then(
            ({ value }) => value,
            () => undefined,
          ),
          new Promise<undefined>((resolve) => setTimeout(resolve, 10)),
        ]));
      void reader?.cancel().catch(() => {});
      const sample = decoder.decode(
        prefix?.subarray(0, Math.min(options.maxBytes ?? 65536, 65536)),
      );
      return {
        escalate: true,
        reason: isVercelCheckpointHtml(sample)
          ? "vercel-challenge"
          : isBotBlock(sample)
            ? "bot-block"
            : (`http-${status}` as "http-403" | "http-429" | "http-503"),
        status,
        finalUrl: url.href,
      };
    }
    const bytes = await collectBody(response, options.maxBytes);
    const contentType = response.headers.get("content-type") ?? "text/plain";
    const base = {
      status,
      finalUrl: url.href,
      contentType,
      transportBytes: bytes.length,
      documentBytes: bytes.length,
      truncated: false,
    };
    const media = sniffMedia(bytes);
    if (media)
      return {
        ...base,
        mode: "http-media",
        media: bytes,
        contentType: media,
        title: "",
        text: "",
      };
    const body = decoder.decode(bytes);
    if (!/html/i.test(contentType) && !htmlStart.test(body)) {
      if (!isTextual(contentType))
        throw new ObxError("UNSUPPORTED_MEDIA", "Unsupported binary response");
      return { ...base, mode: "http-markdown", ...markdown(body) };
    }
    if (canEscalate && isVercelCheckpointHtml(body))
      return { escalate: true, reason: "vercel-challenge" };
    if (canEscalate && isBotBlock(body))
      return { escalate: true, reason: "bot-block" };
    const { title, text, refresh } = inspectHtml(body);
    const next = response.ok && !refreshed && refreshTarget(refresh, url);
    if (next) {
      if (next.origin !== url.origin) custom = undefined;
      refreshed = true;
      target = next;
      continue;
    }
    const quality = evaluateQuality({
      ...base,
      stage: "static-html",
      text,
      title,
    });
    const needsRendering = !text
      ? /<script\b/i.test(body)
      : /<script\b(?![^>]*\btype\s*=\s*["']?application\/(?:ld\+)?json)(?:[^>]*\bsrc\s*=|[^>]*>\s*[\w$({])/i.test(
          body,
        );
    if (
      canEscalate &&
      response.ok &&
      !["rawHtml", "html", "json"].includes(options.format ?? "") &&
      (quality.reason === "THIN_SHELL" ||
        (quality.state !== "ok" && needsRendering))
    )
      return { escalate: true, reason: "thin-shell" };
    return { ...base, mode: "http-html", title, text, rawHtml: body };
  }
}
