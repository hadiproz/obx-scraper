import { test, expect } from "bun:test";
import { existsSync, statSync, rmSync } from "node:fs";
import type { Page } from "playwright-core";
import { createRuntime, StateDatabase } from "../src";
import { fixtureServer } from "./fixture-server";
import { lookupHint, saveHint } from "../src/state/hints";
import { fingerprint } from "../src/targets/fingerprint";
import { executeAction } from "../src/engine/actions";
import { startAction } from "../src/state/receipts";
import { cacheKey } from "../src/state/cache";

test("lazy private WAL database, durable uncertain and interrupted tickets", async () => {
  const dir = `${Bun.env.TMPDIR || "/tmp"}/obx-${crypto.randomUUID()}`;
  const path = dir + "/state.sqlite";
  let state = new StateDatabase(path);
  let calls = 0;
  const page = {
    locator: () => ({
      waitFor: async () => {},
      click: async () => {
        calls++;
        throw Error("lost response");
      },
    }),
  } as unknown as Page;
  const click = () =>
    executeAction(page, { kind: "click", selector: "#buy" }, undefined, {
      state,
      ticketId: "once",
    });
  try {
    expect(existsSync(path)).toBe(false);
    for (const [key, value] of Object.entries({
      journal_mode: "wal",
      synchronous: 2,
      foreign_keys: 1,
      busy_timeout: 5000,
      cache_size: -2048,
      user_version: 3,
    })) {
      expect(Object.values(state.db.query(`PRAGMA ${key}`).get()!)[0]).toBe(
        value,
      );
    }
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect((await click()).error).toBe("ACTION_UNCERTAIN");
    startAction(state, "interrupted", "click");
    state.db.run("DROP INDEX requests_ordered; PRAGMA user_version=2;");
    state.close();
    state = new StateDatabase(path);
    const plan = JSON.stringify(
      state.db
        .query(
          "EXPLAIN QUERY PLAN SELECT seq,result FROM requests WHERE run_id=? AND seq>? AND state!='acknowledged' ORDER BY seq LIMIT 1",
        )
        .all("job", 0),
    );
    expect(plan).toContain("requests_ordered");
    expect(plan).not.toContain("TEMP B-TREE");
    expect(
      state.db
        .query("SELECT state FROM action_tickets WHERE ticket_id='once'")
        .get(),
    ).toEqual({ state: "ACTION_UNCERTAIN" });
    expect(() => startAction(state, "interrupted", "click")).toThrow();
    expect((await click()).error).toBe("ACTION_UNCERTAIN");
    expect(calls).toBe(1);
  } finally {
    state.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verified hints expire, partition identities, evict oldest and discard sensitive fields", () => {
  const state = new StateDatabase(":memory:");
  const key = {
    origin: "https://example.org",
    routeKey: "/form",
    identityKey: "private-owner",
    actionKind: "fill",
  };
  const fp = {
    ...fingerprint({
      tag: "input",
      id: "sensitive",
      role: "",
      testId: "",
      name: "",
      ariaLabel: "private label",
      label: "",
      text: "",
      context: "",
    }),
    value: "secret-password",
    cookie: "secret-cookie",
  };
  try {
    saveHint(state, key, fp, 0);
    expect(
      lookupHint(state, { ...key, identityKey: "other" }, 1),
    ).toBeUndefined();
    expect(lookupHint(state, key, 1)?.tag).toBe("input");
    expect(lookupHint(state, key, 30 * 86400000)).toBeUndefined();
    expect(
      JSON.stringify(state.db.query("SELECT * FROM hints").get()),
    ).not.toMatch(/private|secret|sensitive/);
    for (let i = 1; i <= 1000; i++)
      saveHint(state, { ...key, routeKey: String(i) }, fp, i + 1);
    expect(lookupHint(state, key, 2000)).toBeUndefined();
    expect(state.db.query("SELECT count(*) n FROM hints").get()).toEqual({
      n: 1000,
    });
  } finally {
    state.close();
  }
});

test("strict healing, child gating and invalidation of observed recipes", async () => {
  const site = fixtureServer();
  const runtime = createRuntime({
    allowPrivateNetwork: true,
    identityKey: "owner",
    statePath: ":memory:",
  });
  try {
    const page = await runtime.openPage({ url: site.origin + "/form" });
    const child = await page.observe({
      frameSelector: "#frame",
      recipes: true,
    });
    expect(
      (await page.act({ kind: "click", recipe: child.recipes[0] })).error,
    ).toBe("CHILD_FRAME_ACTION_UNSUPPORTED");
    const observed = await page.observe({ recipes: true });
    const recipe = observed.recipes.find((r) => r.name === "Submit form")!;
    expect(recipe.role).toBe("button");
    await page.act({
      kind: "evaluate",
      expression: `new Promise(resolve=>{const frame=document.querySelector('#frame');frame.onload=()=>resolve(true);frame.src='/child?new'})`,
    });
    expect(
      (await page.observe({ frameSelector: "#frame", recipes: true })).epoch,
    ).not.toBe(child.epoch);
    expect((await page.act({ kind: "click", recipe })).status).toBe(
      "confirmed",
    );
    expect(
      (await page.act({ kind: "fill", label: "Search query", value: "secret" }))
        .status,
    ).toBe("confirmed");
    const click = () =>
      page.act({ kind: "click", selector: "#go", timeoutMs: 1000 });
    expect((await click()).status).toBe("confirmed");
    const evaluate = (expression: string) =>
      page.act({ kind: "evaluate", expression });
    await evaluate(
      `document.querySelector('#go').id='redesigned';document.querySelector('output').textContent='Reset'`,
    );
    expect((await click()).status).toBe("confirmed");
    expect((await page.read()).text).toContain("Submitted");
    await evaluate(
      `document.body.appendChild(document.querySelector('button').cloneNode(true))`,
    );
    expect((await click()).error).toBe("TARGET_MISS");
    await evaluate(`history.pushState({},'', '/changed')`);
    expect((await page.observe({ recipes: true })).epoch).not.toBe(
      observed.epoch,
    );
    expect((await page.act({ kind: "click", recipe })).error).toBe(
      "STALE_TARGET",
    );
  } finally {
    await runtime.close();
    site.close();
  }
});

test("freshness cache reuses only complete matching results", async () => {
  const site = fixtureServer();
  const runtime = createRuntime({
    allowPrivateNetwork: true,
    statePath: ":memory:",
  });
  try {
    const get = (path: string, onlyMainContent = false) =>
      runtime.scrape({
        url: site.origin + path,
        maxAgeMs: 10000,
        onlyMainContent,
      });
    expect((await get("/static")).state).toBe("ok");
    await get("/static#fragment");
    expect(site.hits).toHaveLength(1);
    await get("/static", true);
    await get("/missing");
    await get("/missing");
    expect(site.hits).toHaveLength(4);
  } finally {
    await runtime.close();
    site.close();
  }
});

test("cache keys normalize launch defaults and separate stealth and explicit seeds", () => {
  const request = { url: "https://example.org/", js: true, maxAgeMs: 60000 };
  const key = cacheKey(request, {});
  expect(key).toBeDefined();
  expect(cacheKey(request, { platform: "windows", stealth: true })).toBe(key);
  expect(cacheKey(request, { platform: "windows", stealth: false })).not.toBe(
    key,
  );
  const zero = cacheKey(request, { fingerprintSeed: 0 });
  expect(zero).not.toBe(key);
  expect(zero).toBe(cacheKey(request, { fingerprintSeed: "0" }));
  expect(zero).not.toBe(cacheKey(request, { fingerprintSeed: 1 }));
});

test("shared SQLite cache keeps Windows and Android layouts separate across runtimes", async () => {
  const dir = `${Bun.env.TMPDIR || "/tmp"}/obx-${crypto.randomUUID()}`;
  let hits = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname === "/") hits++;
      return new Response(
        `<!doctype html><meta name="viewport" content="width=device-width">
        <main><p>This page reports the available layout width for the current browser. The returned content should always match the requested device profile.</p></main>
        <script>document.querySelector('p').append(' Width: ' + innerWidth)</script>`,
        { headers: { "content-type": "text/html" } },
      );
    },
  });
  const config = {
    statePath: dir + "/state.sqlite",
    allowPrivateNetwork: true,
  };
  const request = {
    url: server.url.href,
    js: true,
    maxAgeMs: 60000,
    warmup: false,
    format: "text",
  } as const;
  const windows = createRuntime({ ...config, platform: "windows" });
  const android = createRuntime({ ...config, platform: "android" });
  try {
    expect((await windows.scrape(request)).content.payload).toContain(
      "Width: 1280",
    );
    expect((await android.scrape(request)).content.payload).toContain(
      "Width: 412",
    );
    expect(hits).toBe(2);
    expect((await android.scrape(request)).content.payload).toContain(
      "Width: 412",
    );
    expect(hits).toBe(2);
  } finally {
    await Promise.all([windows.close(), android.close()]);
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);

test("StateDatabase auto-prunes expired runs, cache, and tickets while keeping active runs", () => {
  const state = new StateDatabase(":memory:");
  try {
    const now = Date.now();
    const oldBatch = now - 2 * 86_400_000;
    const oldCrawl = now - 10 * 86_400_000;
    const pruneAt = now + 8 * 86_400_000;
    const db = state.db;
    db.query(
      "INSERT INTO runs VALUES ('b-old','batch','{}','completed',?,?,'o',1)",
    ).run(oldBatch, oldBatch);
    db.query(
      "INSERT INTO requests(run_id,record_id,dedup,url,depth,anchor,state) VALUES ('b-old','rec-1','d1','https://a.test/',0,'','acknowledged')",
    ).run();
    db.query(
      "INSERT INTO runs VALUES ('c-old','crawl','{}','completed',?,?,'o',1)",
    ).run(oldCrawl, oldCrawl);
    db.query(
      "INSERT INTO runs VALUES ('c-live','crawl','{}','running',?,?,'o',1)",
    ).run(pruneAt - 3_600_000, pruneAt - 3_600_000);
    db.query(
      "INSERT INTO requests(run_id,record_id,dedup,url,depth,anchor,state) VALUES ('c-live','live-rec','live','https://a.test/',0,'','leased')",
    ).run();
    db.query(
      "INSERT INTO action_tickets VALUES ('live-rec/0','click',?,'started')",
    ).run(pruneAt - 8 * 86_400_000);
    db.query(
      "INSERT INTO runs VALUES ('c-abandoned','crawl','{}','running',?,?,'o',1)",
    ).run(pruneAt - 2 * 86_400_000, pruneAt - 2 * 86_400_000);
    db.query("INSERT INTO cache VALUES ('k-old',?,?)").run(
      oldCrawl,
      new Uint8Array([1]),
    );
    db.query("INSERT INTO cache VALUES ('k-fresh',?,?)").run(
      pruneAt,
      new Uint8Array([2]),
    );
    db.query(
      "INSERT INTO action_tickets VALUES ('t-old','click',?,'confirmed')",
    ).run(oldCrawl);
    const pruned = state.prune(pruneAt);
    expect(pruned.runs).toBe(3);
    expect(pruned.cache).toBe(1);
    expect(pruned.tickets).toBe(1);
    expect(db.query("SELECT run_id FROM runs").all()).toEqual([
      { run_id: "c-live" },
    ]);
    expect(db.query("SELECT record_id FROM requests").all()).toEqual([
      { record_id: "live-rec" },
    ]);
    expect(db.query("SELECT ticket_id FROM action_tickets").all()).toEqual([
      { ticket_id: "live-rec/0" },
    ]);
    expect(db.query("SELECT key FROM cache").all()).toEqual([
      { key: "k-fresh" },
    ]);
  } finally {
    state.close();
  }
});

test("StateDatabase throttles periodic maintenance on a long-lived handle", () => {
  const state = new StateDatabase(":memory:");
  try {
    const now = Date.now();
    const db = state.db;
    state.prune(now);
    db.query(
      "INSERT INTO runs VALUES ('periodic-old','crawl','{}','completed',?,?,'o',1)",
    ).run(now - 10 * 86_400_000, now - 10 * 86_400_000);
    state.maybePrune(now + 999, 1000);
    expect(
      db.query("SELECT 1 FROM runs WHERE run_id='periodic-old'").get(),
    ).toBeTruthy();
    state.maybePrune(now + 1000, 1000);
    expect(
      db.query("SELECT 1 FROM runs WHERE run_id='periodic-old'").get(),
    ).toBeFalsy();
  } finally {
    state.close();
  }
});
