import { version } from "../../package.json";
import { invalid } from "./exit";

export interface Output {
  data: unknown;
  text?: string;
  exit?: number;
  error?: { code: string; message: string };
  warnings?: string[];
  quiet?: boolean;
}
export function usage(message: string): never {
  throw Object.assign(new Error(message), { code: "USAGE" });
}
export function failure(error: unknown): Output {
  const known =
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    /^[A-Z_]+$/.test(error.code);
  const code = known ? String(error.code) : "RUNTIME_ERROR";
  const message =
    known && (error.name === "ObxError" || invalid(code))
      ? error.message
      : "Unable to complete operation";
  return { exit: invalid(code) ? 2 : 1, data: null, error: { code, message } };
}
export async function emit(command: string, json: boolean, output: Output) {
  const { exit = 0, data, text, error, warnings, quiet } = output;
  process.exitCode = exit;
  if (json) {
    await Bun.write(
      Bun.stdout,
      JSON.stringify({
        ok: exit === 0,
        version,
        command,
        data,
        error,
        warnings: warnings?.length ? warnings : undefined,
      }) + "\n",
    );
  } else {
    if (text)
      await Bun.write(Bun.stdout, text.endsWith("\n") ? text : text + "\n");
    if (error)
      await Bun.write(Bun.stderr, `[${error.code}] ${error.message}\n`);
    if (!quiet && warnings?.length)
      await Bun.write(Bun.stderr, warnings.join("\n") + "\n");
  }
}
