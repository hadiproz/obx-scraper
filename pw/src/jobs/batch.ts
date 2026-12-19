import { digest } from "../state/database";
import { Receipts } from "../state/receipts";
import type { ScrapeRequest } from "../runtime/request";
import type { ScrapeResult } from "../runtime/result";
import {
  job,
  validateJobOptions,
  type JobOptions,
  type JobRuntime,
} from "./frontier";
import { normalizeUrl } from "../discovery/links";

export interface BatchItemResult {
  recordId: string;
  index: number;
  result: ScrapeResult;
}

export function batch(
  runtime: JobRuntime,
  inputs: readonly (ScrapeRequest | string)[],
  options: JobOptions = {},
) {
  validateJobOptions(options);
  const requests = inputs.map((input) => ({
    onlyMainContent: false,
    probeMarkdownSiblings: false,
    ...(typeof input === "string" ? { url: input } : input),
  }));
  const hash = digest(
    requests.map(({ page, headers, ...request }) => [
      request,
      !!page,
      [...new Headers(headers)],
    ]),
  );
  const store = new Receipts<BatchItemResult>(
    runtime.state,
    options.runId ?? crypto.randomUUID(),
    "batch",
    JSON.stringify({ hash }),
  );
  return job(runtime, store, {
    ...options,
    ordered: true,
    max: requests.length,
    async seed() {
      store.seed(() =>
        requests.forEach(({ url }, i) =>
          store.enqueue(normalizeUrl(url) ?? "[invalid]", 0, "", i),
        ),
      );
    },
    async process(work, signal) {
      const index = work.idx!;
      const result = await runtime.execute(
        requests[index],
        signal,
        work.record_id,
      );
      return { item: { recordId: work.record_id, index, result } };
    },
  });
}
