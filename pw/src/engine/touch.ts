import type { ElementHandle, Frame, Page, Request } from "playwright-core";
import { Deadline, ObxError } from "../runtime/deadline";
import type { StateDatabase } from "../state/database";
import { finishAction, startAction } from "../state/receipts";
import { checkEpoch } from "../targets/observe";

export async function requireTouch(page: Page, deadline: Deadline) {
  const points = await deadline.run(() =>
    page.evaluate(() => navigator.maxTouchPoints),
  );
  if (!(points >= 1))
    throw new ObxError(
      "TOUCH_UNSUPPORTED",
      "Touch input requires a touch-capable profile (e.g. --platform android)",
    );
}

// Run on the pinned node. Both hit testing and CDP use viewport CSS pixels.
async function tapPoint(
  el: Element,
): Promise<{ x: number; y: number } | { error: string; message: string }> {
  if (window !== window.top || el.matches("iframe,frame"))
    return {
      error: "CHILD_FRAME_ACTION_UNSUPPORTED",
      message: "Cannot tap a frame",
    };
  if (!el.isConnected)
    return { error: "STALE_TARGET", message: "Tap target is detached" };
  if (el.getRootNode() !== document)
    return {
      error: "SHADOW_ACTION_UNSUPPORTED",
      message: "Cannot tap a shadow target",
    };

  const initial = el.getBoundingClientRect();
  if (
    initial.right <= 0 ||
    initial.bottom <= 0 ||
    initial.left >= innerWidth ||
    initial.top >= innerHeight
  )
    el.scrollIntoView({
      block: "center",
      inline: "center",
      behavior: "instant",
    });

  const frame = () => new Promise(requestAnimationFrame);
  await frame();
  const before = el.getBoundingClientRect();
  await frame();
  if (!el.isConnected || el.getRootNode() !== document)
    return { error: "STALE_TARGET", message: "Tap target changed" };
  if (el.closest(':disabled, [disabled], [aria-disabled="true" i], [inert]'))
    return { error: "TAP_DISABLED", message: "Tap target is disabled" };
  const rect = el.getBoundingClientRect();
  if (
    before.x !== rect.x ||
    before.y !== rect.y ||
    before.width !== rect.width ||
    before.height !== rect.height
  )
    return { error: "TAP_UNSTABLE", message: "Tap target is moving" };
  const left = Math.max(0, rect.left),
    right = Math.min(innerWidth, rect.right);
  const top = Math.max(0, rect.top),
    bottom = Math.min(innerHeight, rect.bottom);
  if (
    right <= left ||
    bottom <= top ||
    !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
  )
    return { error: "TAP_HIDDEN", message: "Tap target is not visible" };
  const x = (left + right) / 2,
    y = (top + bottom) / 2;
  const hit = document.elementFromPoint(x, y);
  if (hit?.matches("iframe,frame"))
    return {
      error: "CHILD_FRAME_ACTION_UNSUPPORTED",
      message: "Tap point hits a frame",
    };
  if (!hit || !el.contains(hit))
    return {
      error: "TAP_BLOCKED",
      message: "Tap target is covered or cannot receive input",
    };
  return { x, y };
}

export async function tapElement(
  page: Page,
  handle: ElementHandle,
  expectedEpoch: string,
  deadline: Deadline,
  state: StateDatabase,
) {
  const point = await deadline.run(() => handle.evaluate(tapPoint));
  if ("error" in point) throw new ObxError(point.error, point.message);
  const ticket = crypto.randomUUID();
  let started = false;
  // A request can precede the commit while the old document is still loaded.
  // Observe both on the primary session, including commits during dispatch.
  const navigation = Promise.withResolvers<void>();
  let pending: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let commits = 0;
  const onRequest = (request: Request) => {
    if (!request.isNavigationRequest()) return;
    try {
      if (request.frame() !== page.mainFrame()) return;
      pending ??= Promise.withResolvers<void>();
      navigation.resolve();
    } catch {
      // A request without a frame cannot yet be attributed to this page.
    }
  };
  const onFrame = (frame: Frame) => {
    if (frame !== page.mainFrame()) return;
    commits++;
    pending?.resolve();
    pending = undefined;
    navigation.resolve();
  };
  page.on("request", onRequest);
  page.on("framenavigated", onFrame);
  try {
    await deadline.run(() => {
      checkEpoch(page, expectedEpoch);
      startAction(state, ticket, "tap");
      started = true;
      return page.touchscreen.tap(point.x, point.y);
    });
    // Allow the input acknowledgement to arrive just ahead of navigation.
    await Promise.race([
      navigation.promise,
      Bun.sleep(Math.min(75, Math.floor(deadline.timeout() / 3))),
    ]);
    for (;;) {
      const current = pending;
      if (current) await deadline.run(() => current.promise);
      const revision = commits;
      if (revision) {
        await deadline.run(() =>
          page.waitForLoadState("load", { timeout: deadline.timeout() }),
        );
      }
      const title = await deadline.run(() => page.title());
      // Another navigation can start even while title() is in flight.
      if (pending || revision !== commits) continue;
      finishAction(state, ticket, true);
      return title;
    }
  } catch (error) {
    if (!started) throw error;
    try {
      finishAction(state, ticket, false);
    } catch {
      // The durable start still records the attempt.
    }
    throw new ObxError(
      "ACTION_UNCERTAIN",
      "Tap may have fired; inspect the page before acting again",
    );
  } finally {
    page.off("request", onRequest);
    page.off("framenavigated", onFrame);
  }
}
