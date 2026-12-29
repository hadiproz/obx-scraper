import { Deadline, ObxError } from "../runtime/deadline";
import { resolveBinary } from "./binary";

export const STEALTH_PLATFORMS = [
  "windows",
  "macos",
  "linux",
  "android",
  "host",
] as const;
export type StealthPlatform = (typeof STEALTH_PLATFORMS)[number];

export interface EngineOptions {
  stealth?: boolean;
  platform?: StealthPlatform;
  identity?: string;
  storageDir?: string;
  proxy?: string;
  allowPrivateNetwork?: boolean;
  obeyRobots?: boolean;
  port?: number;
  fingerprintSeed?: string | number;
}

export function validatePlatform(options: EngineOptions) {
  if (options.platform === "android" && options.stealth === false)
    throw new ObxError(
      "INVALID_OPTION",
      "platform 'android' requires stealth mode",
    );
}

function argumentsFor(options: EngineOptions, readyFile: string) {
  const args = [
    resolveBinary(),
    "serve",
    "--host",
    "127.0.0.1",
    "--port",
    String(options.port ?? 0),
    "--ready-file",
    readyFile,
  ];
  if (options.stealth !== false) args.push("--stealth");
  if (options.platform) args.push("--platform", options.platform);
  else if (options.stealth !== false && !options.identity)
    args.push("--platform", "windows");
  if (options.identity) args.push("--identity", options.identity);
  if (options.storageDir) args.push("--storage-dir", options.storageDir);
  if (options.proxy) args.push("--proxy", options.proxy);
  if (options.allowPrivateNetwork) args.push("--allow-private-network");
  if (options.obeyRobots) args.push("--obey-robots");
  return args;
}

async function tail(stream: ReadableStream<Uint8Array>, lines: string[]) {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of stream) {
    const parts = (pending + decoder.decode(chunk, { stream: true })).split(
      /\r?\n/,
    );
    pending = parts.pop()!.slice(-2048);
    for (const line of parts.slice(-20)) lines.push(line.slice(-2048));
    lines.splice(0, Math.max(0, lines.length - 20));
  }
  if (pending) lines.push(pending);
  if (lines.length > 20) lines.shift();
}

const children = new Map<Bun.Subprocess, () => Promise<void>>();
function killOnExit() {
  for (const child of children.keys())
    if (child.exitCode === null) child.kill("SIGKILL");
}
async function shutdown(code: number) {
  await Promise.allSettled([...children.values()].map((stop) => stop()));
  process.exit(code);
}
const signals = {
  SIGINT: () => shutdown(130),
  SIGTERM: () => shutdown(143),
  SIGHUP: () => shutdown(129),
};

function own(child: Bun.Subprocess) {
  let stopping: Promise<void> | undefined;
  async function terminate() {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      const timer = setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
      }, 200);
      try {
        await child.exited;
      } finally {
        clearTimeout(timer);
      }
    }
  }
  const stop = () => (stopping ??= terminate());
  if (!children.size) {
    process.on("exit", killOnExit);
    for (const [signal, handler] of Object.entries(signals))
      process.on(signal, handler);
  }
  children.set(child, stop);
  void child.exited.then(() => {
    children.delete(child);
    if (!children.size) {
      process.off("exit", killOnExit);
      for (const [signal, handler] of Object.entries(signals))
        process.off(signal, handler);
    }
  });
  return stop;
}

export async function startObscura(
  options: EngineOptions = {},
  deadline = new Deadline(),
) {
  deadline.assertNotExpired();
  validatePlatform(options);
  const readyPath = `${Bun.env.TMPDIR || Bun.env.TEMP || "/tmp"}/obx-${crypto.randomUUID()}.json`;
  const env = { ...Bun.env };
  delete env.OBSCURA_ALLOW_PRIVATE_NETWORK;
  if (options.fingerprintSeed !== undefined)
    env.OBSCURA_FINGERPRINT_SEED = String(options.fingerprintSeed);
  const child = Bun.spawn(argumentsFor(options, readyPath), {
    env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  const stop = own(child);
  const lines: string[] = [];
  const drained = tail(child.stderr, lines).catch(() => {});
  const ready = Bun.file(readyPath);
  try {
    while (child.exitCode === null && !child.signalCode) {
      deadline.assertNotExpired();
      const record = await Bun.file(readyPath)
        .json()
        .catch(() => null);
      if (record) {
        const { pid, port } = record;
        if (pid !== child.pid || !Number.isInteger(port)) break;
        const endpoint = `http://127.0.0.1:${port}`;
        const response = await fetch(`${endpoint}/json/version`, {
          signal: deadline.signal(),
          redirect: "error",
        }).catch(() => null);
        await response?.body?.cancel();
        if (response?.ok && child.exitCode === null)
          return {
            pid: child.pid,
            port: Number(port),
            endpoint,
            stop,
            exited: child.exited,
          };
      }
      await Bun.sleep(Math.min(deadline.timeout(), 15));
    }
    throw new ObxError(
      "ENGINE_START_FAILED",
      "Obscura exited before CDP was ready",
    );
  } catch (error) {
    await stop();
    await drained;
    const detail = lines
      .join("\n")
      .replace(/(https?:\/\/)[^\s/]*@/gi, "$1[redacted]@");
    throw new ObxError(
      error instanceof ObxError ? error.code : "ENGINE_START_FAILED",
      `Obscura startup failed (PID ${child.pid}, exit ${child.exitCode}): ${String(error)}\n${detail}`,
    );
  } finally {
    await ready.delete().catch(() => {});
  }
}
