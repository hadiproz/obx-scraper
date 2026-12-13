import { resolveBinary } from "@obx/core";
import { usage } from "../lib/out";
export const help = `obx identity add <name> [options] | list | rm <name> [--json]`;
export async function run(args: string[]) {
  const [action, ...rest] = args.filter((arg) => arg !== "--json");
  if (!["add", "list", "rm"].includes(action)) usage(help);
  const child = Bun.spawn(
    [resolveBinary(), "identity", action === "rm" ? "remove" : action, ...rest],
    { stdout: "pipe", stderr: "ignore" },
  );
  const output = await new Response(child.stdout).text();
  const code = await child.exited;
  if (code)
    return {
      exit: code === 2 ? 2 : 1,
      error: {
        code: "IDENTITY_ERROR",
        message: "Identity operation failed. Check name and options.",
      },
      data: null,
    };
  const text =
    action === "list"
      ? output
          .replace(/\S+:\/\/\S+/g, "[redacted]")
          .replace(/proxy\s*[:=].*/gi, "proxy: [redacted]")
          .trim()
      : `Identity ${action === "rm" ? "removed" : "saved"}`;
  return { data: { action, output: text }, text };
}
