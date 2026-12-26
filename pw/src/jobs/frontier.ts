import { rankByBM25 } from "../content/bm25";
import { ObxError, positive } from "../runtime/deadline";
import type { ScrapeRequest } from "../runtime/request";
import type { ScrapeResult } from "../runtime/result";
import type { StateDatabase } from "../state/database";
import type { JobStatus, Receipts, Work } from "../state/receipts";
import type { MapRuntime } from "../discovery/sitemaps";

export interface JobOptions {
  runId?: string;
  concurrency?: number;
  runTimeoutMs?: number;
}

export function validateJobOptions(options: JobOptions) {
  if (options.concurrency !== undefined)
    positive(options.concurrency, "concurrency");
  if (options.runTimeoutMs !== undefined)
    positive(options.runTimeoutMs, "runTimeoutMs");
}
export interface JobHandle<T> extends AsyncIterable<T> {
  readonly runId: string;
  readonly runTimeoutMs?: number;
  readonly timedOut: boolean;
  ack(recordId: string): void;
  status(): JobStatus;
  cancel(): void;
}
export interface JobRuntime extends MapRuntime {
  state: StateDatabase;
  signal: AbortSignal;
  execute(
    request: ScrapeRequest,
    signal: AbortSignal,
    recordId: string,
  ): Promise<ScrapeResult>;
}

function host(work: Work) {
  return URL.parse(work.url)?.hostname.replace(/\.$/, "") ?? "";
}

function reserve<T>(
  store: Receipts<T>,
  limit: number,
  max: number | undefined,
  running: Map<string, number>,
  query?: string,
) {
  const { db, runId } = store;
  // Score outside the write lock. The ownership check fences stale workers on resume.
  const candidates = db
    .query<Work, [string, number]>(
      `SELECT seq,record_id,idx,url,depth,anchor FROM requests
    WHERE run_id=? AND state='pending' ORDER BY depth,seq LIMIT ?`,
    )
    .all(runId, query ? 2000 : Math.max(128, limit));
  if (!candidates.length) return [];
  if (query) {
    const scores = new Map(
      rankByBM25(
        query,
        candidates.map((row) => `${new URL(row.url).pathname} ${row.anchor}`),
      ).map((r) => [candidates[r.index].seq, r.score]),
    );
    candidates.sort(
      (a, b) =>
        a.depth - b.depth ||
        (scores.get(b.seq) ?? 0) - (scores.get(a.seq) ?? 0) ||
        a.seq - b.seq,
    );
  }
  // Within each depth, interleave hosts while retaining each host's ranked order.
  const counts = new Map(running);
  const priority = new Map<number, number>();
  for (const row of candidates) {
    const key = host(row),
      count = counts.get(key) ?? 0;
    priority.set(row.seq, count);
    counts.set(key, count + 1);
  }
  if (counts.size > 1)
    candidates.sort(
      (a, b) =>
        a.depth - b.depth || priority.get(a.seq)! - priority.get(b.seq)!,
    );
  return db
    .transaction(() => {
      store.assertOwner();
      // Batches already have a fixed input set; only crawls need a page cap.
      if (max !== undefined) {
        const { n } = db
          .query<{ n: number }, [string]>(
            "SELECT count(*) n FROM requests WHERE run_id=? AND state!='pending'",
          )
          .get(runId)!;
        limit = Math.max(0, Math.min(limit, max - n));
      }
      const rows = candidates.slice(0, limit);
      for (const row of rows)
        db.query(
          "UPDATE requests SET state='leased' WHERE seq=? AND state='pending'",
        ).run(row.seq);
      return rows;
    })
    .immediate();
}

interface Pool<T> extends JobOptions {
  ordered: boolean;
  max: number;
  query?: string;
  seed(signal: AbortSignal): Promise<void>;
  process(
    work: Work,
    signal: AbortSignal,
  ): Promise<{ item: T; discover?: () => void }>;
}

export function job<T extends { result: ScrapeResult }>(
  runtime: JobRuntime,
  store: Receipts<T>,
  pool: Pool<T>,
): JobHandle<T> {
  validateJobOptions(pool);
  const concurrency = positive(pool.concurrency ?? 16, "concurrency");
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, runtime.signal]);
  let started = false,
    done = false,
    timedOut = false;
  const timer =
    pool.runTimeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          if (!done) timedOut = true;
          cancel();
        }, pool.runTimeoutMs!);
  function end(status: JobStatus["status"]) {
    if (done) return;
    done = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    controller.abort();
    store.end(status);
  }
  function cancel() {
    end("cancelled");
  }
  signal.addEventListener("abort", cancel, { once: true });
  async function* iterate() {
    if (started) throw new ObxError("JOB_CONSUMED", "Job already consumed");
    started = true;
    if (done) return;
    let cursor = 0;
    const active = new Set<Promise<void>>();
    const running = new Map<string, number>();
    const ready: number[] = [];
    let failure: unknown;
    function launch(work: Work) {
      const key = host(work);
      running.set(key, (running.get(key) ?? 0) + 1);
      const task = pool
        .process(work, signal)
        .then(({ item, discover }) => {
          if (done) return;
          store.commit(work, item, item.result.state, discover ?? (() => {}));
          if (!pool.ordered) ready.push(work.seq);
        })
        .catch((error) => {
          failure = error;
        })
        .finally(() => {
          active.delete(task);
          const left = running.get(key)! - 1;
          if (left) running.set(key, left);
          else running.delete(key);
        });
      active.add(task);
    }
    try {
      if (!store.seeded) await pool.seed(signal);
      // Replay durable receipts before requesting any new work.
      while (!done) {
        const row = store.next(cursor, pool.ordered);
        if (!row) break;
        cursor = row.seq;
        yield row.item;
      }
      while (!done) {
        if (failure) throw failure;
        if (active.size < concurrency) {
          for (const work of reserve(
            store,
            concurrency - active.size,
            pool.ordered ? undefined : pool.max,
            running,
            pool.query,
          ))
            launch(work);
        }
        const seq = ready.shift();
        const row = pool.ordered
          ? store.next(cursor, true)
          : seq === undefined
            ? undefined
            : store.next(seq - 1, false);
        if (row) {
          cursor = row.seq;
          yield row.item;
        } else if (active.size) await Promise.race(active);
        else break;
      }
      end("completed");
    } catch (error) {
      if (!done) {
        end("failed");
        throw error;
      }
    } finally {
      cancel();
    }
  }
  return {
    runId: store.runId,
    runTimeoutMs: pool.runTimeoutMs,
    get timedOut() {
      return timedOut;
    },
    ack: (id) => store.ack(id),
    status: () => store.status(),
    cancel,
    [Symbol.asyncIterator]: iterate,
  };
}
