import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { Deadline, ObxError } from "../runtime/deadline";
import { readOnlyKinds, validateCommand, validateLaunch } from "./contract";
import {
  BrowseSession,
  inspectStateFile,
  type BrowseSessionOptions,
  type BrowseStep,
} from "./session";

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
  budgetMs?: number;
  launch?: DaemonStartOptions;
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
  if (typeof name !== "string" || !SESSION_NAME_RE.test(name)) {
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
    lockPath: join(dir, `${name}.lock`),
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

function publish(path: string, data: string) {
  const tmp = `${path}.${crypto.randomUUID()}`;
  try {
    writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } finally {
    removeFile(tmp);
  }
}

function readLock(path: string) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function releaseLock(path: string, owner: string) {
  if (readLock(path) === owner) removeFile(path);
}

function claimLock(path: string) {
  const owner = JSON.stringify({
    pid: process.pid,
    token: crypto.randomUUID(),
  });
  try {
    writeFileSync(path, owner, { flag: "wx", mode: 0o600 });
    return owner;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const saved = readLock(path);
  if (saved === undefined) return;
  try {
    const parsed = JSON.parse(saved);
    if (pidAlive(typeof parsed === "number" ? parsed : parsed.pid)) return;
  } catch {
    // An exclusive create may still be writing its PID.
    if (
      Date.now() -
        (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) <
      2000
    )
      return;
  }
  // Serialize stale-owner recovery and recheck after winning the race.
  const guard = `${path}.reap`;
  const recovery = claimLock(guard);
  if (recovery) {
    try {
      releaseLock(path, saved);
    } finally {
      releaseLock(guard, recovery);
    }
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

const inputMethods = new Set([
  "click",
  "tap",
  "fill",
  "type",
  "press",
  "select",
  "check",
  "uncheck",
]);

function sendRpc(
  socketPath: string,
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = 30_000,
  launch?: DaemonStartOptions,
): Promise<unknown> {
  return new Promise((resolvePromise, rejectPromise) => {
    const id = crypto.randomUUID();
    const payload =
      JSON.stringify({
        id,
        method,
        params,
        budgetMs: timeoutMs,
        launch,
      } satisfies RpcRequest) + "\n";
    let settled = false;
    let mutationSent = false;
    let buffer = "";
    const decoder = new TextDecoder();
    let socketRef: { end(): void } | undefined;

    const timer = setTimeout(() => {
      transportFailure(
        new ObxError("DEADLINE_EXCEEDED", `Session RPC "${method}" timed out`),
      );
    }, timeoutMs);

    // Only a valid daemon response can tell us whether dispatch occurred.
    function transportFailure(error: unknown) {
      finish(
        mutationSent
          ? new ObxError(
              "ACTION_UNCERTAIN",
              `Session RPC "${method}" may have fired; inspect the page before acting again`,
            )
          : error,
      );
    }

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
          if (settled) {
            socket.end();
            return;
          }
          socketRef = socket;
          writeSocket(socket, payload);
          mutationSent =
            inputMethods.has(method) ||
            (method === "act" &&
              (params.steps as BrowseStep[]).some(
                ({ kind }) => !readOnlyKinds.has(kind),
              ));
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
            if (response.id !== id) throw new Error("Mismatched response ID");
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
            transportFailure(
              new ObxError(
                "PROTOCOL_ERROR",
                `Malformed daemon response: ${String(error)}`,
              ),
            );
          }
        },
        error(_socket, error) {
          transportFailure(error);
        },
        close(socket) {
          pendingWrites.delete(socket);
          if (!settled) {
            transportFailure(
              new ObxError(
                "CONNECTION_LOST",
                "Session daemon closed connection unexpectedly",
              ),
            );
          }
        },
        connectError(_socket, error) {
          transportFailure(error);
        },
      },
    }).catch(transportFailure);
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
  return { pong, meta, stale };
}

export async function runBrowseDaemon(config: DaemonConfig) {
  const { name, ...options } = config;
  validateLaunch(options);
  const { dir, socketPath, metaPath, lockPath } = sessionPaths(
    config.name,
    sessionDir(config.sessionDir),
  );
  ensureSessionDir(dir);
  const reservation = Bun.env.OBX_DAEMON_OWNER ?? claimLock(lockPath);
  if (!reservation || readLock(lockPath) !== reservation)
    throw new ObxError("SESSION_BUSY", `Lost startup reservation for ${name}`);
  if (
    !Bun.env.OBX_DAEMON_OWNER &&
    !(await sessionHealth(socketPath, metaPath, 400)).stale
  ) {
    releaseLock(lockPath, reservation);
    throw new ObxError("SESSION_BUSY", `Session ${name} is already running`);
  }
  const owner = JSON.stringify({
    pid: process.pid,
    token: JSON.parse(reservation).token,
  });
  publish(lockPath, owner);
  function cleanup() {
    if (readLock(lockPath) !== owner) return;
    removeFile(socketPath);
    removeFile(metaPath);
    releaseLock(lockPath, owner);
  }
  process.on("exit", cleanup);

  const idleTimeoutSec = config.idleTimeoutSec ?? 300;
  const effective: DaemonStartOptions = {
    allowPrivateNetwork: false,
    stealth: true,
    idleTimeoutSec,
    ...options,
  };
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
    publish(metaPath, JSON.stringify(meta, null, 2) + "\n");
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
    cleanup();
    process.exit(exitCode);
  }

  function resetIdleTimer() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => void shutdown(0), idleTimeoutSec * 1000);
  }

  async function dispatch(method: string, params: Record<string, unknown>) {
    switch (method) {
      case "ping":
        return { pong: true, pid: process.pid, url: session.url };
      case "open": {
        const res = await session.open(String(params.url ?? ""), {
          timeoutMs: params.timeoutMs as number | undefined,
          warmup: params.warmup as boolean | undefined,
        });
        writeMeta();
        return res;
      }
      case "back": {
        const res = await session.back({
          timeoutMs: params.timeoutMs as number | undefined,
        });
        writeMeta();
        return res;
      }
      case "forward": {
        const res = await session.forward({
          timeoutMs: params.timeoutMs as number | undefined,
        });
        writeMeta();
        return res;
      }
      case "reload": {
        const res = await session.reload({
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
      case "tap": {
        const res = await session.tap(String(params.target ?? ""), {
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
      case "type": {
        const res = await session.type(
          String(params.target ?? ""),
          String(params.text ?? ""),
          {
            delay: params.delay as number | undefined,
            timeoutMs: params.timeoutMs as number | undefined,
          },
        );
        writeMeta();
        return res;
      }
      case "check": {
        const res = await session.check(String(params.target ?? ""), {
          timeoutMs: params.timeoutMs as number | undefined,
        });
        writeMeta();
        return res;
      }
      case "uncheck": {
        const res = await session.uncheck(String(params.target ?? ""), {
          timeoutMs: params.timeoutMs as number | undefined,
        });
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
          {
            byLabel: params.byLabel as boolean | undefined,
            timeoutMs: params.timeoutMs as number | undefined,
          },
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
          (params.direction as "up" | "down" | "left" | "right" | undefined) ??
            "down",
          (params.amount as number | undefined) ?? 600,
          {
            target: params.target as string | undefined,
            timeoutMs: params.timeoutMs as number | undefined,
          },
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
        const res = await session.tabsSwitch(params.index as number | string);
        writeMeta();
        return res;
      }
      case "tabsClose": {
        const res = await session.tabsClose(
          params.index as number | string | undefined,
        );
        writeMeta();
        return res;
      }
      case "recon":
        return session.recon(params as Parameters<BrowseSession["recon"]>[0]);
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
  let pending = 0;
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
              if (!buffers.has(socket) || shuttingDown) return;
              const params = req.params ?? {};
              validateCommand(req.method, params);
              if (req.launch) {
                validateLaunch(req.launch);
                for (const key of Object.keys(
                  req.launch,
                ) as (keyof DaemonStartOptions)[]) {
                  if (key === "sessionDir" || key === "timeoutMs") continue;
                  if (req.launch[key] !== effective[key])
                    throw new ObxError(
                      "SESSION_CONFIG_MISMATCH",
                      `Session differs on ${key}`,
                    );
                }
              }
              const key =
                req.method === "snapshot" || req.method === "wait"
                  ? "timeout"
                  : "timeoutMs";
              const budget = Math.min(
                req.budgetMs ?? 30000,
                (params[key] as number | undefined) ?? 0x7fffffff,
              );
              const remaining =
                budget - Math.floor(performance.now() - received);
              if (!Number.isSafeInteger(remaining) || remaining <= 0)
                throw new ObxError(
                  "DEADLINE_EXCEEDED",
                  "Command expired while queued; 0 completed steps",
                );
              params[key] = remaining;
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
          else {
            clearTimeout(idleTimer);
            pending++;
            queue = queue.then(respond).finally(() => {
              if (--pending === 0 && !shuttingDown) resetIdleTimer();
            });
          }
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

async function spawnDaemon(
  config: DaemonConfig,
  reservation: string,
  deadline: Deadline,
) {
  const { socketPath, lockPath } = sessionPaths(config.name, config.sessionDir);
  const child = Bun.spawn(
    [process.execPath, resolve(import.meta.dir, "daemon-entry.ts")],
    {
      env: {
        ...Bun.env,
        OBX_DAEMON_CONFIG: JSON.stringify(config),
        OBX_DAEMON_OWNER: reservation,
      },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      detached: true,
    },
  );
  try {
    while (child.exitCode === null && !child.signalCode) {
      deadline.assertNotExpired();
      if (existsSync(socketPath)) {
        const pong = await pingSocket(
          socketPath,
          Math.min(deadline.timeout(), 400),
        );
        if (pong?.pid === child.pid) {
          child.unref();
          return;
        }
      }
      await Bun.sleep(Math.min(20, deadline.timeout()));
    }
    throw new ObxError(
      "DAEMON_START_FAILED",
      `Browse daemon failed to start (exit ${child.exitCode})`,
    );
  } catch (error) {
    if (child.exitCode === null && !child.signalCode) child.kill();
    await child.exited;
    const saved = readLock(lockPath);
    if (
      saved &&
      saved ===
        JSON.stringify({ pid: child.pid, token: JSON.parse(reservation).token })
    )
      releaseLock(lockPath, saved);
    throw error;
  }
}

export async function callSession(
  name: string,
  method: string,
  params: Record<string, unknown> = {},
  startOptions?: DaemonStartOptions,
  timeoutMs?: number,
) {
  validateCommand(method, params);
  if (startOptions) validateLaunch(startOptions);
  if (startOptions?.storageStatePath)
    inspectStateFile(startOptions.storageStatePath);
  const dir = sessionDir(startOptions?.sessionDir);
  const { socketPath, metaPath, lockPath } = sessionPaths(name, dir);
  const deadline = new Deadline(
    timeoutMs ??
      (params.timeoutMs as number | undefined) ??
      (params.timeout as number | undefined) ??
      startOptions?.timeoutMs ??
      30000,
  );
  const health = () =>
    sessionHealth(socketPath, metaPath, Math.min(400, deadline.timeout()));
  for (;;) {
    const { pong, stale, meta } = await health();
    if (pong) break;
    // The listener may have appeared between the socket probe and metadata read.
    if (pong === null && meta && existsSync(socketPath)) {
      if ((await health()).pong) break;
    }
    deadline.assertNotExpired();
    if (!stale)
      throw new ObxError(
        "SESSION_BUSY",
        `Session "${name}" is busy or unavailable`,
      );
    if (!startOptions)
      throw new ObxError(
        "SESSION_NOT_FOUND",
        `Session "${name}" is not running. Run 'obx browse open <url>' first.`,
      );
    ensureSessionDir(dir);
    const reservation = claimLock(lockPath);
    if (!reservation) {
      await Bun.sleep(Math.min(20, deadline.timeout()));
      continue;
    }
    try {
      const current = await health();
      if (current.pong) break;
      if (!current.stale)
        throw new ObxError("SESSION_BUSY", "Session is unavailable");
      removeFile(socketPath);
      removeFile(metaPath);
      await spawnDaemon(
        { ...startOptions, name, sessionDir: dir },
        reservation,
        deadline,
      );
      break;
    } finally {
      releaseLock(lockPath, reservation);
    }
  }
  return sendRpc(socketPath, method, params, deadline.timeout(), startOptions);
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
    const { socketPath, metaPath, lockPath } = sessionPaths(name, dir);
    const { pong, meta, stale } = await sessionHealth(
      socketPath,
      metaPath,
      300,
    );
    if (stale) {
      const reservation = claimLock(lockPath);
      if (reservation) {
        try {
          if ((await sessionHealth(socketPath, metaPath, 300)).stale) {
            removeFile(socketPath);
            removeFile(metaPath);
          }
        } finally {
          releaseLock(lockPath, reservation);
        }
      }
    }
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
  const { pong } = await sessionHealth(socketPath, metaPath, 400);
  if (!pong) return { name, stopped: false };
  const { lockPath } = sessionPaths(name, dir);
  const owner = readLock(lockPath);
  await sendRpc(socketPath, "close", {}, 1500);
  const end = Date.now() + 2000;
  while (owner && readLock(lockPath) === owner && Date.now() < end)
    await Bun.sleep(20);
  return { name, stopped: true };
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
