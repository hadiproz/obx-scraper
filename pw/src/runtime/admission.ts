import { ObxError } from "./deadline";

interface Waiter {
  signal: AbortSignal;
  resolve: (release: () => void) => void;
  reject: (error: unknown) => void;
  abort: () => void;
}

class Semaphore {
  private active = 0;
  private readonly queue: Waiter[] = [];

  constructor(private readonly limit: number) {}

  get idle() {
    return this.active === 0 && this.queue.length === 0;
  }

  acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) return Promise.reject(this.aborted());
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve(this.releaseOnce());
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        signal,
        resolve,
        reject,
        abort: () => {
          const index = this.queue.indexOf(waiter);
          if (index < 0) return;
          this.queue.splice(index, 1);
          signal.removeEventListener("abort", waiter.abort);
          reject(this.aborted());
        },
      };
      this.queue.push(waiter);
      signal.addEventListener("abort", waiter.abort, { once: true });
      if (signal.aborted) waiter.abort();
    });
  }

  private aborted() {
    return new ObxError("DEADLINE_EXCEEDED", "Operation deadline exceeded");
  }

  private releaseOnce() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      while (this.queue.length) {
        const waiter = this.queue.shift()!;
        waiter.signal.removeEventListener("abort", waiter.abort);
        if (waiter.signal.aborted) {
          waiter.reject(this.aborted());
          continue;
        }
        waiter.resolve(this.releaseOnce());
        return;
      }
      this.active--;
    };
  }
}

export class RuntimeAdmission {
  private readonly http: Semaphore;
  private readonly browser: Semaphore;
  private readonly hosts = new Map<string, Semaphore>();

  constructor(
    maxHttpConcurrency = 16,
    maxBrowserConcurrency = 4,
    private readonly maxHostConcurrency = 4,
  ) {
    this.http = new Semaphore(maxHttpConcurrency);
    this.browser = new Semaphore(maxBrowserConcurrency);
  }

  private host(hostname: string) {
    let semaphore = this.hosts.get(hostname);
    if (!semaphore) {
      semaphore = new Semaphore(this.maxHostConcurrency);
      this.hosts.set(hostname, semaphore);
    }
    return semaphore;
  }

  private async acquire(
    global: Semaphore,
    hostname: string,
    signal: AbortSignal,
  ) {
    const host = this.host(hostname);
    let releaseHost: (() => void) | undefined;
    const cleanup = () => {
      releaseHost?.();
      if (host.idle && this.hosts.get(hostname) === host)
        this.hosts.delete(hostname);
    };
    try {
      releaseHost = await host.acquire(signal);
      const release = await global.acquire(signal);
      return () => {
        release();
        cleanup();
      };
    } catch (error) {
      cleanup();
      throw error;
    }
  }
  acquireHttp(hostname: string, signal: AbortSignal) {
    return this.acquire(this.http, hostname, signal);
  }
  acquireBrowser(hostname: string, signal: AbortSignal) {
    return this.acquire(this.browser, hostname, signal);
  }
}
