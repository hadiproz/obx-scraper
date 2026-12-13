export class ObxError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ObxError";
  }
}

export function positive(value: number, name: string) {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 0x7fffffff)
    throw new ObxError(
      "INVALID_OPTION",
      `${name} must be a positive integer up to 2147483647`,
    );
  return value;
}

export class Deadline {
  private readonly end: number;
  private readonly abort: AbortSignal;

  constructor(timeoutMs = 30_000, parent?: AbortSignal) {
    this.end = performance.now() + positive(timeoutMs, "timeoutMs");
    const timer = AbortSignal.timeout(timeoutMs);
    this.abort = parent ? AbortSignal.any([timer, parent]) : timer;
  }

  remainingMs() {
    return this.abort.aborted
      ? 0
      : Math.max(0, Math.ceil(this.end - performance.now()));
  }

  signal() {
    return this.abort;
  }

  assertNotExpired() {
    if (!this.remainingMs())
      throw new ObxError("DEADLINE_EXCEEDED", "Operation deadline exceeded");
  }

  timeout() {
    this.assertNotExpired();
    return Math.max(1, this.remainingMs());
  }

  // Bound APIs without native signal support, including CDP evaluation and DNS.
  async run<T>(start: () => Promise<T>): Promise<T> {
    this.assertNotExpired();
    const { promise, reject } = Promise.withResolvers<never>();
    const expired = () =>
      reject(new ObxError("DEADLINE_EXCEEDED", "Operation deadline exceeded"));
    this.abort.addEventListener("abort", expired, { once: true });
    try {
      const result = await Promise.race([start(), promise]);
      this.assertNotExpired();
      return result;
    } finally {
      this.abort.removeEventListener("abort", expired);
    }
  }
}
