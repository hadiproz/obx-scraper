import { afterAll, expect, test } from "bun:test";
import { chromium, type Page } from "playwright-core";
import { resolveBinary } from "../src/engine/binary";
import { startObscura } from "../src/engine/process";
import { createConnection } from "../src/engine/connection";
import { executeAction } from "../src/engine/actions";
import { capture } from "../src/engine/capture";
import {
  ariaSnapshot,
  byLabel,
  byRole,
  clickRole,
  fillRole,
  fillLabel,
  createRuntime,
  Deadline,
} from "../src";
import { fixtureServer } from "./fixture-server";

const site = fixtureServer();
afterAll(() => site.close());
const local = { allowPrivateNetwork: true };

test("binary resolution respects explicit overrides and suggests setup when absent", () => {
  const binary = resolveBinary({});
  expect(binary).toEndWith("/.bin/obscura");
  expect(resolveBinary({ OBX_BIN_DIR: binary.slice(0, -8) })).toBe(binary);
  expect(resolveBinary({ OBSCURA_BIN: binary, OBX_BIN_DIR: "/missing" })).toBe(
    binary,
  );
  expect(() => resolveBinary({ OBSCURA_BIN: "/missing-obscura" })).toThrow(
    "bun run setup",
  );
});

test("serve accepts platform and storage, receives the seed via environment, and reaps its PID", async () => {
  const storageDir = `${Bun.env.TMPDIR || "/tmp"}/obx-test-${crypto.randomUUID()}`;
  const server = await startObscura({
    platform: "linux",
    storageDir,
    fingerprintSeed: 42,
  });
  try {
    expect((await fetch(server.endpoint + "/json/version")).ok).toBe(true);
    if (process.platform === "linux") {
      const args = await Bun.file(`/proc/${server.pid}/cmdline`).text();
      expect(args).toContain("--platform\0linux");
      expect(args).toContain(`--storage-dir\0${storageDir}`);
      expect(args).not.toContain("--fingerprint-seed");
      const env = await Bun.file(`/proc/${server.pid}/environ`).text();
      expect(env.split("\0").includes("OBSCURA_FINGERPRINT_SEED=42")).toBe(
        true,
      );
    }
    // A busy port must never be mistaken for our own ready server.
    await expect(
      startObscura({ port: server.port }, new Deadline(1500)),
    ).rejects.toThrow("startup failed");
    expect((await fetch(server.endpoint + "/json/version")).ok).toBe(true);
  } finally {
    await server.stop();
    await Bun.$`rm -rf ${storageDir}`;
  }
  expect(() => process.kill(server.pid, 0)).toThrow();
});

test("stealth defaults to the windows platform and --no-stealth omits both flags", async () => {
  if (process.platform !== "linux") return;
  const stealth = await startObscura({});
  try {
    const args = await Bun.file(`/proc/${stealth.pid}/cmdline`).text();
    expect(args).toContain("--stealth");
    expect(args).toContain("--platform\0windows");
  } finally {
    await stealth.stop();
  }
  const plain = await startObscura({ stealth: false });
  try {
    const args = await Bun.file(`/proc/${plain.pid}/cmdline`).text();
    expect(args).not.toContain("--stealth");
    expect(args).not.toContain("--platform");
  } finally {
    await plain.stop();
  }
  const idName = `obx-test-id-${crypto.randomUUID().slice(0, 8)}`;
  const bin = resolveBinary();
  await Bun.$`${bin} identity add ${idName} --stealth --platform macos`.quiet();
  try {
    const withId = await startObscura({ identity: idName });
    try {
      const args = await Bun.file(`/proc/${withId.pid}/cmdline`).text();
      expect(args).toContain("--stealth");
      expect(args).toContain(`--identity\0${idName}`);
      expect(args).not.toContain("--platform\0windows");
    } finally {
      await withId.stop();
    }
    const overrideId = await startObscura({
      identity: idName,
      platform: "linux",
    });
    try {
      const args = await Bun.file(`/proc/${overrideId.pid}/cmdline`).text();
      expect(args).toContain(`--identity\0${idName}`);
      expect(args).toContain("--platform\0linux");
    } finally {
      await overrideId.stop();
    }
  } finally {
    await Bun.$`${bin} identity remove ${idName}`.quiet().nothrow();
  }
}, 20000);

test("concurrent and sequential pages share one CDP connection, idle cleanup waits for release", async () => {
  const pool = createConnection({ ...local, idleTimeoutMs: 75 });
  try {
    const pages = await Promise.all(
      Array.from({ length: 3 }, () => pool.acquire(new Deadline())),
    );
    expect(new Set(pages.map((p) => p.page)).size).toBe(3);
    await Promise.all(pages.map((p) => p.release()));
    const last = await pool.acquire(new Deadline());
    await Bun.sleep(100);
    expect(pool.stats()).toMatchObject({
      browserSpawns: 1,
      cdpConnections: 1,
      activeLeases: 1,
    });
    expect(last.page.isClosed()).toBe(false);
    await last.release();
    const limit = new Deadline(1500);
    while (pool.stats().pid) {
      limit.assertNotExpired();
      await Bun.sleep(20);
    }
    const next = await pool.acquire(new Deadline());
    expect(pool.stats().browserSpawns).toBe(2);
    await next.release();
  } finally {
    await pool.close();
  }
});

test("owned browser crashes invalidate stats and concurrent acquires share one replacement", async () => {
  const pool = createConnection(local);
  try {
    const first = await pool.acquire(new Deadline());
    const firstPid = pool.stats().pid!;
    await first.release();
    process.kill(firstPid, "SIGKILL");
    const limit = new Deadline(3000);
    while (pool.stats().pid !== null) {
      limit.assertNotExpired();
      await Bun.sleep(10);
    }
    const replacements = await Promise.all(
      Array.from({ length: 4 }, () => pool.acquire(new Deadline(10_000))),
    );
    await Promise.all(
      replacements.map(async ({ page }) => {
        await page.goto(site.origin + "/spa");
        expect(await page.locator("main").textContent()).toBe("Rendered /spa");
      }),
    );
    expect(pool.stats()).toMatchObject({ browserSpawns: 2, cdpConnections: 2 });
    expect(pool.stats().pid).not.toBe(firstPid);
    await Promise.all(replacements.map(({ release }) => release()));
  } finally {
    await pool.close();
  }
});

test("borrowed browser and page survive runtime close and keep caller routes", async () => {
  const server = await startObscura(local);
  const browser = await chromium.connectOverCDP(server.endpoint);
  try {
    const page = await browser.contexts()[0].newPage();
    let hits = 0;
    await page.route("**/static", (route) => {
      hits++;
      return route.fallback();
    });
    const runtime = createRuntime({ ...local, browser, blockTrackers: true });
    try {
      const borrowed = await runtime.openPage({
        url: site.origin + "/static",
        page,
      });
      await expect(
        runtime.openPage({ url: site.origin + "/form", page }),
      ).rejects.toMatchObject({ code: "PAGE_BUSY" });
      await borrowed.close();
      await runtime.openPage({ url: site.origin + "/form" });
      expect(runtime.stats().browserSpawns).toBe(0);
    } finally {
      await runtime.close();
    }
    expect(hits).toBe(1);
    expect(browser.isConnected()).toBe(true);
    expect(page.isClosed()).toBe(false);
    expect(browser.contexts()[0].pages()).toHaveLength(1);
  } finally {
    await browser.close();
    await server.stop();
  }
});

test("native role and label actions, scoped main and child snapshots, child dispatch gate", async () => {
  const pool = createConnection(local);
  try {
    const { page } = await pool.acquire(new Deadline());
    await page.goto(site.origin + "/form");
    const before = await capture(page);
    expect(await ariaSnapshot(page)).toContain("Submit form");
    expect(
      await ariaSnapshot(page, { frameSelector: "#frame", timeout: 2000 }),
    ).toContain("Child action");
    await expect(
      clickRole(page, "button", "Child action", { frameSelector: "#frame" }),
    ).rejects.toMatchObject({ code: "CHILD_FRAME_ACTION_UNSUPPORTED" });
    expect((await capture(page)).rawHtml).toBe(before.rawHtml);
    await fillLabel(page, "Search query", "one");
    expect(await byRole(page, "textbox", "Search query").inputValue()).toBe(
      "one",
    );
    await fillRole(page, "textbox", "Search query", "two");
    expect(await byLabel(page, "Search query").inputValue()).toBe("two");
    await clickRole(page, "button", "Submit form");
    expect(await ariaSnapshot(page, { scope: "output" })).toContain(
      "Submitted",
    );
    await page.goto(site.origin + "/large");
    const small = await capture(page, { maxBytes: 301 });
    expect(small.truncated).toBe(true);
    expect(small.bytes).toBe(new TextEncoder().encode(small.rawHtml).length);
    expect(small.bytes).toBeLessThanOrEqual(301);
    expect(small.rawHtml).not.toContain("�");
    expect((await capture(page, { maxNodes: 3 })).text).toBe("");
  } finally {
    await pool.close();
  }
});

test("ambiguous mutation reports uncertainty once and redacts driver details", async () => {
  let calls = 0;
  const page = {
    locator: () => ({
      waitFor: async () => {},
      fill: async () => {
        calls++;
        throw new Error("driver lost response after filling sensitive-text");
      },
    }),
  } as unknown as Page;
  const receipt = await executeAction(page, {
    kind: "fill",
    selector: "#q",
    value: "sensitive-text",
  });
  expect(calls).toBe(1);
  expect(receipt).toMatchObject({
    kind: "fill",
    status: "uncertain",
    error: "ACTION_UNCERTAIN",
  });
  expect(JSON.stringify(receipt)).not.toContain("sensitive-text");
});

test("ambiguous click receipt records one dispatch", async () => {
  let calls = 0;
  const page = {
    locator: () => ({
      waitFor: async () => {},
      click: async () => {
        calls++;
        throw new Error("driver lost response after dispatch");
      },
    }),
  } as unknown as Page;
  const receipt = await executeAction(page, {
    kind: "click",
    selector: "#button",
  });
  expect(calls).toBe(1);
  expect(receipt.status).toBe("uncertain");
  expect(receipt.error).toBe("ACTION_UNCERTAIN");
});
