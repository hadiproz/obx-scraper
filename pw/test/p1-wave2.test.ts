import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BrowseSession, stopAllSessions } from "../src";

const tempDir = mkdtempSync(join(tmpdir(), "obx-p1-wave2-"));
const obxBin = resolve(import.meta.dir, "../../bin/obx");

let pageVersion = 1;

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === "/scroll-input") {
      return new Response(
        `<!doctype html>
        <html>
          <head>
            <title>Scroll & Input</title>
            <style>
              body { margin: 0; }
              #box { width: 200px; height: 150px; overflow: auto; border: 1px solid #333; }
              #inner { width: 900px; height: 900px; padding: 12px; }
              #tall { height: 2400px; }
            </style>
          </head>
          <body>
            <div id="box"><div id="inner">Scrollable container content</div></div>
            <label for="name">Name</label>
            <input id="name" type="text" />
            <label for="agree">Agree</label>
            <input id="agree" type="checkbox" />
            <label for="plan">Plan</label>
            <select id="plan">
              <option value="p1">Starter Plan</option>
              <option value="p2">Enterprise Plan</option>
            </select>
            <div id="tall"></div>
          </body>
        </html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      );
    }
    if (pathname === "/h1") {
      return new Response(
        `<!doctype html><html><head><title>History One</title></head><body><main><h1>History One</h1></main></body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      );
    }
    if (pathname === "/h2") {
      return new Response(
        `<!doctype html><html><head><title>History Two</title></head><body><main><h1>History Two</h1></main></body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      );
    }
    if (pathname === "/extract") {
      const price = pageVersion === 1 ? "$19" : "$29";
      return new Response(
        `<!doctype html>
        <html>
          <head><title>Extract Parity</title></head>
          <body>
            <nav>Global navigation sidebar links that should be excluded when scoped.</nav>
            <main>
              <h1>Widget Pro</h1>
              <section id="specs">
                <h2>Specifications</h2>
                <p>Precision machined aluminum housing with weatherproof seals and long-life battery pack.</p>
                <span class="price">${price}</span>
              </section>
              <footer>Footer noise outside specs.</footer>
            </main>
          </body>
        </html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      );
    }
    return new Response("Not found", { status: 404 });
  },
});

const base = `http://127.0.0.1:${server.port}`;

async function runCli(args: string[]) {
  const proc = Bun.spawn([obxBin, ...args], {
    env: { ...Bun.env, OBX_SESSION_DIR: tempDir },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { out, err, exit };
}

afterAll(async () => {
  await stopAllSessions(tempDir);
  server.stop(true);
  rmSync(tempDir, { recursive: true, force: true });
});

test("P1.3: verified 4-direction scroll + target, type, check/uncheck, select --by-label, and --read-only guards", async () => {
  const session = new BrowseSession({
    allowPrivateNetwork: true,
    statePath: ":memory:",
  });
  try {
    await session.open(base + "/scroll-input");

    // 1. Verified scrolling on target container (down, up, right, left).
    const down = await session.scroll("down", 200, { target: "#box" });
    expect(down.ok).toBe(true);
    expect(down.moved).toBe(true);
    expect(down.deltaY).toBeGreaterThan(0);

    const up = await session.scroll("up", 500, { target: "#box" });
    expect(up.deltaY).toBeLessThan(0);
    expect(up.atBoundary).toBe(true);

    const right = await session.scroll("right", 200, { target: "#box" });
    expect(right.moved).toBe(true);
    expect(right.deltaX).toBeGreaterThan(0);

    const left = await session.scroll("left", 500, { target: "#box" });
    expect(left.deltaX).toBeLessThan(0);
    expect(left.atBoundary).toBe(true);

    // 2. type (pressSequentially), check/uncheck with before/after, select by label.
    const typed = await session.type("#name", "Ada", { delay: 5 });
    expect(typed.length).toBe(3);
    expect(
      (await session.eval("document.getElementById('name').value")).value,
    ).toBe("Ada");

    const c1 = await session.check("#agree");
    expect(c1).toMatchObject({ before: false, after: true, changed: true });
    const c2 = await session.check("#agree");
    expect(c2).toMatchObject({ before: true, after: true, changed: false });
    const u1 = await session.uncheck("#agree");
    expect(u1).toMatchObject({ before: true, after: false, changed: true });

    await session.select("#plan", "Enterprise Plan", { byLabel: true });
    expect(
      (await session.eval("document.getElementById('plan').value")).value,
    ).toBe("p2");

    // 3. --read-only rejects type, check, uncheck in act() up front with READ_ONLY.
    for (const step of [
      { kind: "type" as const, target: "#name", text: "x" },
      { kind: "check" as const, target: "#agree" },
      { kind: "uncheck" as const, target: "#agree" },
    ]) {
      await expect(
        session.act([step], { readOnly: true }),
      ).rejects.toMatchObject({
        code: "READ_ONLY",
      });
    }
  } finally {
    await session.close();
  }
}, 20000);

test("P1.5: stable tab IDs survive earlier tab closure and history back/forward/reload handle no-history safely", async () => {
  const session = new BrowseSession({
    allowPrivateNetwork: true,
    statePath: ":memory:",
  });
  try {
    await session.open(base + "/h1");
    // No back/forward history yet -> typed no-op (no throw).
    const noBack = await session.back();
    expect(noBack.navigated).toBe(false);
    expect(noBack.url).toContain("/h1");

    // Navigate to /h2, then back -> /h1, forward -> /h2, reload -> /h2.
    await session.open(base + "/h2");
    const wentBack = await session.back();
    expect(wentBack.navigated).toBe(true);
    expect(wentBack.url).toContain("/h1");

    const wentFwd = await session.forward();
    expect(wentFwd.navigated).toBe(true);
    expect(wentFwd.url).toContain("/h2");

    const noFwd = await session.forward();
    expect(noFwd.navigated).toBe(false);

    const reloaded = await session.reload();
    expect(reloaded.navigated).toBe(true);
    expect(reloaded.url).toContain("/h2");

    // Stable tab IDs: t1, t2, t3 -> close t1 -> t2 and t3 keep their IDs!
    const t2 = await session.tabsNew(base + "/h1");
    const t3 = await session.tabsNew(base + "/h2");
    expect(t2.id).toBe("t2");
    expect(t3.id).toBe("t3");

    await session.tabsClose("t1");
    const listed = await session.tabsList();
    expect(listed.tabs.map((t) => t.id)).toEqual(["t2", "t3"]);

    const switched = await session.tabsSwitch("t2");
    expect(switched.id).toBe("t2");
    expect(switched.url).toContain("/h1");
  } finally {
    await session.close();
  }
}, 20000);

test("P1.6: extraction parity with --content-selector on get and browse read + --schema, --save-baseline, and --diff", async () => {
  pageVersion = 1;
  const getScoped = await runCli([
    "get",
    base + "/extract",
    "--content-selector",
    "#specs",
    "--allow-private-network",
    "--json",
  ]);
  expect(getScoped.exit).toBe(0);
  const getData = JSON.parse(getScoped.out).data;
  expect(getData.content).toContain("Precision machined aluminum");
  expect(getData.content).not.toContain("Global navigation sidebar");
  expect(getData.content).not.toContain("Footer noise");

  const s = "p16-parity";
  const baselinePath = join(tempDir, "specs-baseline.json");
  const schemaJson = JSON.stringify({
    price: { selector: ".price", required: true },
  });

  expect(
    (
      await runCli([
        "browse",
        "open",
        base + "/extract",
        "--session",
        s,
        "--allow-private-network",
        "--json",
      ])
    ).exit,
  ).toBe(0);

  const scopedRead = await runCli([
    "browse",
    "read",
    "--session",
    s,
    "--content-selector",
    "#specs",
    "--save-baseline",
    baselinePath,
    "--json",
  ]);
  expect(scopedRead.exit).toBe(0);
  const scopedData = JSON.parse(scopedRead.out).data;
  expect(scopedData.content).toContain("Precision machined aluminum");
  expect(scopedData.content).not.toContain("Global navigation sidebar");
  expect(await Bun.file(baselinePath).exists()).toBe(true);

  const schemaRead = await runCli([
    "browse",
    "read",
    "--session",
    s,
    "--schema",
    schemaJson,
    "--json",
  ]);
  expect(schemaRead.exit).toBe(0);
  expect(JSON.parse(schemaRead.out).data.json).toEqual({ price: "$19" });

  // Reload with v2 price ($29) and diff against saved baseline.
  pageVersion = 2;
  expect(
    (await runCli(["browse", "reload", "--session", s, "--json"])).exit,
  ).toBe(0);

  const diffRead = await runCli([
    "browse",
    "read",
    "--session",
    s,
    "--content-selector",
    "#specs",
    "--diff",
    baselinePath,
    "--json",
  ]);
  expect(diffRead.exit).toBe(0);
  const diffData = JSON.parse(diffRead.out).data;
  expect(diffData.diff.changes.length).toBeGreaterThan(0);

  await runCli(["browse", "close", "--session", s, "--json"]);
}, 25000);
