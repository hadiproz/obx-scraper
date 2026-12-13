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
  const entries =
    /^\s*- (button|link|checkbox|combobox|radio|textbox|searchbox|option|switch|menuitem|tab|slider|spinbutton)(?: ("(?:[^"\\\n]|\\.)*"))?(?=[: \n]|$)/gm;
  for (const [, role, quoted] of snapshot.matchAll(entries)) {
    let name = "";
    if (quoted) {
      try {
        name = JSON.parse(quoted);
      } catch {
        continue;
      }
    }
    recipes.push({
      epoch: current,
      role: role as Role,
      name,
      scope: options.scope,
      frameSelector: options.frameSelector,
    });
  }
  return { epoch: current, snapshot, recipes };
}
