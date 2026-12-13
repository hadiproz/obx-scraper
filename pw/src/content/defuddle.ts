import { Defuddle } from "defuddle/node";
import { parseHTML } from "linkedom";
import { ObxError } from "../runtime/deadline";
import { jsonLdOf } from "./structured";

export function parsePage(html: string, selector?: string) {
  const { document } = parseHTML(
    /<html\b/i.test(html)
      ? html
      : `<html>${/<body\b/i.test(html) ? html : `<body>${html}</body>`}</html>`,
  );
  if (selector !== undefined) {
    let element;
    try {
      element = document.querySelector(selector);
    } catch {
      throw new ObxError("INVALID_SELECTOR", "Invalid content selector");
    }
    if (!element)
      throw new ObxError("SELECTOR_MISS", "Content selector did not match");
    return { document, element };
  }
  return { document };
}

export async function mainContent(
  html: string,
  url: string,
  contentSelector?: string,
) {
  const { document } = parsePage(html, contentSelector);
  const link = document.querySelector('link[rel~="canonical"]');
  const canonical = link?.getAttribute("href");
  const resolved = canonical && URL.parse(canonical, url)?.href;
  if (resolved) link?.setAttribute("href", resolved);
  else link?.remove();
  const openGraph = Object.fromEntries(
    Array.from(document.querySelectorAll('meta[property^="og:"]'), (tag) => [
      tag.getAttribute("property")!,
      tag.getAttribute("content") ?? "",
    ]),
  );
  const jsonLd = jsonLdOf(document, true);
  const lang = document.documentElement.lang;
  const title = document.querySelector("title")?.textContent?.trim();
  let attempted = false;
  const result = await Defuddle(document, url, {
    markdown: true,
    useAsync: false,
    fetch: Object.assign(async (): Promise<Response> => {
      attempted = true;
      throw new ObxError("NETWORK_DENIED", "Content compilation is offline");
    }, globalThis.fetch),
    contentSelector,
  });
  if (attempted)
    throw new ObxError("NETWORK_DENIED", "Unexpected compiler fetch attempt");
  return {
    markdown: result.content.trim(),
    metadata: {
      title: result.title || title || "",
      author: result.author,
      published: result.published,
      description: result.description,
      site: result.site,
      lang: lang || result.language,
      canonical: resolved || canonical || "",
      openGraph,
      jsonLd,
    },
  };
}
