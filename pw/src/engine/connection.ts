import type { Browser, Page } from "playwright-core";
import { Deadline, ObxError } from "../runtime/deadline";
import { startObscura, type EngineOptions } from "./process";

export interface ConnectionOptions extends EngineOptions {
  browser?: Browser;
  page?: Page;
  idleTimeoutMs?: number;
}

export function createConnection(options: ConnectionOptions = {}) {
  let browserSpawns = 0,
    cdpConnections = 0,
    users = 0;
  let shared: Promise<Browser> | undefined;
  let generation = 0;
  let sharedGeneration = 0;
  let server: Awaited<ReturnType<typeof startObscura>> | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let closing: Promise<void> | undefined;
  let stopping = Promise.resolve();
  const ownedPages = new Set<Page>();
  const borrowedPages = new Set<Page>();
  const closed = new AbortController();

  async function bounded(task: Promise<unknown>, timeoutMs: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      task.catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
    clearTimeout(timer);
  }

  function assertOpen() {
    if (closed.signal.aborted)
      throw new ObxError("RUNTIME_CLOSED", "Runtime is closed");
  }

  async function connect(deadline: Deadline, currentGeneration: number) {
    await stopping;
    assertOpen();
    if (options.browser) return options.browser;
    const startup = new Deadline(deadline.timeout(), closed.signal);
    const { chromium } = await import("playwright-core");
    const ownedServer = await startObscura(options, startup);
    server = ownedServer;
    browserSpawns++;
    try {
      const browser = await chromium.connectOverCDP(ownedServer.endpoint, {
        timeout: startup.timeout(),
      });
      cdpConnections++;
      browser.on("disconnected", () => void invalidate(currentGeneration));
      void ownedServer.exited.then(() => invalidate(currentGeneration));
      if (
        currentGeneration !== sharedGeneration ||
        !browser.isConnected() ||
        ownedServer.pid !== server?.pid
      ) {
        await browser.close().catch(() => {});
        await ownedServer.stop();
        throw new ObxError(
          "CONNECTION_LOST",
          "Browser disconnected during startup",
        );
      }
      return browser;
    } catch (error) {
      await ownedServer.stop();
      if (server === ownedServer) server = undefined;
      throw error;
    }
  }

  function invalidate(currentGeneration = sharedGeneration) {
    if (currentGeneration !== sharedGeneration) return stopping;
    const current = shared;
    shared = undefined;
    sharedGeneration = ++generation;
    const ownedServer = server;
    server = undefined;
    if (!current && !ownedServer) return stopping;
    stopping = (async () => {
      const browser = await current?.catch(() => undefined);
      if (browser && !options.browser) {
        await bounded(browser.close(), 200);
      }
      if (ownedServer) await bounded(ownedServer.stop(), 300);
    })();
    return stopping;
  }

  const disconnect = () => invalidate();

  async function closePage(page: Page) {
    if (ownedPages.delete(page)) await bounded(page.close(), 200);
  }

  async function acquire(deadline: Deadline, borrowed = options.page) {
    assertOpen();
    deadline.assertNotExpired();
    if (borrowed) {
      if (borrowedPages.has(borrowed))
        throw new ObxError(
          "PAGE_BUSY",
          "Borrowed page already has an active lease",
        );
      borrowedPages.add(borrowed);
    }
    clearTimeout(idle);
    users++;
    let released = false;
    let page = borrowed;
    const release = async () => {
      if (released) return;
      released = true;
      if (borrowed) borrowedPages.delete(borrowed);
      // An external close already finished. Drop ownership and count the
      // release synchronously instead of awaiting a second page.close().
      else if (page?.isClosed()) ownedPages.delete(page);
      else if (page) await closePage(page);
      if (
        --users === 0 &&
        !closing &&
        !options.browser &&
        options.idleTimeoutMs
      ) {
        idle = setTimeout(() => void disconnect(), options.idleTimeoutMs);
      }
    };
    try {
      if (!page) {
        if (!shared) {
          sharedGeneration = ++generation;
          const currentGeneration = sharedGeneration;
          const starting = (shared = connect(deadline, currentGeneration));
          void starting.catch(() => {
            if (shared === starting) {
              shared = undefined;
              sharedGeneration = ++generation;
            }
          });
        }
        let browser: Browser;
        try {
          browser = await deadline.run(() => shared!);
          if (!browser.isConnected()) {
            await invalidate(sharedGeneration);
            throw new ObxError("CONNECTION_LOST", "Browser is disconnected");
          }
        } catch (error) {
          if (error instanceof ObxError && error.code === "CONNECTION_LOST") {
            if (deadline.remainingMs()) {
              if (!shared) {
                sharedGeneration = ++generation;
                const starting = (shared = connect(deadline, sharedGeneration));
                void starting.catch(() => {
                  if (shared === starting) {
                    shared = undefined;
                    sharedGeneration = ++generation;
                  }
                });
              }
              browser = await deadline.run(() => shared!);
              if (!browser.isConnected()) throw error;
            } else throw error;
          } else throw error;
        }
        assertOpen();
        const context = browser.contexts()[0];
        page = await deadline.run(async () => {
          const created = await (context
            ? context.newPage()
            : browser.newPage());
          ownedPages.add(created);
          if (released || closing || !deadline.remainingMs())
            await closePage(created);
          return created;
        });
      }
      assertOpen();
      return { page, release };
    } catch (error) {
      await release();
      throw error;
    }
  }

  async function shutdown() {
    closed.abort();
    clearTimeout(idle);
    await Promise.all([...ownedPages].map(closePage));
    await disconnect();
  }
  return {
    acquire,
    assertOpen,
    close: () => (closing ??= shutdown()),
    stats: () => ({
      browserSpawns,
      cdpConnections,
      activeLeases: users,
      pid: server?.pid ?? null,
    }),
  };
}

export type Connection = ReturnType<typeof createConnection>;
