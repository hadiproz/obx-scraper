import type { Page, Frame } from "playwright-core";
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
  frameUrl?: string;
  frameIndex?: number;
  readOnly?: boolean;
}
export interface Observation {
  epoch: string;
  snapshot: string;
  recipes: TargetRecipe[];
  positions: { line: number; offset: number }[];
}

const epochs = new WeakMap<Frame, number>();
const tracked = new WeakSet<Page>();
let sequence = 0;
export function epoch(page: Page, owner = page.mainFrame()) {
  if (!tracked.has(page)) {
    const advance = (frame: Frame) => {
      epochs.set(frame, ++sequence);
    };
    page.on("framenavigated", advance);
    page.on("framedetached", advance);
    tracked.add(page);
  }
  const path: number[] = [];
  for (let frame: Frame | null = owner; frame; frame = frame.parentFrame()) {
    if (!epochs.has(frame)) epochs.set(frame, ++sequence);
    path.push(epochs.get(frame)!);
  }
  return `${owner.url()}@${path.join(".")}`;
}

export function checkEpoch(page: Page, expected: string) {
  if (epoch(page) !== expected)
    throw new ObxError("STALE_TARGET", "Navigation invalidated the target");
}

const ENTRY_LINE_RE =
  /^(\s*)- (button|link|checkbox|combobox|radio|textbox|searchbox|option|switch|menuitem|tab|slider|spinbutton|listbox)(?: ("(?:[^"\\\n]|\\.)*"|'(?:[^'\n]|'')*'))?(?=[: \n]|$)/;
const URL_LINE_RE = /^(\s*)- \/url:\s*(.+)$/;

function normalizeAriaKey(line: string) {
  return line.replace(
    /^(\s*- )'((?:[^'\n]|'')*)'(?=[: \n]|$)/,
    (_, prefix: string, key: string) => `${prefix}${key.replace(/''/g, "'")}`,
  );
}

export async function observePage(
  page: Page,
  options: SemanticOptions = {},
): Promise<Observation> {
  const deadline = new Deadline(options.timeout);
  async function currentEpoch() {
    if (options.frame) return epoch(page, options.frame);
    if (!options.frameSelector) return epoch(page);
    const handle = await page
      .locator(options.frameSelector)
      .elementHandle({ timeout: deadline.timeout() });
    try {
      const frame = await handle.contentFrame();
      if (!frame)
        throw new ObxError("STALE_TARGET", "Frame is no longer available");
      return epoch(page, frame);
    } finally {
      await handle.dispose();
    }
  }
  let current: string, snapshot: string;
  do {
    current = await deadline.run(currentEpoch);
    snapshot = await ariaSnapshot(page, {
      ...options,
      timeout: deadline.timeout(),
    });
  } while ((await deadline.run(currentEpoch)) !== current);
  const recipes: TargetRecipe[] = [];
  let pendingLink: TargetRecipe | undefined;
  let pendingLinkIndent = -1;

  const positions: Observation["positions"] = [];
  for (const [index, line] of snapshot.split("\n").entries()) {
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
    const match = ENTRY_LINE_RE.exec(normalizeAriaKey(line));
    if (!match) continue;
    const [, indent, role, quoted] = match;
    let name = "";
    if (quoted?.startsWith("'")) {
      name = quoted.slice(1, -1).replace(/''/g, "'");
    } else if (quoted) {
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
      ...(options.frame
        ? { frameUrl: options.frame.url(), readOnly: true }
        : {}),
    };
    recipes.push(recipe);
    positions.push({
      line: index,
      offset: line.trimStart().startsWith("- '")
        ? line.replace(/:$/, "").length
        : match[0].length,
    });
    if (role === "link") {
      pendingLink = recipe;
      pendingLinkIndent = indent.length;
    }
  }
  return { epoch: current, snapshot, recipes, positions };
}
