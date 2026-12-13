/// <reference lib="dom" />
import type { Page } from "playwright-core";
import { Deadline, positive } from "../runtime/deadline";
import { inspectHtml } from "../acquire/html";

export interface CaptureOptions {
  maxBytes?: number;
  maxNodes?: number;
}

export async function capture(
  page: Page,
  options: CaptureOptions = {},
  deadline = new Deadline(),
) {
  const limits = {
    maxBytes: positive(options.maxBytes ?? 4 * 1024 * 1024, "maxBytes"),
    maxNodes: positive(options.maxNodes ?? 50_000, "maxNodes"),
  };
  // Walk iteratively in the renderer. Never serialize a whole subtree across CDP.
  const result = await deadline.run(() =>
    page.evaluate(({ maxBytes, maxNodes }) => {
      const encoder = new TextEncoder();
      const pieces: string[] = [];
      let bytes = 0,
        nodes = 0,
        truncated = false;
      function append(value: string) {
        const room = maxBytes - bytes;
        const part = value.slice(0, room + 1);
        const length = encoder.encode(part).length;
        if (length <= room) {
          pieces.push(part);
          bytes += length;
          return;
        }
        // Obscura 0.2.9 encodeInto reports the full input length on overflow.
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
      const stack: { next: Node | null; end: string }[] = [];
      let node: Node | null = document.firstChild;
      while (!truncated && (node || stack.length)) {
        if (!node) {
          const parent = stack.pop()!;
          append(parent.end);
          node = parent.next;
          continue;
        }
        if (++nodes > maxNodes) {
          truncated = true;
          break;
        }
        if (node.nodeType === 1) {
          const element = node as Element;
          const shell = (element.cloneNode(false) as Element).outerHTML;
          const end = shell.lastIndexOf("</");
          if (end >= 0 && element.firstChild) {
            append(shell.slice(0, end));
            stack.push({ next: node.nextSibling, end: shell.slice(end) });
            node = element.firstChild;
            continue;
          }
          append(shell);
        } else if (node.nodeType === 3) {
          let value = (node.nodeValue ?? "").slice(0, maxBytes - bytes + 1);
          if (!/^(SCRIPT|STYLE)$/.test(node.parentNode?.nodeName ?? ""))
            value = value
              .replaceAll("&", "&amp;")
              .replaceAll("<", "&lt;")
              .replaceAll(">", "&gt;");
          append(value);
        } else if (node.nodeType === 8)
          append(
            `<!--${(node.nodeValue ?? "").slice(0, maxBytes - bytes + 1)}-->`,
          );
        else if (node.nodeType === 10) append(`<!DOCTYPE ${node.nodeName}>`);
        node = node.nextSibling;
      }
      return { rawHtml: pieces.join(""), url: location.href, bytes, truncated };
    }, limits),
  );
  const { text, title } = inspectHtml(result.rawHtml);
  deadline.assertNotExpired();
  return { ...result, text, title };
}
