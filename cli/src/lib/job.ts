import type {
  BatchItemResult,
  CrawlItemResult,
  JobHandle,
  ScrapeResult,
} from "@obx/core";
import { join } from "node:path";
import { jobExit } from "./exit";
import { eventSink, failure, type Output } from "./out";
import { pageData, present, stringify, type Presentation } from "./present";

export async function collect(
  job: JobHandle<BatchItemResult | CrawlItemResult>,
  flags: Presentation,
): Promise<Output> {
  const items = [];
  const states: ScrapeResult["state"][] = [];
  const recordIds: string[] = [];
  const sink = flags.ndjson ? await eventSink(flags.out) : undefined;
  let complete = false;
  try {
    for await (const item of job) {
      const page = {
        ...pageData(item.result),
        recordId: item.recordId,
        ...("index" in item ? { index: item.index } : { depth: item.depth }),
      };
      const file = flags["out-dir"]
        ? join(flags["out-dir"], `${item.recordId}.json`)
        : undefined;
      if (file) await Bun.write(file, stringify(page), { createPath: true });
      const projected = file
        ? {
            ...("index" in item
              ? { index: item.index }
              : { depth: item.depth }),
            url: page.url,
            state: page.state,
            recordId: item.recordId,
            file,
            title: page.title || undefined,
            errors: page.errors.length ? page.errors : undefined,
          }
        : page;
      states.push(page.state);
      if (sink) {
        await sink.write({ type: "item", runId: job.runId, ...projected });
        if ("index" in item) {
          if (flags.out) recordIds.push(item.recordId);
          else job.ack(item.recordId);
        }
      } else {
        items.push(projected);
        if ("index" in item) recordIds.push(item.recordId);
      }
    }
    const status = job.status();
    const exit = jobExit(states, status.status === "completed");
    const flagTimeout = flags["run-timeout"]
      ? Number(flags["run-timeout"])
      : undefined;
    const timeoutMs =
      typeof job.runTimeoutMs === "number" &&
      Number.isFinite(job.runTimeoutMs) &&
      job.runTimeoutMs > 0
        ? job.runTimeoutMs
        : flagTimeout !== undefined &&
            Number.isFinite(flagTimeout) &&
            flagTimeout > 0
          ? flagTimeout
          : undefined;
    const error = exit
      ? {
          code: job.timedOut
            ? "RUN_TIMEOUT"
            : status.status === "cancelled"
              ? "JOB_CANCELLED"
              : "JOB_INCOMPLETE",
          message: job.timedOut
            ? timeoutMs !== undefined
              ? `Run ${job.runId} timed out after ${timeoutMs}ms`
              : `Run ${job.runId} timed out`
            : status.status === "cancelled"
              ? `Run ${job.runId} was cancelled`
              : `Run ${job.runId} did not fully succeed`,
        }
      : undefined;
    if (sink) {
      await sink.write({
        type: "summary",
        ok: exit === 0,
        runId: job.runId,
        status,
        exit,
        error,
      });
      complete = true;
      return { data: null, exit, streamed: true };
    }
    const data = {
      runId: job.runId,
      status,
      ...(flags["out-dir"] ? { outDir: flags["out-dir"] } : {}),
      items,
    };
    return {
      data,
      out: flags.out,
      text: await present(
        flags["out-dir"]
          ? stringify(data)
          : items
              .map(
                (item) =>
                  `${item.url}\n${stringify("content" in item ? item.content : item.errors)}`,
              )
              .join("\n\n"),
        flags["out-dir"] ? { ...flags, "max-chars": "0" } : flags,
      ),
      exit,
      error,
      ...(recordIds.length
        ? {
            onDelivered: () => {
              for (const id of recordIds) job.ack(id);
            },
          }
        : {}),
    };
  } catch (error) {
    job.cancel();
    if (!sink) throw error;
    const output = failure(error);
    await sink.write({
      type: "summary",
      ok: false,
      runId: job.runId,
      status: job.status(),
      exit: output.exit,
      error: output.error,
    });
    complete = true;
    return { ...output, streamed: true };
  } finally {
    if (sink) {
      await sink.close(complete);
      if (complete) for (const id of recordIds) job.ack(id);
    }
  }
}
