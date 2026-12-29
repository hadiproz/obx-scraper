import { ObxError, STEALTH_PLATFORMS } from "@obx/core";
import {
  bool,
  browser,
  number,
  out,
  parse,
  single,
  str,
  withRuntime,
} from "../lib/args";
export const help = `obx shot <url> [-o|--out path] [--pdf] [--full-page] [--width n] [--height n] [--wait ms]
  --identity name --platform ${STEALTH_PLATFORMS.join("|")} --storage-dir dir --proxy url
  --fingerprint-seed seed
  Android requires stealth and both dimensions for a custom viewport.
  --timeout ms --allow-private-network --stealth|--no-stealth --json`;
export async function run(args: string[]) {
  const { positionals, values: f } = parse(args, {
    ...browser,
    out,
    pdf: bool,
    "full-page": bool,
    width: str,
    height: str,
    wait: str,
  });
  const width = number(f.width, "width");
  const height = number(f.height, "height");
  if (
    f.platform === "android" &&
    (width === undefined) !== (height === undefined)
  )
    throw new ObxError(
      "INVALID_OPTION",
      "Android viewport overrides require both --width and --height",
    );
  const url = single(positionals);
  const path = f.out ?? `obx-${Date.now()}.${f.pdf ? "pdf" : "png"}`;
  const waitMs = number(f.wait, "wait", 0);
  return withRuntime(f, async (runtime) => {
    const lease = await runtime.openPage({
      url,
      ...(width || height
        ? { viewport: { width: width ?? 1280, height: height ?? 720 } }
        : {}),
    });
    try {
      const bytes = await lease.shot({
        pdf: f.pdf,
        fullPage: f["full-page"],
        waitMs,
      });
      await Bun.write(path, bytes);
      return { data: { path, bytes: bytes.length }, text: path, binary: true };
    } finally {
      await lease.close();
    }
  });
}
