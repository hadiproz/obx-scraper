/// <reference lib="dom" />
import { digest } from "../state/database";

// This function runs in the renderer. Never read form values or editable text.
export function attributes(input: Element[] | Element) {
  return (Array.isArray(input) ? input : [input]).map((el) => {
    const attr = (key: string) => el.getAttribute(key)?.slice(0, 256) || "";
    const text = (node: Element | null) =>
      node &&
      !node.matches("input,textarea") &&
      !node.closest("[contenteditable]") &&
      !node.querySelector("input,textarea,[contenteditable]")
        ? node.textContent?.trim().slice(0, 256) || ""
        : "";
    const tag = el.localName;
    const label =
      attr("aria-labelledby")
        .split(/\s+/)
        .map((id) => text(document.getElementById(id)))
        .join(" ")
        .trim() || text((el as HTMLInputElement).labels?.[0] ?? null);
    return {
      tag,
      role: attr("role"),
      id: attr("id"),
      name: attr("name"),
      testId: attr("data-testid"),
      ariaLabel: attr("aria-label"),
      label,
      text: /^(input|select|textarea)$/.test(tag) ? "" : text(el),
      context:
        el.closest("form,main,nav,section")?.getAttribute("aria-label") || "",
    };
  });
}

export function fingerprint(input: ReturnType<typeof attributes>[number]) {
  const hash = (s: string) => s && digest(s.trim().replace(/\s+/g, " "));
  const { tag, role, id, name, testId, ariaLabel, label, text, context } =
    input;
  return {
    tag,
    role: hash(role),
    id: hash(id),
    name: hash(name),
    testId: hash(testId),
    ariaLabel: hash(ariaLabel),
    label: hash(label),
    text: hash(text),
    context: hash(context),
  };
}
export type Fingerprint = ReturnType<typeof fingerprint>;

export function matches(a: Fingerprint, b: Fingerprint) {
  if (a.tag !== b.tag || a.role !== b.role || a.context !== b.context)
    return false;
  const named = a.ariaLabel || a.label || a.text;
  if (named)
    return (
      a.ariaLabel === b.ariaLabel && a.label === b.label && a.text === b.text
    );
  return !!(
    (a.testId && a.testId === b.testId) ||
    (a.name && a.name === b.name) ||
    (a.id && a.id === b.id)
  );
}
