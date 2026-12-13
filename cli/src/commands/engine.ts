import { resolveBinary } from "@obx/core";
import { dirname, join, resolve } from "node:path";
import { bool, choice, parse, single, str } from "../lib/args";
import { usage } from "../lib/out";
import { stringify } from "../lib/present";
export const help = `obx engine status | install | update [--version vX.Y.Z] [--variant name] [--force] [--json]`;
export async function status() {
  const path = resolve(resolveBinary());
  const info = await Bun.file(join(dirname(path), ".installed.json"))
    .json()
    .catch(() => null);
  const child = Bun.spawn([path, "--version"], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const version = (await new Response(child.stdout).text())
    .trim()
    .replace(/^obscura\s+/, "");
  if ((await child.exited) || !version) throw new Error("Engine unavailable");
  const hasher = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(path).stream()) hasher.update(chunk);
  return {
    path,
    version,
    variant: info?.variant ?? "unknown",
    sha256: hasher.digest("hex"),
    archiveSha256: info?.sha256,
  };
}
export async function run(args: string[]) {
  const { positionals, values: f } = parse(args, {
    version: str,
    variant: str,
    force: bool,
  });
  const action = choice(single(positionals), ["install", "update", "status"]);
  if (action !== "status") {
    if (f.version && !/^v\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(f.version))
      usage("Invalid version tag");
    const variant = choice(f.variant, [
      "stealth",
      "no-render-stealth",
      "webgl-preview",
      "standard",
      "no-render",
    ]);
    const cmd = [
      process.execPath,
      resolve(import.meta.dir, "../../../scripts/install-obscura.ts"),
    ];
    if (f.version) cmd.push("--version", f.version);
    if (variant) cmd.push("--variant", variant);
    if (f.force || action === "update") cmd.push("--force");
    const child = Bun.spawn(cmd, { stdout: "ignore", stderr: "pipe" });
    const stderr = await new Response(child.stderr).text();
    if (await child.exited)
      return {
        exit: 1,
        data: null,
        error: {
          code: "INSTALL_FAILED",
          message: stderr.trim() || "Engine installation failed",
        },
      };
  }
  const data = await status();
  return { data, text: stringify(data) };
}
