import { Parser } from "htmlparser2";
import { ObxError, positive } from "../runtime/deadline";

const omitted = new Set(
  "head title script style noscript iframe object embed template".split(" "),
);
const boundaries = new Set(
  "address article aside div dl dt dd details figure figcaption footer header main nav p section form".split(
    " ",
  ),
);
const markers = new Map(
  Object.entries({
    strong: "**",
    b: "**",
    i: "*",
    em: "*",
    del: "~~",
    strike: "~~",
    s: "~~",
    summary: "**",
  }),
);
const encoder = new TextEncoder();
export const MAX_MARKDOWN_BYTES = 4 * 1024 * 1024;

class Writer {
  parts: string[] = [];
  gap = 0;
  space = false;
  opening = false;
  prefix = "";
  constructor(
    public room: number,
    private readonly onTruncate: () => void,
  ) {}

  append(value: string) {
    if (!value) return;
    if (!this.room) {
      this.onTruncate();
      return;
    }
    const bytes = encoder.encode(value).length;
    if (bytes > this.room) {
      this.onTruncate();
      const { read } = encoder.encodeInto(value, new Uint8Array(this.room));
      this.parts.push(value.slice(0, read));
      this.room = 0;
    } else {
      this.parts.push(value);
      this.room -= bytes;
    }
  }

  break(lines = 2) {
    this.gap = Math.max(lines, this.gap);
    this.space = false;
  }

  write(value: string, closing = false) {
    if (!value) return;
    if (!this.room) {
      this.onTruncate();
      return;
    }
    if (this.gap || !this.parts.length) {
      if (this.parts.length)
        this.append(this.gap === 2 ? `\n${this.prefix.trimEnd()}\n` : "\n");
      this.append(this.prefix);
    } else if (this.space && !closing && !this.parts.at(-1)?.endsWith(" "))
      this.append(" ");
    this.gap = 0;
    this.opening = false;
    this.space &&= closing;
    this.append(value);
  }

  result() {
    return this.parts.join("").trimEnd();
  }
}

function renderTable(rows: string[][], align: string[]) {
  const width = rows[0]?.length;
  if (!width || rows.some((row) => row.length !== width))
    return rows.map((row) => row.join(" · ")).join("\n\n");
  const lines = rows.map((row) => `| ${row.join(" | ")} |`);
  lines.splice(1, 0, `| ${align.join(" | ")} |`);
  return lines.join("\n");
}

function destination(url: string) {
  return url.replace(/\s+/g, "%20").replace(/[()\\]/g, "\\$&");
}

function isChrome(tag: string, attrs: Record<string, string>, parent?: string) {
  if (tag === "header") return parent !== "article" && parent !== "main";
  return (
    tag === "nav" ||
    tag === "footer" ||
    tag === "aside" ||
    /^(navigation|banner|contentinfo)$/i.test(attrs.role ?? "") ||
    /(?:^|\s)(cookie|modal|sidebar|navbar|breadcrumb)(?:\s|$)/i.test(
      attrs.class ?? "",
    )
  );
}

export function streamHtml(
  html: string,
  options: number | { maxBytes?: number; stripChrome?: boolean } = {},
) {
  const { maxBytes = MAX_MARKDOWN_BYTES, stripChrome = false } =
    typeof options === "number" ? { maxBytes: options } : options;
  const parents: string[] | undefined = stripChrome ? [] : undefined;
  let truncated = false;
  const markTruncated = () => (truncated = true);
  const output = new Writer(positive(maxBytes, "maxBytes"), markTruncated);
  let writer = output;
  let hidden = 0,
    title = "",
    inTitle = false;
  const lists: (number | null)[] = [];
  const exits: (() => void)[] = [];
  let code: { body: Writer; language: string } | undefined;
  type Grid = { rows: string[][]; align: string[]; room: number };
  let table: Grid | undefined;
  const noop = () => {};
  let anchor: { href: string; start: number; writer: Writer } | undefined;
  function finishLink() {
    if (!anchor || anchor.writer !== writer) return;
    writer.write(`](${destination(anchor.href)})`, true);
    anchor = undefined;
  }
  function block() {
    if (anchor && anchor.writer === writer) {
      if (writer.parts.length === anchor.start) return;
      finishLink();
    }
    writer.break();
  }
  function enter(tag: string, attrs: Record<string, string>): () => void {
    if (tag === "title") inTitle = true;
    if (
      hidden ||
      omitted.has(tag) ||
      (parents && isChrome(tag, attrs, parents.at(-1))) ||
      Object.hasOwn(attrs, "hidden") ||
      attrs["aria-hidden"]?.toLowerCase() === "true"
    ) {
      hidden++;
      return () => {
        hidden--;
        if (tag === "title") inTitle = false;
      };
    }
    const language =
      attrs.class?.match(/(?:^|\s)lang(?:uage)?-([\w.+#-]+)/)?.[1] ?? "";
    if (code) {
      if (tag === "code" && language) code.language = language;
      if (tag === "br") code.body.append("\n");
      return noop;
    }
    if (tag === "pre" || tag === "code") {
      const current = (code = {
        body: new Writer(writer.room, markTruncated),
        language,
      });
      return () => {
        code = undefined;
        const text = current.body.parts.join("");
        let length = tag === "pre" ? 3 : 1;
        for (const ticks of text.matchAll(/`+/g))
          length = Math.max(length, ticks[0].length + 1);
        const fence = "`".repeat(length);
        if (tag === "pre") {
          block();
          writer.write(fence + current.language);
          for (const line of text
            .replace(/\r\n?/g, "\n")
            .replace(/\n$/, "")
            .split("\n")) {
            writer.append("\n" + writer.prefix + line);
            if (!writer.room) break;
          }
          writer.append("\n" + writer.prefix + fence);
          block();
        } else {
          const pad = /^[ `]|[ `]$/.test(text) ? " " : "";
          writer.write(fence + pad + text + pad + fence);
        }
      };
    }
    if (tag === "table" && !table) {
      block();
      const grid: Grid = { rows: [], align: [], room: writer.room };
      table = grid;
      return () => {
        table = undefined;
        writer.write(renderTable(grid.rows, grid.align));
        block();
      };
    }
    if (table && writer === output) {
      const grid = table;
      if (tag === "tr" && grid.room > 0) {
        grid.rows.push([]);
        grid.room--;
      }
      if (tag === "td" || tag === "th") {
        const row = grid.rows.at(-1);
        const cell = (writer = new Writer(
          Math.max(0, grid.room),
          markTruncated,
        ));
        return () => {
          writer = output;
          if (!row || grid.room <= 0) return;
          if (grid.rows.length === 1) {
            const alignment =
              attrs.align || attrs.style?.match(/text-align:\s*(\w+)/)?.[1];
            grid.align.push(
              alignment === "center"
                ? ":---:"
                : alignment === "right"
                  ? "---:"
                  : alignment === "left"
                    ? ":---"
                    : "---",
            );
          }
          row.push(
            cell
              .result()
              .replace(/\s+/g, " ")
              .replace(/(?<!\\)\|/g, "\\|"),
          );
          grid.room = cell.room - 3;
        };
      }
      return noop;
    }
    if (tag === "blockquote" || tag === "li") {
      const prefix = writer.prefix;
      if (tag === "blockquote") {
        block();
        if (prefix.length < 128) writer.prefix += "> ";
      } else {
        writer.break(1);
        const index = lists.length - 1;
        const marker = lists[index] == null ? "- " : `${lists[index]++}. `;
        writer.write(marker);
        if (prefix.length < 128) writer.prefix += " ".repeat(marker.length);
      }
      return () => {
        writer.prefix = prefix;
        writer.break(tag === "li" ? 1 : 2);
      };
    }
    if (tag === "ul" || tag === "ol") {
      writer.break(lists.length ? 1 : 2);
      const start = Number.parseInt(attrs.start, 10);
      lists.push(
        tag === "ol" ? (Number.isSafeInteger(start) ? start : 1) : null,
      );
      return () => {
        lists.pop();
        writer.break(lists.length ? 1 : 2);
      };
    }
    if (/^h[1-6]$/.test(tag)) {
      block();
      if (!anchor) writer.write("#".repeat(Number(tag[1])) + " ");
      return block;
    }
    const mark = markers.get(tag);
    if (mark) {
      writer.write(mark);
      writer.opening = true;
      return () => {
        writer.write(mark, true);
        if (tag === "summary") block();
      };
    }
    if (tag === "a" && attrs.href) {
      writer.write("[");
      writer.opening = true;
      anchor = { href: attrs.href, start: writer.parts.length, writer };
      return finishLink;
    }
    if (tag === "img" && attrs.src)
      writer.write(
        `![${(attrs.alt ?? "").replace(/]/g, "\\]")}](${destination(attrs.src)})`,
      );
    if (tag === "br") {
      writer.write("  ", true);
      writer.break(1);
    }
    if (tag === "hr") {
      block();
      writer.write("---");
      block();
    }
    if (boundaries.has(tag)) {
      if (!lists.length || !writer.parts.at(-1)?.endsWith(" ")) block();
      return block;
    }
    return noop;
  }
  const parser = new Parser({
    onopentag(tag, attrs) {
      if (exits.length >= 10_000)
        throw new ObxError("HTML_DEPTH", "HTML nesting exceeds 10000 levels");
      exits.push(enter(tag, attrs));
      parents?.push(tag);
    },
    onclosetag() {
      parents?.pop();
      exits.pop()?.();
    },
    ontext(value) {
      if (inTitle && title.length < 512)
        title += value.slice(0, 512 - title.length);
      if (hidden) return;
      if (code) return code.body.append(value);
      if (table && writer === output && !value.trim()) return;
      const text = value.replace(/\s+/g, " ");
      writer.space ||= !writer.opening && text.startsWith(" ");
      writer.write(text.trim().replace(/[\\`*\[\]<>~]/g, "\\$&"));
      writer.space ||= !writer.opening && text.endsWith(" ");
    },
  });
  // encodeInto never splits a Unicode scalar between parser writes.
  const chunk = new Uint8Array(65536);
  let offset = 0;
  for (; offset < html.length && output.room;) {
    const part = html.slice(offset, offset + chunk.length);
    let { read } = encoder.encodeInto(part, chunk);
    if (offset + read < html.length && /[\ud800-\udbff]/.test(part[read - 1]))
      read--;
    parser.write(part.slice(0, read));
    offset += read;
  }
  if (offset < html.length) markTruncated();
  parser.end();
  return { markdown: output.result(), title: title.trim(), truncated };
}

export function htmlToMarkdown(html: string, maxBytes?: number) {
  return streamHtml(html, maxBytes).markdown;
}
