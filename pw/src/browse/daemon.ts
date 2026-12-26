import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { Deadline, ObxError } from "../runtime/deadline";
import { BrowseSession, type BrowseSessionOptions } from "./session";

export interface SessionMeta {
  name: string;
  pid: number;
  createdAt: string;
  idleTimeoutSec: number;
  url: string | null;
}

export interface DaemonStartOptions extends BrowseSessionOptions {
  idleTimeoutSec?: number;
  sessionDir?: string;
}

export interface DaemonConfig extends DaemonStartOptions {
  name: string;
}

interface RpcRequest {
  id: string;
  method: string;
  params?: Record<string, unknown>;
}

interface RpcResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

const SESSION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export function validateSessionName(name: string) {
  if (!SESSION_NAME_RE.test(name)) {
    throw new ObxError(
      "INVALID_OPTION",
      `Invalid session name "${name}". Expected [A-Za-z0-9][A-Za-z0-9_.-]{0,63}`,
    );
  }
  return name;
}

export function sessionDir(override?: string) {
  return override || Bun.env.OBX_SESSION_DIR || "/tmp/obx/sessions";
}

function ensureSessionDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Ignore permission errors on shared directories if already owned.
  }
}

export function sessionPaths(name: string, dir = sessionDir()) {
  validateSessionName(name);
  return {
    dir,
    socketPath: join(dir, `${name}.sock`),
    metaPath: join(dir, `${name}.json`),
  };
}

function removeFile(path: string) {
  try {
    unlinkSync(path);
  } catch {
    // Ignore missing files.
  }
}

function pidAlive(pid: number) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const encoder = new TextEncoder();

interface WritableSocket {
  write(data: Uint8Array): number;
  end(): void;
}

const pendingWrites = new WeakMap<object, Uint8Array[]>();

function flushSocket(socket: WritableSocket) {
  const queue = pendingWrites.get(socket);
  if (!queue?.length) return;
  while (queue.length) {
    const head = queue[0];
    const written = socket.write(head);
    if (written <= 0) return;
    if (written < head.byteLength) {
      queue[0] = head.subarray(written);
      return;
    }
    queue.shift();
  }
}

function writeSocket(socket: WritableSocket, text: string) {
  const bytes = encoder.encode(text);
  let queue = pendingWrites.get(socket);
  if (!queue) {
    queue = [];
    pendingWrites.set(socket, queue);
  }
  queue.push(bytes);
  if (queue.length === 1) flushSocket(socket);
}

function sendRpc(
  socketPath: string,
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = 30_000,
): Promise<unknown> {
  return new Promise((resolvePromise, rejectPromise) => {
    const id = crypto.randomUUID();
    const payload =
      JSON.stringify({ id, method, params } satisfies RpcRequest) + "\n";
    let settled = false;
    let buffer = "";
    const decoder = new TextDecoder();
    let socketRef: { end(): void } | undefined;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socketRef?.end();
      rejectPromise(
        new ObxError("DEADLINE_EXCEEDED", `Session RPC "${method}" timed out`),
      );
    }, timeoutMs);

    function finish(err: unknown, value?: unknown) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socketRef?.end();
      if (err) rejectPromise(err);
      else resolvePromise(value);
    }

    void Bun.connect({
      unix: socketPath,
      socket: {
        open(socket) {
          socketRef = socket;
          writeSocket(socket, payload);
        },
        drain(socket) {
          flushSocket(socket);
        },
        data(_socket, chunk) {
          buffer += decoder.decode(chunk, { stream: true });
          const nl = buffer.indexOf("\n");
          if (nl === -1) return;
          const line = buffer.slice(0, nl).trim();
          try {
            const response = JSON.parse(line) as RpcResponse;
            if (!response.ok) {
              finish(
                new ObxError(
                  response.error?.code ?? "RUNTIME_ERROR",
                  response.error?.message ?? "Session RPC failed",
                ),
              );
            } else {
              finish(null, response.result);
            }
          } catch (error) {
            finish(
              new ObxError(
                "PROTOCOL_ERROR",
                `Malformed daemon response: ${String(error)}`,
              ),
            );
          }
        },
        error(_socket, error) {
          finish(error);
        },
        close(socket) {
          pendingWrites.delete(socket);
          if (!settled) {
            finish(
              new ObxError(
                "CONNECTION_LOST",
                "Session daemon closed connection unexpectedly",
              ),
            );
          }
        },
        connectError(_socket, error) {
          finish(error);
        },
      },
    }).catch((error) => finish(error));
  });
}

async function pingSocket(socketPath: string, timeoutMs = 500) {
  try {
    const result = (await sendRpc(socketPath, "ping", {}, timeoutMs)) as {
      pong?: boolean;
      pid?: number;
      url?: string | null;
    };
    return result?.pong ? result : undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Only a missing or refused socket proves there is no listener.
    return code === "ECONNREFUSED" || code === "ENOENT" ? null : undefined;
  }
}

async function sessionHealth(
  socketPath: string,
  metaPath: string,
  timeout: number,
) {
  const pong = existsSync(socketPath)
    ? await pingSocket(socketPath, timeout)
    : null;
  let meta: SessionMeta | undefined;
  try {
    const saved = JSON.parse(readFileSync(metaPath, "utf8")) as SessionMeta;
    if (pidAlive(saved.pid)) meta = saved;
  } catch {
    // Metadata can be absent during startup.
  }
  const stale = pong === null && !meta;
  if (stale) {
    removeFile(socketPath);
    removeFile(metaPath);
  }
  return { pong, meta, stale };
}

export async function runBrowseDaemon(config: DaemonConfig) {
  const { dir, socketPath, metaPath } = sessionPaths(
    config.name,
    sessionDir(config.sessionDir),
  );
  ensureSessionDir(dir);

  const idleTimeoutSec =
    config.idleTimeoutSec !== undefined &&
    Number.isFinite(config.idleTimeoutSec) &&
    config.idleTimeoutSec > 0
      ? config.idleTimeoutSec
      : 300;
  const createdAt = new Date().toISOString();
  const session = new BrowseSession(config);
  let shuttingDown = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let listener: ReturnType<typeof Bun.listen> | undefined;

  function writeMeta() {
    const meta: SessionMeta = {
      name: config.name,
      pid: process.pid,
      createdAt,
      idleTimeoutSec,
      url: session.url,
    };
    writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n", {
      mode: 0o600,
    });
  }

  async function shutdown(exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    clearTimeout(idleTimer);
    try {
      listener?.stop(true);
    } catch {
      // Ignore listener stop errors.
    }
    await session.close().catch(() => {});
    removeFile(socketPath);
    removeFile(metaPath);
    process.exit(exitCode);
  }

  function resetIdleTimer() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => void shutdown(0), idleTimeoutSec * 1000);
  }

  async function dispatch(method: string, params: Record<string, unknown>) {
    if (method !== "ping") resetIdleTimer();
    switch (method) {
      case "ping":
        return { pong: true, pid: process.pid, url: session.url };
      case "open": {
        const res = await session.open(String(params.url ?? ""), {
          timeoutMs: params.timeoutMs as number | undefined,
        });
        writeMeta();
        return res;
      }
      case "snapshot":
        return session.snapshot(
          params as Parameters<BrowseSession["snapshot"]>[0],
        );
      case "read":
        return session.read(params as Parameters<BrowseSession["read"]>[0]);
      case "click": {
        const res = await session.click(String(params.target ?? ""), {
          heal: params.heal as boolean | undefined,
          force: params.force as boolean | undefined,
          timeoutMs: params.timeoutMs as number | undefined,
        });
        writeMeta();
        return res;
      }
      case "fill": {
        const res = await session.fill(
          String(params.target ?? ""),
          String(params.value ?? ""),
          {
            heal: params.heal as boolean | undefined,
            timeoutMs: params.timeoutMs as number | undefined,
          },
        );
        writeMeta();
        return res;
      }
      case "press": {
        const res = await session.press(
          String(params.target ?? ""),
          String(params.key ?? ""),
          { timeoutMs: params.timeoutMs as number | undefined },
        );
        writeMeta();
        return res;
      }
      case "select": {
        const res = await session.select(
          String(params.target ?? ""),
          String(params.value ?? ""),
          { timeoutMs: params.timeoutMs as number | undefined },
        );
        writeMeta();
        return res;
      }
      case "hover":
        return session.hover(String(params.target ?? ""), {
          timeoutMs: params.timeoutMs as number | undefined,
        });
      case "scroll":
        return session.scroll(
          (params.direction as "up" | "down" | undefined) ?? "down",
          (params.amount as number | undefined) ?? 600,
          { timeoutMs: params.timeoutMs as number | undefined },
        );
      case "wait": {
        const res = await session.wait(
          params as Parameters<BrowseSession["wait"]>[0],
        );
        writeMeta();
        return res;
      }
      case "eval":
        return session.eval(String(params.expression ?? ""), {
          timeoutMs: params.timeoutMs as number | undefined,
        });
      case "act": {
        const res = await session.act(
          params.steps as Parameters<BrowseSession["act"]>[0],
          {
            readOnly: params.readOnly as boolean | undefined,
            timeoutMs: params.timeoutMs as number | undefined,
          },
        );
        writeMeta();
        return res;
      }
      case "tabsList":
        return session.tabsList();
      case "tabsNew": {
        const res = await session.tabsNew(params.url as string | undefined, {
          timeoutMs: params.timeoutMs as number | undefined,
        });
        writeMeta();
        return res;
      }
      case "tabsSwitch": {
        const res = await session.tabsSwitch(Number(params.index));
        writeMeta();
        return res;
      }
      case "tabsClose": {
        const res = await session.tabsClose(
          params.index === undefined ? undefined : Number(params.index),
        );
        writeMeta();
        return res;
      }
      case "recon":
        return session.recon({ limit: params.limit as number | undefined });
      case "shot":
        return session.shot(params as Parameters<BrowseSession["shot"]>[0]);
      case "stateSave":
        return session.stateSave(String(params.path ?? ""), {
          timeoutMs: params.timeoutMs as number | undefined,
        });
      case "close":
        setTimeout(() => void shutdown(0), 10);
        return { ok: true, closed: true };
      default:
        throw new ObxError("INVALID_OPTION", `Unknown RPC method "${method}"`);
    }
  }

  let queue = Promise.resolve();
  const buffers = new WeakMap<object, { text: string; decoder: TextDecoder }>();

  listener = Bun.listen({
    unix: socketPath,
    socket: {
      open(socket) {
        buffers.set(socket, { text: "", decoder: new TextDecoder() });
      },
      drain(socket) {
        flushSocket(socket);
      },
      data(socket, chunk) {
        const state = buffers.get(socket)!;
        const next = state.text + state.decoder.decode(chunk, { stream: true });
        const lines = next.split("\n");
        state.text = lines.pop() ?? "";
        for (const raw of lines) {
          const line = raw.trim();
          if (!line) continue;
          let req: RpcRequest;
          try {
            req = JSON.parse(line) as RpcRequest;
            if (!req) throw new Error();
          } catch {
            writeSocket(
              socket,
              JSON.stringify({
                id: "",
                ok: false,
                error: { code: "PROTOCOL_ERROR", message: "Malformed request" },
              }) + "\n",
            );
            continue;
          }
          const received = performance.now();
          const respond = async () => {
            const id = req.id ?? "";
            try {
              const params = req.params ?? {};
              if (
                req.method === "act" &&
                typeof params.timeoutMs === "number"
              ) {
                params.timeoutMs -= Math.floor(performance.now() - received);
                if (params.timeoutMs <= 0)
                  throw new ObxError(
                    "DEADLINE_EXCEEDED",
                    "Recipe deadline exceeded while queued; 0 completed steps",
                  );
              }
              const result = await dispatch(req.method, params);
              const response: RpcResponse = { id, ok: true, result };
              writeSocket(socket, JSON.stringify(response) + "\n");
            } catch (error) {
              const code =
                error instanceof ObxError ? error.code : "RUNTIME_ERROR";
              const message =
                error instanceof Error ? error.message : String(error);
              const response: RpcResponse = {
                id,
                ok: false,
                error: { code, message },
              };
              writeSocket(socket, JSON.stringify(response) + "\n");
            }
          };
          if (req.method === "ping") void respond();
          else queue = queue.then(respond);
        }
      },
      close(socket) {
        buffers.delete(socket);
        pendingWrites.delete(socket);
      },
      error() {
        // Client socket error is non-fatal for the daemon.
      },
    },
  });

  try {
    chmodSync(socketPath, 0o600);
  } catch {
    // Ignore if platform doesn't support chmod on unix sockets.
  }

  writeMeta();
  resetIdleTimer();

  const onSignal = () => void shutdown(0);
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("SIGHUP", onSignal);
}

async function spawnDaemon(name: string, options: DaemonStartOptions) {
  const dir = sessionDir(options.sessionDir);
  const { socketPath } = sessionPaths(name, dir);
  ensureSessionDir(dir);

  const entryPath = resolve(import.meta.dir, "daemon-entry.ts");
  const config: DaemonConfig = {
    ...options,
    name,
    sessionDir: dir,
  };
  const child = Bun.spawn([process.execPath, entryPath], {
    env: {
      ...Bun.env,
      OBX_DAEMON_CONFIG: JSON.stringify(config),
    },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
    detached: true,
  });

  const deadline = new Deadline(Math.min(options.timeoutMs ?? 15_000, 15_000));
  while (child.exitCode === null && !child.signalCode) {
    deadline.assertNotExpired();
    if (existsSync(socketPath)) {
      const pong = await pingSocket(socketPath, 400);
      if (pong) {
        child.unref();
        return;
      }
    }
    await Bun.sleep(20);
  }

  const stderr = child.stderr
    ? await new Response(child.stderr).text().catch(() => "")
    : "";
  throw new ObxError(
    "DAEMON_START_FAILED",
    `Browse daemon failed to start (exit ${child.exitCode}): ${stderr.trim() || "unknown error"}`,
  );
}

export async function callSession(
  name: string,
  method: string,
  params: Record<string, unknown> = {},
  startOptions?: DaemonStartOptions,
) {
  const dir = sessionDir(startOptions?.sessionDir);
  const { socketPath, metaPath } = sessionPaths(name, dir);
  const rpcTimeoutMs =
    (params.timeoutMs as number | undefined) ??
    (params.timeout as number | undefined) ??
    startOptions?.timeoutMs ??
    30_000;

  const { pong, stale } = await sessionHealth(socketPath, metaPath, 400);
  if (!pong) {
    if (!stale)
      throw new ObxError(
        "SESSION_BUSY",
        `Session "${name}" is busy or unavailable`,
      );
    if (!startOptions) {
      throw new ObxError(
        "SESSION_NOT_FOUND",
        `Session "${name}" is not running. Run 'obx browse open <url>' first.`,
      );
    }
    await spawnDaemon(name, startOptions);
    if (!(await pingSocket(socketPath, 500)))
      throw new ObxError(
        "DAEMON_START_FAILED",
        `Session "${name}" did not respond after startup`,
      );
  }

  return sendRpc(
    socketPath,
    method,
    method === "act" ? { ...params, timeoutMs: rpcTimeoutMs } : params,
    rpcTimeoutMs + 5_000,
  );
}

export async function listSessions(
  dirOverride?: string,
): Promise<SessionMeta[]> {
  const dir = sessionDir(dirOverride);
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir);
  const names = new Set<string>();
  for (const entry of entries) {
    if (entry.endsWith(".json")) names.add(entry.slice(0, -5));
    else if (entry.endsWith(".sock")) names.add(entry.slice(0, -5));
  }

  const sessions: SessionMeta[] = [];
  for (const name of [...names].sort()) {
    if (!SESSION_NAME_RE.test(name)) continue;
    const { socketPath, metaPath } = sessionPaths(name, dir);
    const { pong, meta } = await sessionHealth(socketPath, metaPath, 300);
    if (pong || meta) {
      sessions.push({
        name,
        pid: pong?.pid ?? meta?.pid ?? 0,
        createdAt: meta?.createdAt ?? "",
        idleTimeoutSec: meta?.idleTimeoutSec ?? 300,
        url: pong?.url ?? meta?.url ?? null,
      });
    }
  }
  return sessions;
}

export async function stopSession(name: string, dirOverride?: string) {
  const dir = sessionDir(dirOverride);
  const { socketPath, metaPath } = sessionPaths(name, dir);
  let meta: SessionMeta | null = null;
  try {
    meta = (await Bun.file(metaPath).json()) as SessionMeta;
  } catch {
    meta = null;
  }
  let stopped = false;
  if (existsSync(socketPath)) {
    try {
      await sendRpc(socketPath, "close", {}, 1500);
      stopped = true;
    } catch {
      // Fall back to process signal below.
    }
  }
  if (meta?.pid && pidAlive(meta.pid)) {
    const deadline = Date.now() + 1500;
    while (pidAlive(meta.pid) && Date.now() < deadline) {
      await Bun.sleep(25);
    }
    if (pidAlive(meta.pid)) {
      try {
        process.kill(meta.pid, "SIGTERM");
        stopped = true;
      } catch {
        // Ignore.
      }
      const killAt = Date.now() + 500;
      while (pidAlive(meta.pid) && Date.now() < killAt) {
        await Bun.sleep(25);
      }
      if (pidAlive(meta.pid)) {
        try {
          process.kill(meta.pid, "SIGKILL");
        } catch {
          // Ignore.
        }
      }
    }
  }
  removeFile(socketPath);
  removeFile(metaPath);
  return { name, stopped };
}

export async function stopAllSessions(dirOverride?: string) {
  const dir = sessionDir(dirOverride);
  if (!existsSync(dir)) return { stopped: [] as string[] };
  const entries = readdirSync(dir);
  const names = new Set<string>();
  for (const entry of entries) {
    if (entry.endsWith(".json")) names.add(entry.slice(0, -5));
    else if (entry.endsWith(".sock")) names.add(entry.slice(0, -5));
  }
  const stopped: string[] = [];
  for (const name of [...names].sort()) {
    if (!SESSION_NAME_RE.test(name)) continue;
    const res = await stopSession(name, dir);
    if (res.stopped) stopped.push(name);
  }
  return { stopped };
}
