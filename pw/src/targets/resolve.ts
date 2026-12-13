import type { Page } from "playwright-core";
import {
  assertMainFrame,
  byRole,
  byLabel,
  type Role,
} from "../engine/semantics";
import { Deadline, ObxError } from "../runtime/deadline";
import type { StateDatabase } from "../state/database";
import { lookupHint, saveHint } from "../state/hints";
import { attributes, fingerprint, matches } from "./fingerprint";
import { epoch, checkEpoch, type TargetRecipe } from "./observe";

export type Target =
  | { selector: string }
  | { role: Role; name: string }
  | { label: string }
  | { recipe: TargetRecipe };
export interface ActionContext {
  state: StateDatabase;
  identityKey?: string;
  ticketId?: string;
}

export async function resolve(
  page: Page,
  action: Target & { kind: string },
  deadline: Deadline,
  context?: ActionContext,
) {
  const recipe = "recipe" in action ? action.recipe : undefined;
  if (recipe) {
    assertMainFrame(recipe);
    checkEpoch(page, recipe.epoch);
  }
  const primary =
    "selector" in action
      ? page.locator(action.selector)
      : "label" in action
        ? byLabel(page, action.label)
        : "role" in action
          ? byRole(page, action.role, action.name)
          : byRole(page, action.recipe.role, action.recipe.name, action.recipe);
  const opts = { timeout: deadline.timeout() };
  if (recipe) {
    const target = await primary.elementHandle(opts);
    return {
      target,
      verify: () => checkEpoch(page, recipe.epoch),
      dispose: () => target.dispose().catch(() => {}),
    };
  }
  if (!context?.identityKey) {
    await primary.waitFor({ state: "attached", ...opts });
    return { target: primary };
  }
  const { state, identityKey } = context;
  const current = epoch(page);
  const url = new URL(page.url());
  const descriptor =
    "selector" in action
      ? ["css", action.selector]
      : "label" in action
        ? ["label", action.label]
        : "role" in action
          ? [action.role, action.name]
          : [action.recipe.role, action.recipe.name, action.recipe.scope];
  const key = {
    origin: url.origin,
    routeKey: url.pathname + url.search,
    actionKind: JSON.stringify([action.kind, ...descriptor]),
    identityKey,
  };
  let locator = primary;
  const hint = !(await primary.count()) ? lookupHint(state, key) : undefined;
  if (hint) {
    if (!/^[a-z][a-z0-9-]*$/.test(hint.tag))
      throw new ObxError("TARGET_MISS", "Invalid hint");
    const candidates = page.locator(hint.tag);
    const rows = await candidates.evaluateAll(attributes);
    const indices = rows.flatMap((row, i) =>
      matches(hint, fingerprint(row)) ? [i] : [],
    );
    if (indices.length !== 1)
      throw new ObxError("TARGET_MISS", "No unique verified target");
    locator = candidates.nth(indices[0]);
  }
  await locator.waitFor({ state: "visible", timeout: deadline.timeout() });
  // Pin the verified element so a DOM reorder cannot redirect a positional match.
  const target = await locator.elementHandle({ timeout: deadline.timeout() });
  const dispose = () => target.dispose().catch(() => {});
  try {
    const [row] = await target.evaluate(attributes);
    const fp = fingerprint(row);
    if ((hint && !matches(hint, fp)) || !(await target.isVisible()))
      throw new ObxError("TARGET_MISS", "Target changed");
    deadline.assertNotExpired();
    return {
      target,
      dispose,
      verify: () => checkEpoch(page, current),
      confirmed: () => saveHint(state, key, fp),
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
