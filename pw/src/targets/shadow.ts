/// <reference lib="dom" />
import type { Page } from "playwright-core";
import type { Role } from "../engine/semantics";
import { Deadline } from "../runtime/deadline";

export interface ShadowControl {
  role: Role;
  name: string;
  url?: string;
  hostPath: string;
  shadow: true;
  readOnly: true;
}

export interface ShadowCoverage {
  rootsVisited: number;
  controlsFound: number;
  truncated: boolean;
}

export interface ShadowObserveOptions {
  scope?: string;
  maxDepth?: number;
  maxNodes?: number;
  timeout?: number;
}

export async function observeOpenShadow(
  page: Page,
  options: ShadowObserveOptions = {},
): Promise<{ controls: ShadowControl[]; coverage: ShadowCoverage }> {
  const deadline = new Deadline(options.timeout ?? 2_000);
  const maxDepth = options.maxDepth ?? 4;
  const maxNodes = options.maxNodes ?? 200;
  const scope = options.scope;

  return deadline.run(() =>
    page.evaluate(
      ({ scope, maxDepth, maxNodes }) => {
        const INTERACTIVE_ROLES = new Set([
          "button",
          "link",
          "checkbox",
          "combobox",
          "radio",
          "textbox",
          "searchbox",
          "option",
          "switch",
          "menuitem",
          "tab",
          "slider",
          "spinbutton",
        ]);

        const controls: {
          role: Role;
          name: string;
          url?: string;
          hostPath: string;
          shadow: true;
          readOnly: true;
        }[] = [];
        let rootsVisited = 0;
        let nodesVisited = 0;
        let truncated = false;
        const seenElements = new Set<Element>();

        function hostLabel(el: Element): string {
          const tag = el.tagName.toLowerCase();
          return el.id ? `${tag}#${el.id}` : tag;
        }

        function inferRole(el: Element): Role | null {
          const explicit = el.getAttribute("role")?.trim().toLowerCase();
          if (explicit && INTERACTIVE_ROLES.has(explicit)) {
            return explicit as Role;
          }
          const tag = el.tagName.toUpperCase();
          if (tag === "BUTTON") return "button";
          if (tag === "A" && el.hasAttribute("href")) return "link";
          if (tag === "SELECT") return "combobox";
          if (tag === "TEXTAREA") return "textbox";
          if (tag === "INPUT") {
            const type = (el.getAttribute("type") ?? "text")
              .trim()
              .toLowerCase();
            if (type === "hidden") return null;
            if (type === "checkbox") return "checkbox";
            if (type === "radio") return "radio";
            if (type === "search") return "searchbox";
            if (type === "submit" || type === "button" || type === "reset")
              return "button";
            return "textbox";
          }
          return null;
        }

        function inferName(el: Element): string {
          const aria = el.getAttribute("aria-label")?.trim();
          if (aria) return aria.slice(0, 120);
          const title = el.getAttribute("title")?.trim();
          if (title) return title.slice(0, 120);
          const placeholder = el.getAttribute("placeholder")?.trim();
          if (placeholder) return placeholder.slice(0, 120);
          if (el.tagName.toUpperCase() === "INPUT") {
            const val = el.getAttribute("value")?.trim();
            if (val) return val.slice(0, 120);
          }
          const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
          return text.slice(0, 120);
        }

        function walkShadowRoot(
          shadowRoot: ShadowRoot,
          hostPath: string,
          depth: number,
        ) {
          if (depth > maxDepth) {
            truncated = true;
            return;
          }
          rootsVisited++;
          const stack: Element[] = [];
          for (let i = shadowRoot.children.length - 1; i >= 0; i--) {
            stack.push(shadowRoot.children[i]);
          }
          while (stack.length) {
            if (++nodesVisited > maxNodes) {
              truncated = true;
              return;
            }
            const el = stack.pop()!;
            if (seenElements.has(el)) continue;
            seenElements.add(el);

            const role = inferRole(el);
            if (role) {
              const href =
                el.tagName.toUpperCase() === "A"
                  ? el.getAttribute("href")?.trim() || undefined
                  : undefined;
              controls.push({
                role,
                name: inferName(el),
                ...(href ? { url: href } : {}),
                hostPath,
                shadow: true,
                readOnly: true,
              });
            }

            if (el.shadowRoot) {
              walkShadowRoot(
                el.shadowRoot,
                `${hostPath} > ${hostLabel(el)}`,
                depth + 1,
              );
              if (truncated) return;
            }

            for (let i = el.children.length - 1; i >= 0; i--) {
              stack.push(el.children[i]);
            }
          }
        }

        const root = scope ? document.querySelector(scope) : document.body;
        if (!root) {
          return {
            controls,
            coverage: { rootsVisited: 0, controlsFound: 0, truncated: false },
          };
        }

        const lightStack: Element[] = [root];
        let lightScanned = 0;
        const maxLightScan = 5_000;
        while (lightStack.length && !truncated) {
          if (++lightScanned > maxLightScan) {
            truncated = true;
            break;
          }
          const el = lightStack.pop()!;
          if (el.shadowRoot) {
            walkShadowRoot(el.shadowRoot, hostLabel(el), 1);
            if (truncated) break;
          }
          for (let i = el.children.length - 1; i >= 0; i--) {
            lightStack.push(el.children[i]);
          }
        }

        return {
          controls,
          coverage: {
            rootsVisited,
            controlsFound: controls.length,
            truncated,
          },
        };
      },
      { scope, maxDepth, maxNodes },
    ),
  );
}
