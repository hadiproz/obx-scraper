import { parseHTML } from "linkedom";
import { ObxError } from "../runtime/deadline";

export interface SchemaField {
  selector: string;
  type?: "text" | "attr" | "array" | "number" | "boolean";
  attr?: string;
  multiple?: boolean;
  required?: boolean;
  fields?: Schema;
}
export type Schema = Record<string, SchemaField>;
type Root = Document | Element;
const rootOf = (html: string | Document) =>
  typeof html === "string" ? parseHTML(html).document : html;
const text = (node: Element) =>
  (node.textContent ?? "").replace(/\s+/g, " ").trim();

export function extractSchema(html: string | Document, schema: Schema) {
  const missing: string[] = [];
  let matches = 0;
  function visit(
    root: Root,
    fields: Schema,
    path: string,
  ): Record<string, unknown> {
    return Object.fromEntries(
      Object.entries(fields).map(([key, field]) => {
        const name = path + key;
        const many = field.multiple || field.type === "array";
        let nodes: Element[];
        try {
          nodes = Array.from(root.querySelectorAll(field.selector));
        } catch {
          throw new ObxError(
            "INVALID_SELECTOR",
            `Invalid selector for ${name}`,
          );
        }
        matches += nodes.length;
        const values = (many ? nodes : nodes.slice(0, 1)).map((node, i) => {
          if (field.fields)
            return visit(node, field.fields, `${name}${many ? `[${i}]` : ""}.`);
          const raw = field.attr
            ? node.getAttribute(field.attr)
            : field.type === "attr"
              ? null
              : text(node);
          if (raw === null || raw === "") return null;
          if (field.type === "number")
            return Number.isFinite(Number(raw)) ? Number(raw) : null;
          if (field.type === "boolean")
            return /^(true|1)$/i.test(raw)
              ? true
              : /^(false|0)$/i.test(raw)
                ? false
                : null;
          return raw;
        });
        if (
          field.required &&
          ((!many && !nodes.length) || values.includes(null))
        )
          missing.push(name);
        return [key, many ? values : (values[0] ?? null)];
      }),
    );
  }
  const data = visit(rootOf(html), schema, "");
  return { data, matches, missing };
}

export function extractTables(html: string | Document) {
  return Array.from(rootOf(html).querySelectorAll("table"), (table) => {
    const rows = Array.from(table.querySelectorAll("tr"))
      .filter((row) => row.closest("table") === table)
      .map((row) =>
        Array.from(row.children)
          .filter((cell) => cell.matches("th,td"))
          .map(text),
      );
    return { headers: rows.shift() ?? [], rows };
  });
}

export function jsonLdOf(doc: Document, removeInvalid = false) {
  const jsonLd: unknown[] = [];
  for (const script of doc.querySelectorAll(
    'script[type="application/ld+json"]',
  )) {
    try {
      const data = JSON.parse(script.textContent ?? "");
      if (Array.isArray(data)) for (const entry of data) jsonLd.push(entry);
      else if (data !== null) jsonLd.push(data);
    } catch {
      if (removeInvalid) script.remove();
    }
  }
  return jsonLd;
}

export function extractMicrodata(html: string | Document) {
  const doc = rootOf(html);
  function item(scope: Element) {
    const properties: Record<string, unknown> = Object.create(null);
    for (const node of scope.querySelectorAll("[itemprop]")) {
      if (node.parentElement?.closest("[itemscope]") !== scope) continue;
      const value: unknown = node.hasAttribute("itemscope")
        ? item(node)
        : (node.getAttribute("content") ??
          node.getAttribute("datetime") ??
          node.getAttribute("href") ??
          node.getAttribute("src") ??
          node.getAttribute("value") ??
          text(node));
      for (const key of node
        .getAttribute("itemprop")!
        .split(/\s+/)
        .filter(Boolean)) {
        const prev = properties[key];
        if (Array.isArray(prev)) prev.push(value);
        else properties[key] = prev === undefined ? value : [prev, value];
      }
    }
    return { type: scope.getAttribute("itemtype"), properties };
  }
  const items = Array.from(
    doc.querySelectorAll("[itemscope]:not([itemprop])"),
    item,
  );
  return { items, jsonLd: jsonLdOf(doc) };
}
