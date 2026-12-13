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
  let server: Awaited<ReturnType<typeof startObscura>> | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let closing: Promise<void> | undefined;
  let stopping = Promise.resolve();
  const ownedPages = new Set<Page>();
  const borrowedPages = new Set<Page>();
  const closed = new AbortController();

  function assertOpen() {
    if (closed.signal.aborted)
      throw new ObxError("RUNTIME_CLOSED", "Runtime is closed");
  }

  async function connect(deadline: Deadline) {
    await stopping;
    assertOpen();
    if (options.browser) return options.browser;
    const startup = new Deadline(deadline.timeout(), closed.signal);
    const { chromium } = await import("playwright-core");
    server = await startObscura(options, startup);
    browserSpawns++;
    try {
      const browser = await chromium.connectOverCDP(server.endpoint, {
        timeout: startup.timeout(),
      });
      cdpConnections++;
      return browser;
    } catch (error) {
      await server.stop();
      server = undefined;
      throw error;
    }
  }

  function disconnect() {
    const current = shared;
    shared = undefined;
    if (!current) return stopping;
    stopping = (async () => {
      const browser = await current.catch(() => undefined);
      if (browser && !options.browser) {
        await Promise.race([browser.close().catch(() => {}), Bun.sleep(200)]);
      }
      await server?.stop();
      server = undefined;
    })();
    return stopping;
  }

  async function closePage(page: Page) {
    if (ownedPages.delete(page)) await page.close().catch(() => {});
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
          const starting = (shared = connect(deadline));
          void starting.catch(() => {
            if (shared === starting) shared = undefined;
          });
        }
        const browser = await deadline.run(() => shared!);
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
