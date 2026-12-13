import type { BatchItemResult, CrawlItemResult, JobHandle } from "@obx/core";
import { join } from "node:path";
import { jobExit } from "./exit";
import { pageData, present, stringify, type Presentation } from "./present";

export async function collect(
  job: JobHandle<BatchItemResult | CrawlItemResult>,
  flags: Presentation,
) {
  const items = [];
  for await (const item of job) {
    const page = {
      ...pageData(item.result),
      recordId: item.recordId,
      ...("index" in item ? { index: item.index } : { depth: item.depth }),
    };
    if (flags["out-dir"])
      await Bun.write(
        join(flags["out-dir"], `${item.recordId}.json`),
        stringify(page),
        { createPath: true },
      );
    items.push(page);
    if ("index" in item) job.ack(item.recordId);
  }
  const status = job.status();
  const exit = jobExit(
    items.map((item) => item.state),
    status.status === "completed",
  );
  return {
    data: { runId: job.runId, status, items },
    text: await present(
      items
        .map((item) => `${item.url}\n${stringify(item.content ?? item.errors)}`)
        .join("\n\n"),
      flags,
    ),
    exit,
    error: exit
      ? {
          code:
            status.status === "cancelled" ? "RUN_TIMEOUT" : "JOB_INCOMPLETE",
          message: `Run ${job.runId} did not fully succeed`,
        }
      : undefined,
  };
}
