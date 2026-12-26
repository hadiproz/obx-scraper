/// <reference lib="dom" />
import type { Page } from "playwright-core";
import { Deadline, ObxError, positive } from "../runtime/deadline";
import { inspectHtml } from "../acquire/html";

export interface CaptureOptions {
  maxBytes?: number;
  maxNodes?: number;
  preserveRaw?: boolean;
  stripDataUri?: boolean;
}

export async function capture(
  page: Page,
  options: CaptureOptions = {},
  deadline = new Deadline(),
) {
  if (options.stripDataUri && options.preserveRaw) {
    throw new ObxError(
      "INVALID_OPTION",
      "Cannot combine --strip-data-uri with --format rawHtml",
    );
  }
  const limits = {
    maxBytes: positive(options.maxBytes ?? 4 * 1024 * 1024, "maxBytes"),
    maxNodes: positive(options.maxNodes ?? 50_000, "maxNodes"),
    preserveRaw: Boolean(options.preserveRaw),
    stripDataUri: Boolean(options.stripDataUri),
  };
  // Walk iteratively in the renderer. Never serialize a whole subtree across CDP.
  const result = await deadline.run(() =>
    page.evaluate(({ maxBytes, maxNodes, preserveRaw, stripDataUri }) => {
      const VOID = new Set([
        "AREA",
        "BASE",
        "BR",
        "COL",
        "EMBED",
        "HR",
        "IMG",
        "INPUT",
        "LINK",
        "META",
        "PARAM",
        "SOURCE",
        "TRACK",
        "WBR",
      ]);
      const SKIP_SUBTREE = new Set(["SVG", "STYLE", "NOSCRIPT", "TEMPLATE"]);
      const pieces: string[] = [];
      let bytes = 0,
        nodes = 0,
        truncated = false,
        strippedDataUris = 0,
        strippedBytes = 0;

      function utf8Length(str: string) {
        let n = 0;
        for (let i = 0; i < str.length; i++) {
          const c = str.charCodeAt(i);
          if (c < 0x80) n += 1;
          else if (c < 0x800) n += 2;
          else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
            n += 4;
            i++;
          } else n += 3;
        }
        return n;
      }

      function append(value: string) {
        if (!value) return;
        const room = maxBytes - bytes;
        if (room <= 0) {
          truncated = true;
          return;
        }
        const part = value.length > room + 1 ? value.slice(0, room + 1) : value;
        const length = utf8Length(part);
        if (length <= room) {
          pieces.push(part);
          bytes += length;
          return;
        }
        // Stop before the first code point that cannot fit in the remaining bytes.
        let read = 0;
        for (const character of part) {
          const cp = character.codePointAt(0)!;
          const size = cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
          if (bytes + size > maxBytes) break;
          read += character.length;
          bytes += size;
        }
        pieces.push(part.slice(0, read));
        truncated = true;
      }

      function serializeOpenTag(el: Element) {
        const tag = el.tagName.toLowerCase();
        let out = "<" + tag;
        const attrs = el.attributes;
        for (let i = 0; i < attrs.length; i++) {
          const a = attrs[i];
          if (
            stripDataUri &&
            !preserveRaw &&
            /^\s*data:image\//i.test(a.value)
          ) {
            strippedDataUris++;
            strippedBytes += utf8Length(a.value);
            continue;
          }
          const escaped = a.value
            .replaceAll("&", "&amp;")
            .replaceAll('"', "&quot;");
          out += " " + a.name + '="' + escaped + '"';
        }
        return out + ">";
      }

      function isStructuredJsonScript(el: Element) {
        if (el.id === "__NEXT_DATA__") return true;
        const type = el.getAttribute("type");
        return !!type && /^application\/(?:ld\+)?json\b/i.test(type.trim());
      }

      const stack: { next: Node | null; end: string }[] = [];
      let node: Node | null = document.firstChild;
      while (!truncated && (node || stack.length)) {
        if (!node) {
          const parent = stack.pop()!;
          append(parent.end);
          node = parent.next;
          continue;
        }
        if (node.nodeType === 1) {
          const element = node as Element;
          const upper = element.tagName.toUpperCase();
          if (!preserveRaw) {
            if (SKIP_SUBTREE.has(upper)) {
              node = node.nextSibling;
              continue;
            }
            if (upper === "SCRIPT" && !isStructuredJsonScript(element)) {
              node = node.nextSibling;
              continue;
            }
          }
          if (++nodes > maxNodes) {
            truncated = true;
            break;
          }
          const open = serializeOpenTag(element);
          if (VOID.has(upper)) {
            append(open);
          } else if (element.firstChild) {
            append(open);
            stack.push({
              next: node.nextSibling,
              end: `</${element.tagName.toLowerCase()}>`,
            });
            node = element.firstChild;
            continue;
          } else {
            append(`${open}</${element.tagName.toLowerCase()}>`);
          }
        } else if (node.nodeType === 3) {
          if (++nodes > maxNodes) {
            truncated = true;
            break;
          }
          let value = (node.nodeValue ?? "").slice(0, maxBytes - bytes + 1);
          const parentName = node.parentNode?.nodeName?.toUpperCase() ?? "";
          if (parentName !== "SCRIPT" && parentName !== "STYLE")
            value = value
              .replaceAll("&", "&amp;")
              .replaceAll("<", "&lt;")
              .replaceAll(">", "&gt;");
          append(value);
        } else if (node.nodeType === 8) {
          if (preserveRaw) {
            if (++nodes > maxNodes) {
              truncated = true;
              break;
            }
            append(
              `<!--${(node.nodeValue ?? "").slice(0, maxBytes - bytes + 1)}-->`,
            );
          }
        } else if (node.nodeType === 10) {
          if (++nodes > maxNodes) {
            truncated = true;
            break;
          }
          append(`<!DOCTYPE ${node.nodeName}>`);
        }
        node = node.nextSibling;
      }
      return {
        rawHtml: pieces.join(""),
        url: location.href,
        bytes,
        truncated,
        strippedDataUris,
        strippedBytes,
      };
    }, limits),
  );
  const { text, title } = inspectHtml(result.rawHtml);
  deadline.assertNotExpired();
  return { ...result, text, title };
}
