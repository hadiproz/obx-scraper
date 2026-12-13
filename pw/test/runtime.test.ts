import { afterAll, expect, test } from "bun:test";
import { createRuntime } from "../src";
import { fixtureServer } from "./fixture-server";

const site = fixtureServer();
const local = { allowPrivateNetwork: true };
afterAll(() => site.close());

test("static, invalid and oversized requests finish without spawning a browser", async () => {
  const runtime = createRuntime(local);
  try {
    const result = await runtime.scrape({ url: site.origin + "/static" });
    expect(result).toMatchObject({
      version: 1,
      ok: true,
      state: "ok",
      status: 200,
      acquisitionMode: "http-html",
      content: { text: "Complete & public café.", title: "Fixture & test" },
    });
    expect(result.source.transportBytes).toBe(
      new TextEncoder().encode(result.content.rawHtml).length,
    );
    const invalid = await runtime.scrape({
      url: "http://username:secret@localhost/",
    });
    expect(invalid.errors[0].code).toBe("INVALID_URL");
    expect(JSON.stringify(invalid)).not.toContain("secret");
    const large = await runtime.scrape({
      url: site.origin + "/large",
      maxBytes: 64,
    });
    expect(large.errors[0].code).toBe("BODY_TOO_LARGE");
    expect(runtime.stats().browserSpawns).toBe(0);
  } finally {
    await runtime.close();
  }
});

test("parallel SPA escalation and repeated calls share a single owned engine", async () => {
  const runtime = createRuntime(local);
  const scrape = () => runtime.scrape({ url: site.origin + "/spa" });
  try {
    const parallel = await Promise.all([scrape(), scrape()]);
    for (const result of [...parallel, await scrape()]) {
      expect(result).toMatchObject({
        state: "ok",
        acquisitionMode: "browser",
        content: { text: "Rendered /spa" },
        source: { transportBytes: null },
        warnings: ["thin-shell"],
      });
    }
    expect(runtime.stats()).toMatchObject({
      browserSpawns: 1,
      cdpConnections: 1,
      activeLeases: 0,
    });
    const limited = await runtime.scrape({
      url: site.origin + "/large",
      js: true,
      maxBytes: 256,
    });
    expect(limited).toMatchObject({
      ok: false,
      state: "partial",
      source: { truncated: true },
    });
  } finally {
    await runtime.close();
  }
  expect(runtime.stats().pid).toBeNull();
  expect((await scrape()).errors[0].code).toBe("RUNTIME_CLOSED");
});

test("global deadline covers HTTP, escalation and browser wait without replenishment", async () => {
  const runtime = createRuntime(local);
  try {
    const slow = await runtime.scrape({
      url: site.origin + "/slow",
      timeoutMs: 50,
    });
    expect(slow.errors[0].code).toBe("DEADLINE_EXCEEDED");
    await runtime.scrape({ url: site.origin + "/static", js: true });
    const result = await runtime.scrape({
      url: site.origin + "/delayed-spa",
      timeoutMs: 300,
    });
    expect(result.errors[0].code).toBe("DEADLINE_EXCEEDED");
    expect(result.warnings).toContain("thin-shell");
    expect(result.timingMs).toBeLessThan(450);
  } finally {
    await runtime.close();
  }
});

test("persistent challenge pages escalate once and retain failure evidence", async () => {
  const runtime = createRuntime(local);
  try {
    const challenge = await runtime.scrape({ url: site.origin + "/cf-always" });
    expect(challenge).toMatchObject({
      state: "failed",
      status: 403,
      acquisitionMode: "browser",
      warnings: ["cf-challenge"],
    });
    const gate = await runtime.scrape({ url: site.origin + "/bot" });
    expect(gate).toMatchObject({
      state: "failed",
      status: 200,
      acquisitionMode: "browser",
      warnings: ["bot-block"],
    });
    expect(gate.errors[0].code).toBe("BOT_BLOCKED");
    expect(runtime.stats().browserSpawns).toBe(1);
  } finally {
    await runtime.close();
  }
});

test("page leases expose post-action state and close idempotently", async () => {
  const runtime = createRuntime(local);
  try {
    const lease = await runtime.openPage({ url: site.origin + "/form" });
    expect(await lease.observe({ frameSelector: "#frame" })).toContain(
      "Child action",
    );
    expect((await lease.read()).text).toContain("Pending");
    const receipt = await lease.act({ kind: "click", selector: "#go" });
    expect(receipt.status).toBe("confirmed");
    expect((await lease.read()).text).toContain("Submitted");
    await lease.close();
    await lease.close();
    await expect(lease.read()).rejects.toMatchObject({ code: "LEASE_CLOSED" });
    const open = await runtime.openPage({ url: site.origin + "/static" });
    await runtime.close();
    await expect(open.read()).rejects.toThrow("closed");
    expect(runtime.stats().activeLeases).toBe(0);
  } finally {
    await runtime.close();
  }
});

test("explicit actions skip HTTP, stop after failure and keep receipts free of filled values", async () => {
  const runtime = createRuntime(local);
  try {
    const result = await runtime.scrape({
      url: site.origin + "/form",
      actions: [
        { kind: "fill", selector: "#q", value: "private query" },
        { kind: "press", selector: "#q", key: "Tab" },
        { kind: "selectOption", selector: "#s", value: "b" },
        { kind: "hover", selector: "#go" },
        { kind: "wait", ms: 5 },
        {
          kind: "evaluate",
          expression: 'document.querySelector("output").textContent="Updated"',
        },
        { kind: "click", selector: "#missing", timeoutMs: 100 },
        { kind: "click", selector: "#go" },
      ],
    });
    expect(result.state).toBe("partial");
    expect(result.actions).toHaveLength(7);
    expect(result.actions.at(-1)?.status).toBe("failed");
    expect(JSON.stringify(result.actions)).not.toContain("private query");
    expect(result.content.text).toContain("Updated");
    const scroll = await runtime.scrape({
      url: site.origin + "/static",
      maxScrollSteps: 1,
    });
    expect(scroll.actions[0]).toMatchObject({
      kind: "scroll",
      status: "confirmed",
    });
  } finally {
    await runtime.close();
  }
});
