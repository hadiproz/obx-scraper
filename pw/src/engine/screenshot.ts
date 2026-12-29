/// <reference lib="dom" />
import type { Page } from "playwright-core";
import type { Deadline } from "../runtime/deadline";

export async function capturePng(
  page: Page,
  deadline: Deadline,
  {
    fullPage = false,
    annotate = false,
  }: { fullPage?: boolean; annotate?: boolean },
) {
  const viewport = page.viewportSize();
  let geometry = viewport && { ...viewport, scrollX: 0, scrollY: 0 };
  let clip: { x: number; y: number; width: number; height: number } | undefined;
  if (fullPage ? annotate : !viewport) {
    const metrics = await deadline.run(() =>
      page.evaluate(() => {
        const root = document.documentElement;
        const vv = window.visualViewport;
        return {
          innerWidth,
          innerHeight,
          scrollX: window.scrollX,
          scrollY: window.scrollY,
          devicePixelRatio,
          visualWidth: vv?.width,
          visualHeight: vv?.height,
          scale: vv?.scale,
          docWidth: Math.max(
            innerWidth,
            root.scrollWidth,
            document.body?.scrollWidth ?? 0,
          ),
          docHeight: Math.max(
            innerHeight,
            root.scrollHeight,
            document.body?.scrollHeight ?? 0,
          ),
        };
      }),
    );
    const { scale, visualWidth, visualHeight, scrollX, scrollY } = metrics;
    if (fullPage) {
      geometry = {
        width: metrics.docWidth,
        height: metrics.docHeight,
        scrollX,
        scrollY,
      };
    } else {
      geometry = {
        width: metrics.innerWidth,
        height: metrics.innerHeight,
        scrollX: 0,
        scrollY: 0,
      };
      if (scale && scale > 0 && scale < 0.999 && visualWidth && visualHeight) {
        // The clip uses phone dimensions; boxes use layout CSS coordinates.
        const width = Math.round(visualWidth * scale);
        const height = Math.round(visualHeight * scale);
        if (
          Number.isSafeInteger(width) &&
          width > 0 &&
          Number.isSafeInteger(height) &&
          height > 0
        ) {
          clip = { x: 0, y: 0, width, height };
          geometry = {
            width: visualWidth,
            height: visualHeight,
            scrollX: 0,
            scrollY: 0,
          };
        }
      }
    }
  }
  const bytes = await deadline.run(() =>
    page.screenshot({
      type: "png",
      fullPage,
      clip,
      timeout: deadline.timeout(),
    }),
  );
  return { bytes, geometry };
}
