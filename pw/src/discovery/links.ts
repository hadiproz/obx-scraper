import { Parser } from "htmlparser2";

export interface LinkOptions {
  entireDomain?: boolean;
  include?: RegExp | readonly RegExp[];
  exclude?: RegExp | readonly RegExp[];
}
export interface Link {
  url: string;
  anchor: string;
}

export function normalizeUrl(value: string, base?: string) {
  const url = URL.parse(value, base);
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password)
    return;
  url.hash = "";
  return url.href;
}

export function linkFilter(start: string, options: LinkOptions = {}) {
  const root = new URL(start);
  function patterns(value: LinkOptions["include"]) {
    return (value instanceof RegExp ? [value] : (value ?? [])).map(
      (p) => new RegExp(p.source, p.flags.replace(/[gy]/g, "")),
    );
  }
  const include = patterns(options.include),
    exclude = patterns(options.exclude);
  return (href: string) => {
    const url = new URL(href);
    const inScope =
      url.origin === root.origin ||
      (options.entireDomain &&
        (url.hostname === root.hostname ||
          url.hostname.endsWith("." + root.hostname)));
    return (
      !!inScope &&
      (!include.length || include.some((re) => re.test(href))) &&
      !exclude.some((re) => re.test(href))
    );
  };
}

export function extractLinks(
  html: string,
  documentUrl: string,
  options: LinkOptions = {},
  start = documentUrl,
) {
  const raw: Link[] = [];
  let base: string | undefined, current: Link | undefined;
  new Parser({
    onopentag(tag, attrs) {
      if (tag === "base" && attrs.href !== undefined)
        base ??= normalizeUrl(attrs.href, documentUrl) ?? documentUrl;
      if (tag === "a" || tag === "area") {
        if (!attrs.href?.trim()) return;
        current = {
          url: attrs.href,
          anchor: attrs["aria-label"] || attrs.alt || "",
        };
        raw.push(current);
      }
    },
    ontext(text) {
      if (current && current.anchor.length < 512)
        current.anchor += text.slice(0, 512);
    },
    onclosetag(tag) {
      if (tag === "a" || tag === "area") current = undefined;
    },
  }).end(html);
  const allowed = linkFilter(start, options);
  const seen = new Set<string>();
  const links: Link[] = [];
  for (const item of raw) {
    const url = normalizeUrl(item.url, base ?? documentUrl);
    if (url && !seen.has(url) && allowed(url)) {
      seen.add(url);
      links.push({
        url,
        anchor: item.anchor.trim().replace(/\s+/g, " ").slice(0, 512),
      });
    }
  }
  return links;
}
