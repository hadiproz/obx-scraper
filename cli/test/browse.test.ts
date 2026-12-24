import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stopAllSessions } from "@obx/core";

const root = mkdtempSync(join(tmpdir(), "obx-cli-browse-"));
const sessionDir = join(root, "sessions");
const obxBin = resolve(import.meta.dir, "../../bin/obx");
const obxbBin = resolve(import.meta.dir, "../../bin/obxb");

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === "/app") {
      return new Response(
        `<!doctype html>
        <html>
          <head><title>CLI Browse App</title></head>
          <body>
            <main>
              <h1>CLI Browse App</h1>
              <p>Fresh peaches from the valley orchard. Reach admin@example.org for info.</p>
              <button id="inc" onclick="document.getElementById('count').textContent = String(Number(document.getElementById('count').textContent) + 1)">Increment</button>
              <span id="count">0</span>
              <input id="note" aria-label="Note" type="text" />
            </main>
          </body>
        </html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      );
    }
    return new Response("missing", { status: 404 });
  },
});
const base = `http://127.0.0.1:${server.port}`;

async function runCmd(bin: string, args: string[], stdin?: string) {
  const proc = Bun.spawn([bin, ...args], {
    env: { ...Bun.env, OBX_SESSION_DIR: sessionDir },
    stdin: stdin !== undefined ? new TextEncoder().encode(stdin) : "ignore",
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
  await stopAllSessions(sessionDir);
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
});

test("obx browse full daemon lifecycle: open -> snapshot -> click -> fill -> read -> eval -> sessions -> close", async () => {
  const s = "cli-lifecycle";
  const open = await runCmd(obxBin, [
    "browse",
    "open",
    base + "/app",
    "--session",
    s,
    "--allow-private-network",
    "--json",
  ]);
  expect(open.exit).toBe(0);
  expect(JSON.parse(open.out)).toMatchObject({
    ok: true,
    command: "browse",
    data: { session: s, title: "CLI Browse App", status: 200 },
  });

  const snap = await runCmd(obxBin, [
    "browse",
    "snapshot",
    "--session",
    s,
    "--interactive",
    "--json",
  ]);
  expect(snap.exit).toBe(0);
  const snapData = JSON.parse(snap.out).data;
  expect(snapData.tree).toContain('@e1 [button] "Increment"');

  const click = await runCmd(obxBin, [
    "browse",
    "click",
    "@e1",
    "--session",
    s,
    "--json",
  ]);
  expect(click.exit).toBe(0);

  const fill = await runCmd(obxBin, [
    "browse",
    "fill",
    "#note",
    "packed",
    "--session",
    s,
    "--json",
  ]);
  expect(fill.exit).toBe(0);

  const evalRes = await runCmd(obxBin, [
    "browse",
    "eval",
    "({ count: document.getElementById('count').textContent, note: document.getElementById('note').value })",
    "--session",
    s,
    "--json",
  ]);
  expect(evalRes.exit).toBe(0);
  expect(JSON.parse(evalRes.out).data.value).toEqual({
    count: "1",
    note: "packed",
  });

  const read = await runCmd(obxBin, [
    "browse",
    "read",
    "--session",
    s,
    "--query",
    "peaches",
    "--redact-pii",
    "--json",
  ]);
  expect(read.exit).toBe(0);
  const readData = JSON.parse(read.out).data;
  expect(readData.content).toContain("peaches");
  expect(readData.content).not.toContain("admin@example.org");

  const sessions = await runCmd(obxBin, ["browse", "sessions", "--json"]);
  expect(sessions.exit).toBe(0);
  expect(
    JSON.parse(sessions.out).data.sessions.some(
      (item: { name: string }) => item.name === s,
    ),
  ).toBe(true);

  const close = await runCmd(obxBin, [
    "browse",
    "close",
    "--session",
    s,
    "--json",
  ]);
  expect(close.exit).toBe(0);
  expect(JSON.parse(close.out).data.stopped).toBe(true);
}, 25000);

test("obx browse act supports inline JSON, @recipe.json, stdin, --read-only (exit 2), and bin/obxb forwarding", async () => {
  const s = "cli-act";
  const recipePath = join(root, "recipe.json");
  writeFileSync(
    recipePath,
    JSON.stringify([
      { kind: "open", url: base + "/app" },
      { kind: "click", target: "#inc" },
      {
        kind: "eval",
        expression: "document.getElementById('count').textContent",
      },
    ]),
  );

  // --read-only rejects mutating recipe with exit code 2 before starting daemon.
  const blocked = await runCmd(obxBin, [
    "browse",
    "act",
    `@${recipePath}`,
    "--session",
    s,
    "--read-only",
    "--allow-private-network",
    "--json",
  ]);
  expect(blocked.exit).toBe(2);
  expect(JSON.parse(blocked.out).error.code).toBe("READ_ONLY");

  // Replay @recipe.json via bin/obxb wrapper.
  const replayed = await runCmd(obxbBin, [
    "act",
    `@${recipePath}`,
    "--session",
    s,
    "--allow-private-network",
    "--json",
  ]);
  expect(replayed.exit).toBe(0);
  const steps = JSON.parse(replayed.out).data.steps;
  expect(steps).toHaveLength(3);
  expect(steps[2].result.value).toBe("1");

  // Stdin (-) act replay.
  const fromStdin = await runCmd(
    obxbBin,
    ["act", "-", "--session", s, "--json"],
    JSON.stringify([
      { kind: "click", target: "#inc" },
      {
        kind: "eval",
        expression: "document.getElementById('count').textContent",
      },
    ]),
  );
  expect(fromStdin.exit).toBe(0);
  expect(JSON.parse(fromStdin.out).data.steps[1].result.value).toBe("2");

  // Direct mutating command with --read-only returns exit 2.
  const directBlocked = await runCmd(obxbBin, [
    "click",
    "#inc",
    "--session",
    s,
    "--read-only",
    "--json",
  ]);
  expect(directBlocked.exit).toBe(2);
  expect(JSON.parse(directBlocked.out).error.code).toBe("READ_ONLY");

  // Close via obxb.
  const closed = await runCmd(obxbBin, ["close", "--session", s, "--json"]);
  expect(closed.exit).toBe(0);
  expect(JSON.parse(closed.out).data.stopped).toBe(true);
}, 25000);
