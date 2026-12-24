import type { Page } from "playwright-core";
import {
  ariaSnapshot,
  type SemanticOptions,
  type Role,
} from "../engine/semantics";
import { Deadline, ObxError } from "../runtime/deadline";

export interface TargetRecipe {
  epoch: string;
  role: Role;
  name: string;
  url?: string;
  scope?: string;
  frameSelector?: string;
}
export interface Observation {
  epoch: string;
  snapshot: string;
  recipes: TargetRecipe[];
}

const epochs = new WeakMap<Page, number>();
let sequence = 0;
export function epoch(page: Page) {
  if (!epochs.has(page)) {
    const advance = () => {
      epochs.set(page, ++sequence);
    };
    advance();
    page.on("framenavigated", advance);
    page.on("framedetached", advance);
  }
  return `${page.url()}@${epochs.get(page)}`;
}

export function checkEpoch(page: Page, expected: string) {
  if (epoch(page) !== expected)
    throw new ObxError("STALE_TARGET", "Navigation invalidated the target");
}

const ENTRY_LINE_RE =
  /^(\s*)- (button|link|checkbox|combobox|radio|textbox|searchbox|option|switch|menuitem|tab|slider|spinbutton)(?: ("(?:[^"\\\n]|\\.)*"))?(?=[: \n]|$)/;
const URL_LINE_RE = /^(\s*)- \/url:\s*(.+)$/;

export async function observePage(
  page: Page,
  options: SemanticOptions = {},
): Promise<Observation> {
  const deadline = new Deadline(options.timeout);
  let current: string, snapshot: string;
  do {
    current = epoch(page);
    snapshot = await ariaSnapshot(page, {
      ...options,
      timeout: deadline.timeout(),
    });
  } while (epoch(page) !== current);
  const recipes: TargetRecipe[] = [];
  let pendingLink: TargetRecipe | undefined;
  let pendingLinkIndent = -1;

  for (const line of snapshot.split("\n")) {
    if (!line.trim()) continue;
    if (pendingLink) {
      const urlMatch = URL_LINE_RE.exec(line);
      if (urlMatch && urlMatch[1].length > pendingLinkIndent) {
        const rawUrl = urlMatch[2].trim();
        let href = rawUrl;
        if (rawUrl.startsWith('"') && rawUrl.endsWith('"')) {
          try {
            href = JSON.parse(rawUrl);
          } catch {
            href = rawUrl;
          }
        }
        if (href) pendingLink.url = href;
        pendingLink = undefined;
        pendingLinkIndent = -1;
        continue;
      }
      const lineIndent = line.length - line.trimStart().length;
      if (lineIndent <= pendingLinkIndent) {
        pendingLink = undefined;
        pendingLinkIndent = -1;
      }
    }
    const match = ENTRY_LINE_RE.exec(line);
    if (!match) continue;
    const [, indent, role, quoted] = match;
    let name = "";
    if (quoted) {
      try {
        name = JSON.parse(quoted);
      } catch {
        continue;
      }
    }
    const recipe: TargetRecipe = {
      epoch: current,
      role: role as Role,
      name,
      scope: options.scope,
      frameSelector: options.frameSelector,
    };
    recipes.push(recipe);
    if (role === "link") {
      pendingLink = recipe;
      pendingLinkIndent = indent.length;
    }
  }
  return { epoch: current, snapshot, recipes };
}
