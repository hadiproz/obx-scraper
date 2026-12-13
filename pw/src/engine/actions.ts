import type { Page } from "playwright-core";
import { Deadline, ObxError } from "../runtime/deadline";
import { assertMainFrame } from "./semantics";

export type Action = { frameSelector?: string; timeoutMs?: number } & (
  | { kind: "click" | "hover"; selector: string }
  | { kind: "fill"; selector: string; value: string }
  | {
      kind: "selectOption";
      selector: string;
      value: string | { label: string };
    }
  | { kind: "press"; selector: string; key: string }
  | { kind: "scroll"; deltaY: number; deltaX?: number }
  | { kind: "wait"; ms: number }
  | { kind: "evaluate"; expression: string }
);

export interface ActionReceipt {
  kind: Action["kind"];
  status: "confirmed" | "uncertain" | "failed";
  durationMs: number;
  error?: string;
}

export async function executeAction(
  page: Page,
  action: Action,
  budget = new Deadline(),
): Promise<ActionReceipt> {
  const start = performance.now();
  const { kind } = action;
  const elapsed = () => Math.round(performance.now() - start);
  let dispatched = false;
  try {
    assertMainFrame({
      frameSelector: action.frameSelector,
      scope: "selector" in action ? action.selector : undefined,
    });
    const deadline =
      action.timeoutMs === undefined
        ? budget
        : new Deadline(
            Math.min(budget.timeout(), action.timeoutMs),
            budget.signal(),
          );
    await deadline.run(async () => {
      const opts = { timeout: deadline.timeout() };
      switch (action.kind) {
        case "scroll":
          return page.mouse.wheel(action.deltaX ?? 0, action.deltaY);
        case "wait": {
          if (!Number.isSafeInteger(action.ms) || action.ms < 0)
            throw new ObxError("INVALID_OPTION", "Invalid wait duration");
          await Bun.sleep(Math.min(action.ms, opts.timeout));
          if (action.ms > opts.timeout)
            throw new ObxError(
              "DEADLINE_EXCEEDED",
              "Wait exceeds operation deadline",
            );
          return;
        }
        case "evaluate":
          await page.evaluate(action.expression);
          return;
        case "hover":
          return page.locator(action.selector).hover(opts);
        default: {
          const target = page.locator(action.selector);
          // Only poll before dispatch. A rejected mutation may already have taken effect.
          await target.waitFor({ state: "attached", ...opts });
          opts.timeout = deadline.timeout();
          dispatched = true;
          switch (action.kind) {
            case "click":
              return target.click(opts);
            case "fill":
              return target.fill(action.value, opts);
            case "selectOption":
              await target.selectOption(action.value, opts);
              return;
            case "press":
              return target.press(action.key, opts);
          }
        }
      }
    });
    return { kind, status: "confirmed", durationMs: elapsed() };
  } catch (error) {
    // Playwright messages may include selectors, code, keys, or filled values.
    return {
      kind,
      status: dispatched ? "uncertain" : "failed",
      durationMs: elapsed(),
      error: dispatched
        ? "ACTION_UNCERTAIN"
        : error instanceof ObxError
          ? error.code
          : "ACTION_FAILED",
    };
  }
}
