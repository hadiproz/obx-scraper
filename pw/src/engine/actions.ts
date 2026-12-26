import type { Page } from "playwright-core";
import { Deadline, ObxError } from "../runtime/deadline";
import { assertMainFrame } from "./semantics";
import { resolve, type ActionContext, type Target } from "../targets/resolve";
import { attempted, startAction, finishAction } from "../state/receipts";

export type Action = { frameSelector?: string; timeoutMs?: number } & (
  | (Target & { kind: "click" | "hover" })
  | (Target & { kind: "fill"; value: string })
  | (Target & {
      kind: "selectOption";
      value: string | { label: string };
    })
  | (Target & { kind: "press"; key: string })
  | { kind: "scroll"; deltaY: number; deltaX?: number }
  | { kind: "wait"; ms: number }
  | { kind: "evaluate"; expression: string }
);

export interface ActionReceipt {
  kind: Action["kind"];
  status: "confirmed" | "uncertain" | "failed";
  durationMs: number;
  error?: string;
  ticketId?: string;
}

export function clickBlocked(error: unknown, forced = false) {
  if (!(error instanceof Error)) return false;
  const message = error.message;
  // Earlier retries can leave actionability diagnostics in a post-input log.
  if (
    /performing click action|click action done|waiting for .*navigation|after dispatch|lost response|protocol error|element is visible, enabled and stable(?![\s\S]*(?:intercepts pointer events|outside of the viewport))/i.test(
      message,
    )
  )
    return false;
  return (
    /outside of the viewport|not visible|could not be scrolled/i.test(
      message,
    ) ||
    (!forced &&
      /intercepts pointer events|waiting for element to be visible, enabled and stable|not stable/i.test(
        message,
      ))
  );
}

export async function executeAction(
  page: Page,
  action: Action,
  budget = new Deadline(),
  context?: ActionContext,
): Promise<ActionReceipt> {
  const start = performance.now();
  const { kind } = action;
  const elapsed = () => Math.round(performance.now() - start);
  let dispatched = false;
  let blocked = false;
  let ticketId: string | undefined;
  let confirmed: (() => void) | undefined;
  function dispatch() {
    if (context) {
      ticketId = context.ticketId ?? crypto.randomUUID();
      startAction(context.state, ticketId, kind);
    }
    dispatched = true;
  }
  try {
    // A replay must stop before resolving or healing a previously attempted mutation.
    if (context?.ticketId && attempted(context.state, context.ticketId)) {
      ticketId = context.ticketId;
      throw new ObxError("ACTION_UNCERTAIN", "Mutation already attempted");
    }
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
          dispatch();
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
          dispatch();
          await page.evaluate(action.expression);
          return;
        default: {
          const resolved = await resolve(page, action, deadline, context);
          try {
            const { target } = resolved;
            resolved.verify?.();
            confirmed = resolved.confirmed;
            opts.timeout = deadline.timeout();
            if (action.kind === "hover") return await target.hover(opts);
            dispatch();
            switch (action.kind) {
              case "click":
                try {
                  return await target.click({
                    ...opts,
                    timeout: Math.max(1, opts.timeout - 100),
                  });
                } catch (error) {
                  blocked = clickBlocked(error);
                  throw error;
                }
              case "fill":
                return await target.fill(action.value, opts);
              case "selectOption":
                await target.selectOption(action.value, opts);
                return;
              case "press":
                return await target.press(action.key, opts);
            }
          } finally {
            void resolved.dispose?.();
          }
        }
      }
    });
    if (ticketId && context) finishAction(context.state, ticketId, true);
    confirmed?.();
    return { kind, status: "confirmed", durationMs: elapsed(), ticketId };
  } catch (error) {
    if (dispatched && context && ticketId) {
      try {
        finishAction(context.state, ticketId, false);
      } catch {
        /* The durable start still blocks replay. */
      }
    }
    const uncertain =
      (dispatched && !blocked) ||
      (error instanceof ObxError && error.code === "ACTION_UNCERTAIN");
    // Playwright messages may include selectors, code, keys, or filled values.
    return {
      kind,
      status: uncertain ? "uncertain" : "failed",
      ticketId,
      durationMs: elapsed(),
      error: blocked
        ? "CLICK_BLOCKED"
        : uncertain
          ? "ACTION_UNCERTAIN"
          : error instanceof ObxError
            ? error.code
            : "ACTION_FAILED",
    };
  }
}
