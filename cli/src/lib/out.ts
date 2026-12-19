import { version } from "../../package.json";
import { invalid } from "./exit";

export interface Output {
  data: unknown;
  text?: string;
  exit?: number;
  error?: { code: string; message: string };
  warnings?: string[];
  quiet?: boolean;
  onDelivered?: () => void | Promise<void>;
  onDeliveryFailure?: () => Promise<void>;
  out?: string;
  binary?: boolean;
  streamed?: boolean;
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
  const fsCodes: Record<string, string> = {
    ENOENT: "File not found",
    EISDIR: "Expected a file, got directory",
    EACCES: "Permission denied",
    ENOTDIR: "Path component is not a directory",
  };
  const fsMessage = fsCodes[code];
  const path =
    error instanceof Error && "path" in error && typeof error.path === "string"
      ? error.path
      : undefined;
  const message = fsMessage
    ? `${fsMessage}: ${path ?? "<unknown>"}`
    : known && (error.name === "ObxError" || invalid(code))
      ? error.message
      : "Unable to complete operation";
  return { exit: invalid(code) ? 2 : 1, data: null, error: { code, message } };
}
export async function emit(
  command: string,
  json: boolean,
  output: Output,
  ndjson = false,
) {
  const { exit = 0, data, text, error, warnings, quiet } = output;
  process.exitCode = exit;
  if (output.streamed) {
    await output.onDelivered?.();
    return;
  }
  if (ndjson) {
    await Bun.write(
      Bun.stdout,
      JSON.stringify({
        type: "summary",
        ok: exit === 0,
        runId: null,
        status: "failed",
        exit,
        error,
      }) + "\n",
    );
  } else if (json) {
    await Bun.write(
      output.out ?? Bun.stdout,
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
    if (output.out !== undefined) await Bun.write(output.out, text ?? "");
    else if (text)
      await Bun.write(Bun.stdout, text.endsWith("\n") ? text : text + "\n");
    if (error)
      await Bun.write(Bun.stderr, `[${error.code}] ${error.message}\n`);
    if (!quiet && warnings?.length)
      await Bun.write(Bun.stderr, warnings.join("\n") + "\n");
  }
  await output.onDelivered?.();
}

export async function eventSink(path?: string) {
  // FileSink does not truncate existing files. Start each stream with an empty sink.
  if (path) await Bun.write(path, "");
  const writer = path ? Bun.file(path).writer() : undefined;
  return {
    async write(event: unknown) {
      const line = JSON.stringify(event) + "\n";
      if (writer) {
        writer.write(line);
        await writer.flush();
      } else await Bun.write(Bun.stdout, line);
    },
    async close() {
      await writer?.end();
    },
  };
}
