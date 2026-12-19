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
  --identity name --platform windows|macos|linux|host --storage-dir dir --proxy url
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
  const url = single(positionals);
  const path = f.out ?? `obx-${Date.now()}.${f.pdf ? "pdf" : "png"}`;
  const viewport = {
    width: number(f.width, "width") ?? 1280,
    height: number(f.height, "height") ?? 720,
  };
  const waitMs = number(f.wait, "wait", 0);
  return withRuntime(f, async (runtime) => {
    const lease = await runtime.openPage({ url, viewport });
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
