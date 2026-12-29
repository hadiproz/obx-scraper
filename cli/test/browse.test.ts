import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stopAllSessions } from "@obx/core";

const root = mkdtempSync(join(tmpdir(), "obx-cli-browse-"));
const sessionDir = join(root, "sessions");
const obxBin = resolve(import.meta.dir, "../../bin/obx");
const visits: string[] = [];

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === "/" || pathname === "/blocked") {
      visits.push(pathname);
      return new Response("fixture", { status: pathname === "/" ? 200 : 403 });
    }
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
            <script>
              console.log("cli-recon-log");
              fetch("/api/ping").then((r) => r.json());
              localStorage.setItem("cliKey", "persisted");
            </script>
          </body>
        </html>`,
        {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "set-cookie": "cli_tok=xyz; Path=/",
          },
        },
      );
    }
    if (pathname === "/api/ping") {
      return new Response(JSON.stringify({ ok: true }), {
        headers: { "content-type": "application/json" },
      });
    }
    if (pathname === "/check-state") {
      return new Response(
        `<!doctype html><html><head><title>Check</title></head><body><div id="out">${req.headers.get("cookie") ?? ""}</div><script>window.__cliKey = localStorage.getItem("cliKey");</script></body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      );
    }
    return new Response("missing", { status: 404 });
  },
});
const base = `http://127.0.0.1:${server.port}`;

async function runCmd(
  bin: string,
  args: string[],
  stdin?: string,
  cwd?: string,
) {
  const proc = Bun.spawn([bin, ...args], {
    cwd,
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

test("act accepts launch flags only for opening recipes, including offline validation", async () => {
  const run = (steps: string, ...flags: string[]) =>
    runCmd(obxBin, ["browse", "act", steps, ...flags, "--json"]);
  const opening =
    '[{"kind":"open","url":"http://127.0.0.1/"},{"kind":"snapshot"}]';
  const snapshot = '[{"kind":"snapshot"}]';
  const ok = await run(opening, "--platform", "android", "--dry-run");
  expect(ok.exit).toBe(0);
  expect(JSON.parse(ok.out).data).toMatchObject({ dryRun: true, stepCount: 2 });
  expect((await run(snapshot, "--timeout", "1000", "--dry-run")).exit).toBe(0);
  for (const result of [
    await run(opening, "--platform", "android", "--no-stealth", "--dry-run"),
    await run(snapshot, "--platform", "android"),
    await run(snapshot, "--platform", "android", "--dry-run"),
    await run(snapshot, "--fingerprint-seed", "0", "--dry-run"),
    await run(snapshot, "--no-stealth", "--dry-run"),
  ]) {
    expect(result.exit).toBe(2);
    expect(JSON.parse(result.out).error.code).toBe("INVALID_OPTION");
  }
}, 10000);

test("tap help, offline recipe validation and read-only guards agree", async () => {
  const run = (...args: string[]) => runCmd(obxBin, ["browse", ...args]);
  for (const args of [["--help"], ["tap", "--help"]]) {
    const help = await run(...args);
    expect(help.exit).toBe(0);
    expect(help.out).toContain("tap <target> [--timeout ms]");
    for (const label of [
      "back",
      "forward",
      "reload",
      "state info <path>",
      "t1",
      "left|right",
    ])
      expect(help.out).toContain(label);
  }
  const recipe = '[{"kind":"tap","target":"@e1"}]';
  const dry = await run("act", recipe, "--dry-run", "--json");
  expect(dry.exit).toBe(0);
  expect(JSON.parse(dry.out).data).toMatchObject({
    dryRun: true,
    steps: [{ kind: "tap" }],
  });
  for (const args of [
    ["act", recipe, "--dry-run"],
    ["tap", "#save"],
  ]) {
    const blocked = await run(...args, "--read-only", "--json");
    expect(blocked.exit).toBe(2);
    expect(JSON.parse(blocked.out).error.code).toBe("READ_ONLY");
  }
  for (const flag of ["--force", "--no-heal"]) {
    expect((await run("tap", "@e1", flag)).exit).toBe(2);
  }
}, 10000);

test("tap and act send one touch each through an Android daemon", async () => {
  const run = (...args: string[]) =>
    runCmd(obxBin, ["browse", ...args, "--session", "phone", "--json"]);
  try {
    expect(
      (
        await run(
          "open",
          base + "/app",
          "--platform",
          "android",
          "--allow-private-network",
        )
      ).exit,
    ).toBe(0);
    expect((await run("snapshot")).exit).toBe(0);
    const conflict =
      '[{"kind":"tap","target":"#inc"},{"kind":"snapshot","interactive":true,"interactiveOnly":false}]';
    for (const flags of [["--dry-run"], []]) {
      const invalid = await run("act", conflict, ...flags);
      expect(invalid.exit).toBe(2);
      expect(JSON.parse(invalid.out).error.code).toBe("INVALID_OPTION");
    }
    await run(
      "eval",
      "window.touches = 0; document.addEventListener('touchstart', () => touches++)",
    );
    const missing = await run("tap", "#does-not-exist", "--timeout", "500");
    expect(JSON.parse(missing.out).error.code).toBe("TARGET_NOT_FOUND");
    const ambiguous = await run("tap", "button, input");
    expect(JSON.parse(ambiguous.out).error).toEqual({
      code: "AMBIGUOUS_TARGET",
      message: "Tap selector matched multiple elements",
    });
    const wait = await run(
      "act",
      '[{"kind":"wait","text":"absent"}]',
      "--timeout",
      "500",
    );
    expect(JSON.parse(wait.out).error.code).toBe("DEADLINE_EXCEEDED");
    expect(
      JSON.parse(
        (
          await run(
            "eval",
            "[touches,document.querySelector('#count').textContent]",
          )
        ).out,
      ).data.value,
    ).toEqual([0, "0"]);
    const tapped = await run("tap", "@e1", "--timeout", "5000");
    expect(tapped.exit).toBe(0);
    expect(JSON.parse(tapped.out).data).toEqual({
      ok: true,
      target: "@e1",
      title: "CLI Browse App",
      url: base + "/app",
    });
    expect((await run("act", '[{"kind":"tap","target":"#inc"}]')).exit).toBe(0);
    expect(
      JSON.parse(
        (await run("eval", "document.querySelector('#count').textContent")).out,
      ).data.value,
    ).toBe("2");
  } finally {
    await run("close");
  }
}, 15000);

test("invalid storage state is rejected offline by both info and open", async () => {
  const state = join(root, "bad-state.json");
  for (const raw of [
    "null",
    "{",
    "42",
    "[]",
    '{"cookies":{},"origins":42}',
    '{"origins":false}',
    '{"cookies":null}',
  ]) {
    writeFileSync(state, raw);
    for (const args of [
      ["state", "info", state],
      ["open", base + "/app", "--state", state, "--allow-private-network"],
    ]) {
      const result = await runCmd(obxBin, [
        "browse",
        ...args,
        "--session",
        "bad-state",
        "--json",
      ]);
      expect(result.exit).toBe(2);
      expect(JSON.parse(result.out).error.code).toBe("INVALID_OPTION");
      expect(existsSync(join(sessionDir, "bad-state.sock"))).toBe(false);
    }
  }
}, 15000);

test("shot, state save and open resolve paths in the caller's directory", async () => {
  const launch = mkdtempSync(join(root, "launch-"));
  const caller = mkdtempSync(join(root, "caller-"));
  const run = (cwd: string, ...args: string[]) =>
    runCmd(
      obxBin,
      ["browse", ...args, "--session", "paths", "--json"],
      undefined,
      cwd,
    );
  try {
    expect(
      (await run(launch, "open", base + "/app", "--allow-private-network"))
        .exit,
    ).toBe(0);
    expect((await run(caller, "shot", "-o", "capture.png")).exit).toBe(0);
    expect((await run(caller, "state", "save", "saved.json")).exit).toBe(0);
    for (const file of ["capture.png", "saved.json"]) {
      expect(existsSync(join(caller, file))).toBe(true);
      expect(existsSync(join(launch, file))).toBe(false);
    }
    await run(launch, "close");
    expect(
      (
        await run(
          caller,
          "open",
          base + "/check-state",
          "--state",
          "saved.json",
          "--allow-private-network",
        )
      ).exit,
    ).toBe(0);
    expect(
      (
        await run(
          launch,
          "open",
          base + "/check-state",
          "--state",
          join(caller, "saved.json"),
          "--allow-private-network",
        )
      ).exit,
    ).toBe(0);
    expect(
      JSON.parse((await run(caller, "eval", "window.__cliKey")).out).data.value,
    ).toBe("persisted");
  } finally {
    await run(caller, "close");
  }
}, 15000);

test("browse open retries once unless --no-warmup is set", async () => {
  const run = (...args: string[]) =>
    runCmd(obxBin, ["browse", ...args, "--session", "warmup", "--json"]);
  try {
    const args = ["open", base + "/blocked", "--allow-private-network"];
    expect((await run(...args, "--no-warmup")).exit).toBe(0);
    expect(visits).toEqual(["/blocked"]);
    expect((await run(...args)).exit).toBe(0);
    expect(visits).toEqual(["/blocked", "/blocked", "/", "/blocked"]);
  } finally {
    await run("close");
  }
}, 15000);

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

test("browse preflight rejects invalid commands and dry-runs offline without a daemon", async () => {
  const name = "offline";
  const run = (args: string[], stdin?: string) =>
    runCmd(obxBin, ["browse", ...args, "--session", name, "--json"], stdin);
  const first = { kind: "open", url: base + "/app?secret=private" };
  for (const bad of [
    { kind: "bogus" },
    { kind: "press", target: "#note" },
    { kind: "wait", ms: false },
    { kind: "read", foo: 1 },
  ]) {
    const res = await run([
      "act",
      JSON.stringify([first, bad]),
      "--allow-private-network",
    ]);
    expect(res.exit).toBe(2);
    expect(JSON.parse(res.out).error.message).toContain("Step 1");
  }
  for (const args of [
    ["open", "bad-url"],
    ["open", base, "--proxy", "oops"],
    ["wait"],
    ["wait", "--ms", "2", "--text", "hello"],
    ["tabs", "new", "bad-url"],
    ["recon", "--limit", "201"],
    ["shot", "--ref", "bad"],
    ["open", base, "--dry-run"],
    ["snapshot", "--force"],
  ])
    expect((await run(args)).exit).toBe(2);
  const res = await run(
    [
      "act",
      "-",
      "--dry-run",
      "--read-only",
      "--state",
      join(root, "missing.json"),
    ],
    JSON.stringify([first, { kind: "snapshot" }]),
  );
  expect(res.exit).toBe(0);
  expect(JSON.parse(res.out).data).toEqual({
    ok: true,
    dryRun: true,
    readOnly: true,
    stepCount: 2,
    steps: [{ kind: "open" }, { kind: "snapshot" }],
  });
  expect(res.out).not.toContain("private");
  for (const suffix of ["lock", "sock", "json"])
    expect(existsSync(join(sessionDir, `${name}.${suffix}`))).toBe(false);
}, 10000);

test("obx browse act supports inline JSON, @recipe.json, stdin, and --read-only (exit 2)", async () => {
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

  // Replay @recipe.json via obx browse.
  const replayed = await runCmd(obxBin, [
    "browse",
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
    obxBin,
    ["browse", "act", "-", "--session", s, "--json"],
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
  const directBlocked = await runCmd(obxBin, [
    "browse",
    "click",
    "#inc",
    "--session",
    s,
    "--read-only",
    "--json",
  ]);
  expect(directBlocked.exit).toBe(2);
  expect(JSON.parse(directBlocked.out).error.code).toBe("READ_ONLY");

  // Close session.
  const closed = await runCmd(obxBin, [
    "browse",
    "close",
    "--session",
    s,
    "--json",
  ]);
  expect(closed.exit).toBe(0);
  expect(JSON.parse(closed.out).data.stopped).toBe(true);
}, 25000);

test("obx browse Phase 2 CLI: tabs, recon, shot (including conflict exit 2), and state save/--state round-trip", async () => {
  const s1 = "cli-p2-a";
  const s2 = "cli-p2-b";
  const statePath = join(root, "cli-state.json");
  const shotPath = join(root, "cli-shot.png");

  const opened = await runCmd(obxBin, [
    "browse",
    "open",
    base + "/app",
    "--session",
    s1,
    "--allow-private-network",
    "--json",
  ]);
  expect(opened.exit).toBe(0);

  // Tabs new / list / switch / close.
  const newTab = await runCmd(obxBin, [
    "browse",
    "tabs",
    "new",
    base + "/check-state",
    "--session",
    s1,
    "--json",
  ]);
  expect(newTab.exit).toBe(0);
  expect(JSON.parse(newTab.out).data.index).toBe(1);

  const tabList = await runCmd(obxBin, [
    "browse",
    "tabs",
    "list",
    "--session",
    s1,
    "--json",
  ]);
  expect(tabList.exit).toBe(0);
  expect(JSON.parse(tabList.out).data.tabs).toHaveLength(2);

  expect(
    (
      await runCmd(obxBin, [
        "browse",
        "tabs",
        "switch",
        "0",
        "--session",
        s1,
        "--json",
      ])
    ).exit,
  ).toBe(0);
  expect(
    (
      await runCmd(obxBin, [
        "browse",
        "tabs",
        "close",
        "1",
        "--session",
        s1,
        "--json",
      ])
    ).exit,
  ).toBe(0);

  // Recon.
  const recon = await runCmd(obxBin, [
    "browse",
    "recon",
    "--limit",
    "20",
    "--session",
    s1,
    "--json",
  ]);
  expect(recon.exit).toBe(0);
  const reconData = JSON.parse(recon.out).data;
  expect(
    reconData.apiEndpoints.some((r: { url: string }) =>
      r.url.endsWith("/api/ping"),
    ),
  ).toBe(true);
  expect(
    reconData.console.some((c: { text: string }) =>
      c.text.includes("cli-recon-log"),
    ),
  ).toBe(true);

  // Shot + conflict exit 2.
  const shot = await runCmd(obxBin, [
    "browse",
    "shot",
    "-o",
    shotPath,
    "--full-page",
    "--session",
    s1,
    "--json",
  ]);
  expect(shot.exit).toBe(0);
  expect(await Bun.file(shotPath).exists()).toBe(true);

  const badShot = await runCmd(obxBin, [
    "browse",
    "shot",
    "--ref",
    "@e1",
    "--full-page",
    "--session",
    s1,
    "--json",
  ]);
  expect(badShot.exit).toBe(2);

  // State save + load into a second session via --state.
  const saved = await runCmd(obxBin, [
    "browse",
    "state",
    "save",
    statePath,
    "--session",
    s1,
    "--json",
  ]);
  expect(saved.exit).toBe(0);
  expect(JSON.parse(saved.out).data.cookies).toBeGreaterThanOrEqual(1);

  await runCmd(obxBin, ["browse", "close", "--session", s1, "--json"]);

  const loaded = await runCmd(obxBin, [
    "browse",
    "open",
    base + "/check-state",
    "--state",
    statePath,
    "--session",
    s2,
    "--allow-private-network",
    "--json",
  ]);
  expect(loaded.exit).toBe(0);

  const check = await runCmd(obxBin, [
    "browse",
    "eval",
    "({ cookie: document.getElementById('out').textContent, key: window.__cliKey })",
    "--session",
    s2,
    "--json",
  ]);
  expect(check.exit).toBe(0);
  const val = JSON.parse(check.out).data.value;
  expect(val.cookie).toContain("cli_tok=xyz");
  expect(val.key).toBe("persisted");

  await runCmd(obxBin, ["browse", "close", "--session", s2, "--json"]);
}, 30000);
