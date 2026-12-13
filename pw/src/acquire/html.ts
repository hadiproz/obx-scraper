function clean(value: string) {
  const entities: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
  };
  return value
    .replace(
      /&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[\da-f]+);/gi,
      (raw, key: string) => {
        if (!key.startsWith("#")) return entities[key.toLowerCase()];
        const n = Number(key.slice(1).replace(/^x/i, "0x"));
        return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : raw;
      },
    )
    .replace(/\s+/g, " ")
    .trim();
}

export function inspectHtml(html: string) {
  let title = "",
    refresh = "",
    text = "";
  const visible = new HTMLRewriter()
    .on("title", {
      text(chunk) {
        title += chunk.text;
      },
    })
    .on("meta", {
      element(el) {
        if (el.getAttribute("http-equiv")?.toLowerCase() === "refresh")
          refresh ||= el.getAttribute("content") ?? "";
      },
    })
    .on(
      'head,title,script,style,template,noscript,iframe,object,[hidden],[aria-hidden="true"]',
      {
        element(el) {
          el.remove();
        },
      },
    )
    .transform(html);
  new HTMLRewriter()
    .onDocument({
      text(chunk) {
        if (chunk.text) text += chunk.text + " ";
      },
    })
    .transform(visible);
  return {
    title: clean(title).slice(0, 512),
    text: clean(text),
    refresh: clean(refresh),
  };
}
