import type { Frame, Page } from "playwright-core";
import { Deadline, ObxError } from "../runtime/deadline";

export interface SemanticOptions {
  scope?: string;
  frameSelector?: string;
  frame?: Frame;
  timeout?: number;
}
export type Role = Parameters<Page["getByRole"]>[0];

export function assertMainFrame(options: SemanticOptions) {
  if (
    options.frame ||
    ("readOnly" in options && options.readOnly) ||
    options.frameSelector ||
    options.scope?.includes("internal:control=enter-frame")
  )
    throw new ObxError(
      "CHILD_FRAME_ACTION_UNSUPPORTED",
      "Phase 0 reported a 0,0 0x0 child-frame bounding box. Only observation is supported.",
    );
}

export function ariaSnapshot(page: Page, options: SemanticOptions = {}) {
  const root = options.frame
    ? options.frame
    : options.frameSelector
      ? page.frameLocator(options.frameSelector)
      : page;
  const deadline = new Deadline(options.timeout);
  return deadline.run(() =>
    root
      .locator(options.scope ?? "body")
      .ariaSnapshot({ timeout: deadline.timeout() }),
  );
}

export function byRole(
  page: Page,
  role: Role,
  name: string,
  options: SemanticOptions = {},
) {
  assertMainFrame(options);
  return (options.scope ? page.locator(options.scope) : page).getByRole(role, {
    name,
    exact: true,
  });
}

export function byLabel(
  page: Page,
  label: string,
  options: SemanticOptions = {},
) {
  assertMainFrame(options);
  return (options.scope ? page.locator(options.scope) : page).getByLabel(
    label,
    { exact: true },
  );
}

export async function clickRole(
  page: Page,
  role: Role,
  name: string,
  options: SemanticOptions = {},
) {
  await byRole(page, role, name, options).click({
    timeout: new Deadline(options.timeout).timeout(),
  });
}

export async function fillRole(
  page: Page,
  role: Role,
  name: string,
  value: string,
  options: SemanticOptions = {},
) {
  await byRole(page, role, name, options).fill(value, {
    timeout: new Deadline(options.timeout).timeout(),
  });
}

export async function fillLabel(
  page: Page,
  label: string,
  value: string,
  options: SemanticOptions = {},
) {
  await byLabel(page, label, options).fill(value, {
    timeout: new Deadline(options.timeout).timeout(),
  });
}
