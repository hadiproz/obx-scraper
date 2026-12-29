import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  annotatePng,
  BrowseSession,
  decodePng,
  encodePng,
  inspectStateFile,
  stopAllSessions,
  validateLaunch,
} from "../src";
import { startObscura } from "../src/engine/process";

const tempDir = mkdtempSync(join(tmpdir(), "obx-p1-wave3-"));
const obxBin = resolve(import.meta.dir, "../../bin/obx");

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === "/phone" || pathname === "/wide") {
      return new Response(
        `<!doctype html>${pathname === "/phone" ? '<meta name="viewport" content="width=device-width">' : ""}
        <body style="margin:0;height:1300px;background:white">
          <button style="position:absolute;left:40px;top:55px;width:110px;height:48px">Tap</button>
          <script>
            window.__mutations = 0;
            new MutationObserver(records => window.__mutations += records.length)
              .observe(document.documentElement, {childList:true,subtree:true,attributes:true});
          </script></body>`,
        { headers: { "content-type": "text/html" } },
      );
    }
    if (pathname === "/recon") {
      return new Response(
        `<!doctype html>
        <html>
          <head><title>Recon Wave 3</title></head>
          <body>
            <main>
              <h1>Recon Wave 3</h1>
              <button id="go">Action</button>
            </main>
            <script>
              console.log("wave3-log-1");
              fetch("/api/ok?token=supersecret123&email=alice@example.org");
              fetch("/api/fail");
            </script>
          </body>
        </html>`,
        {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "set-cookie": "w3_sid=secret_val; Path=/",
          },
        },
      );
    }
    if (pathname === "/api/ok") {
      return new Response(JSON.stringify({ ok: true }), {
        headers: { "content-type": "application/json" },
      });
    }
    if (pathname === "/api/fail") {
      return new Response(JSON.stringify({ error: "missing" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }
    if (pathname === "/annotate") {
      return new Response(
        `<!doctype html>
        <html>
          <head><title>Annotate Fixture</title></head>
          <body style="margin: 24px; background: #ffffff;">
            <main>
              <h1>Annotate Page</h1>
              <button id="b1" style="padding: 8px 16px;">Primary Button</button>
              <button id="b2" style="padding: 8px 16px; margin-left: 16px;">Secondary Button</button>
            </main>
            <script>
              localStorage.setItem("pref", "compact");
              window.__mutations = 0;
              const obs = new MutationObserver((recs) => { window.__mutations += recs.length; });
              obs.observe(document.documentElement, { attributes: true, childList: true, subtree: true });
            </script>
          </body>
        </html>`,
        {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "set-cookie": "ann_tok=v1; Path=/",
          },
        },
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

test("P1.4: recon filters before limit, scrubs URL PII, tracks nextCursor/evicted, and supports --clear", async () => {
  const session = new BrowseSession({
    allowPrivateNetwork: true,
    statePath: ":memory:",
  });
  try {
    await session.open(base + "/recon");
    await session.wait({ ms: 150 });

    const all = await session.recon({ limit: 50 });
    expect(all.nextCursor).toBeGreaterThan(0);
    expect(all.evicted).toEqual({ requests: 0, console: 0, errors: 0 });

    // URL PII scrubbed before storage/return.
    const okReq = all.requests.find((r) => r.url.includes("/api/ok"));
    expect(okReq).toBeDefined();
    expect(okReq!.url).not.toContain("supersecret123");
    expect(okReq!.url).not.toContain("alice@example.org");

    // Filter before limit: status=4xx returns the 404 even with limit=1.
    const only4xx = await session.recon({
      view: "network",
      status: "4xx",
      limit: 1,
    });
    expect(only4xx.requests).toHaveLength(1);
    expect(only4xx.requests[0].status).toBe(404);
    expect(only4xx.console).toEqual([]);

    // Cursor --since returns only newer events.
    const cursor = all.nextCursor;
    const emptySince = await session.recon({ since: cursor });
    expect(emptySince.requests).toEqual([]);
    expect(emptySince.console).toEqual([]);

    // --clear empties the buffer after snapshotting.
    const cleared = await session.recon({ clear: true });
    expect(cleared.requests.length).toBeGreaterThan(0);
    const afterClear = await session.recon({});
    expect(afterClear.requests).toEqual([]);
    expect(afterClear.console).toEqual([]);
  } finally {
    await session.close();
  }
}, 20000);

test("P1.8: pure-TS PNG decode/annotate/encode round-trip and live shot --annotate with 0 DOM mutations", async () => {
  // 1. Pure-TS PNG encode -> annotate -> decode round-trip.
  const width = 120;
  const height = 80;
  const pixels = new Uint8Array(width * height * 4).fill(255);
  const rawPng = await encodePng({ width, height, data: pixels });
  const annotated = await annotatePng(rawPng, [
    { label: "@e1", x: 10, y: 20, width: 60, height: 24 },
    { label: "@e2", x: -50, y: -50, width: 10, height: 10 }, // off-screen -> skipped
  ]);
  expect(annotated.boxesDrawn).toBe(1);
  expect(annotated.boxesSkipped).toBe(1);
  const decoded = await decodePng(annotated.bytes);
  expect(decoded.width).toBe(width);
  expect(decoded.height).toBe(height);
  // Top-left border pixel of @e1 box should be rose-red (225, 29, 72).
  const borderIdx = (20 * width + 10) * 4;
  expect(decoded.data[borderIdx]).toBe(225);
  expect(decoded.data[borderIdx + 1]).toBe(29);
  expect(decoded.data[borderIdx + 2]).toBe(72);

  // 2. Live BrowseSession.shot({ annotate: true }) with 0 DOM mutations.
  const session = new BrowseSession({
    allowPrivateNetwork: true,
    statePath: ":memory:",
  });
  try {
    await session.open(base + "/annotate");
    const outPath = join(tempDir, "annotated.png");
    const shot = await session.shot({ path: outPath, annotate: true });
    expect(shot.format).toBe("png");
    expect(shot.annotated).toBe(true);
    expect(shot.boxesDrawn).toBeGreaterThanOrEqual(2);
    expect(shot.bytes).toBeGreaterThan(100);

    // Output is a valid PNG decodable by decodePng.
    const fileBytes = new Uint8Array(await Bun.file(outPath).arrayBuffer());
    const parsed = await decodePng(fileBytes);
    expect(parsed.width).toBeGreaterThan(0);
    expect(parsed.height).toBeGreaterThan(0);

    // Zero DOM mutations!
    expect((await session.eval("window.__mutations")).value).toBe(0);

    // Conflicting flags reject with INVALID_OPTION.
    await expect(
      session.shot({ annotate: true, pdf: true }),
    ).rejects.toMatchObject({ code: "INVALID_OPTION" });
    await expect(
      session.shot({ annotate: true, selector: "#b1" }),
    ).rejects.toMatchObject({ code: "INVALID_OPTION" });
  } finally {
    await session.close();
  }

  // CLI conflict check exits 2.
  const conflict = await runCli([
    "browse",
    "shot",
    "--annotate",
    "--pdf",
    "--json",
  ]);
  expect(conflict.exit).toBe(2);
}, 20000);

test("Android requires stealth in launch validation and before engine spawn", async () => {
  validateLaunch({ platform: "android" });
  const options = { platform: "android", stealth: false } as const;
  const error = {
    code: "INVALID_OPTION",
    message: "platform 'android' requires stealth mode",
  };
  await expect(
    Promise.resolve().then(() => validateLaunch(options)),
  ).rejects.toMatchObject(error);
  await expect(startObscura(options)).rejects.toMatchObject(error);
});

test("Android PNG annotations follow native, fitted and scrolled document geometry without DOM mutations", async () => {
  const session = new BrowseSession({
    platform: "android",
    allowPrivateNetwork: true,
    statePath: ":memory:",
  });
  const path = join(tempDir, "phone.png");
  const rose = [225, 29, 72, 255];
  async function marked(fullPage = false) {
    const shot = await session.shot({ path, annotate: true, fullPage });
    expect(shot.boxesDrawn).toBe(1);
    const img = await decodePng(await Bun.file(path).bytes());
    expect(Math.abs(img.width - 1082)).toBeLessThanOrEqual(1);
    expect(Math.abs(img.height - (fullPage ? 3413 : 2202))).toBeLessThanOrEqual(
      1,
    );
    expect((await session.eval("window.__mutations")).value).toBe(0);
    return (x: number, y: number) => {
      const i = 4 * (img.width * y + x);
      return [...img.data.slice(i, i + 4)];
    };
  }
  try {
    await session.open(base + "/phone");
    expect(
      (
        await session.eval(
          "[innerWidth,innerHeight,devicePixelRatio,navigator.maxTouchPoints >= 1]",
        )
      ).value,
    ).toEqual([412, 839, 2.625, true]);
    const native = await marked();
    expect(native(105, 144)).toEqual(rose);
    expect(native(40, 55)).toEqual([255, 255, 255, 255]);
    await session.eval("window.scrollTo(0, 200)");
    expect((await session.eval("scrollY")).value).toBe(200);
    const full = await marked(true);
    expect(full(105, 144)).toEqual(rose);
    await session.open(base + "/wide");
    const fitted = await marked();
    expect(fitted(44, 61)).toEqual(rose);
    await session.eval("history.pushState({}, '', '/changed')");
    const stale = await session.shot({ path, annotate: true });
    expect(stale).toMatchObject({ boxesDrawn: 0, boxesSkipped: 1 });
  } finally {
    await session.close();
  }
}, 20000);

test("P1.9: atomic 0600 state save rejects symlinks and offline state info reports counts only", async () => {
  const session = new BrowseSession({
    allowPrivateNetwork: true,
    statePath: ":memory:",
  });
  const statePath = join(tempDir, "atomic-state.json");
  const symlinkPath = join(tempDir, "link-state.json");
  try {
    await session.open(base + "/annotate");
    const saved = await session.stateSave(statePath);
    expect(["native", "fallback"]).toContain(saved.mode);
    expect(saved.cookies).toBeGreaterThanOrEqual(1);
    expect(saved.origins).toBeGreaterThanOrEqual(1);
    expect(statSync(statePath).mode & 0o777).toBe(0o600);

    // Symlink target is rejected.
    symlinkSync(statePath, symlinkPath);
    await expect(session.stateSave(symlinkPath)).rejects.toMatchObject({
      code: "INVALID_OPTION",
    });
  } finally {
    await session.close();
  }

  // Offline state info (no daemon/browser spawn) returns counts only without leaking secret values.
  const info = inspectStateFile(statePath);
  expect(info.cookies).toBeGreaterThanOrEqual(1);
  expect(info.origins).toBeGreaterThanOrEqual(1);
  expect(info.totalLocalStorageKeys).toBeGreaterThanOrEqual(1);

  const cliInfo = await runCli([
    "browse",
    "state",
    "info",
    statePath,
    "--json",
  ]);
  expect(cliInfo.exit).toBe(0);
  expect(cliInfo.out).not.toContain("ann_tok");
  expect(cliInfo.out).not.toContain("compact");
  expect(JSON.parse(cliInfo.out).data).toMatchObject({
    path: statePath,
    cookies: info.cookies,
    origins: info.origins,
    totalLocalStorageKeys: info.totalLocalStorageKeys,
  });
}, 20000);
