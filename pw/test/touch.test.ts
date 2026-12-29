import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { BrowseSession, callSession, sessionPaths } from "../src";
import { resolveBinary } from "../src/engine/binary";

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/title.js") {
      await Bun.sleep(90);
      return new Response(
        `document.title = 'Page ' + location.pathname.slice(1)`,
        {
          headers: {
            "content-type": "application/javascript",
            "cache-control": "no-store",
          },
        },
      );
    }
    if (/^\/\d+$/.test(path)) {
      await Bun.sleep(100);
      return new Response(
        `<!doctype html><meta name="viewport" content="width=device-width">
        <title>Pending</title><a id="next" style="display:block;padding:24px" href="/${Number(path.slice(1)) + 1}">Next</a>
        <script src="/title.js"></script>`,
        { headers: { "content-type": "text/html" } },
      );
    }
    return new Response(
      `<!doctype html>
      ${path === "/wide" ? "" : '<meta name="viewport" content="width=device-width">'}
      <title>Touch</title>
      <style>
        body {margin:0;height:4000px}
        #near,#far {position:absolute;right:48px;width:120px;height:60px;top:260px;padding:0}
        #far {top:3000px}
        span {display:block;line-height:48px}
      </style>
      <button id="near"><span>Near</span></button><button id="far">Far</button>
      ${
        path === "/guards"
          ? `
        <button disabled id="disabled">Disabled</button>
        <button aria-disabled="true" id="aria">Aria</button>
        <button style="visibility:hidden" id="hidden">Hidden</button>
        <div style="position:absolute;inset:240px 0 auto;height:100px;background:white"></div>
        <div id="host"></div>
        <iframe srcdoc="<button>Child</button>"></iframe>
        <script>document.querySelector('#host').attachShadow({mode:'open'}).innerHTML='<button id="shadow">Shadow</button>'</script>`
          : ""
      }
      <script>
        window.events = [];
        for (const type of ['touchstart','touchend','touchcancel','pointerdown','click'])
          document.addEventListener(type, e => events.push([type, e.target.closest('button')?.id, type === 'pointerdown' ? e.pointerType : '', e.isTrusted]), true);
        window.mutations = 0;
        new MutationObserver(records => window.mutations += records.length)
          .observe(document, {childList:true, attributes:true, characterData:true, subtree:true});
      </script>`,
      { headers: { "content-type": "text/html" } },
    );
  },
});
const base = `http://127.0.0.1:${server.port}`;
const android = {
  platform: "android",
  allowPrivateNetwork: true,
  statePath: ":memory:",
} as const;
afterAll(() => server.stop(true));

test("Android taps settle consecutive navigations before returning URL and title", async () => {
  const session = new BrowseSession({ ...android, timeoutMs: 3000 });
  try {
    await session.open(base + "/0");
    for (let i = 1; i <= 6; i++) {
      const url = `${base}/${i}`;
      const title = `Page ${i}`;
      expect(await session.tap("#next")).toMatchObject({ url, title });
      expect((await session.wait({ url, timeout: 500 })).url).toBe(url);
      expect(await session.snapshot()).toMatchObject({ url, title });
      expect(await session.back()).toMatchObject({
        navigated: true,
        url: `${base}/${i - 1}`,
      });
      expect(await session.forward()).toMatchObject({
        navigated: true,
        url,
        title,
      });
    }
  } finally {
    await session.close();
  }
}, 30000);

test("Android tabs and persistent profiles keep native metrics, touch, cookies and localStorage", async () => {
  const storageDir = mkdtempSync(join(tmpdir(), "obx-touch-profile-"));
  const identity = `obx-touch-${crypto.randomUUID().slice(0, 8)}`;
  const bin = resolveBinary();
  try {
    await Bun.$`${bin} identity add ${identity} --stealth --platform android`.quiet();
    for (const profile of [{}, { storageDir }, { identity }]) {
      const config = { ...android, ...profile };
      const check = async (s: BrowseSession) => {
        expect(
          (
            await s.eval(
              "[innerWidth,innerHeight,devicePixelRatio,localStorage.pref,document.cookie]",
            )
          ).value,
        ).toEqual([412, 839, 2.625, "phone", "tap=ok"]);
        await s.tap("#near");
        expect((await s.eval("events[0][2]")).value).toBe("touch");
      };
      const session = new BrowseSession(config);
      try {
        await session.open(base + "/phone");
        await session.eval(
          `localStorage.pref='phone'; document.cookie='tap=ok; Max-Age=900'`,
        );
        await session.tabsNew(base + "/phone");
        await check(session);
      } finally {
        await session.close();
      }
      if (!Object.keys(profile).length) continue;
      const reopened = new BrowseSession({
        ...config,
        platform: "identity" in profile ? undefined : android.platform,
      });
      try {
        await reopened.open(base + "/phone");
        await check(reopened);
      } finally {
        await reopened.close();
      }
    }
  } finally {
    await Bun.$`${bin} identity remove ${identity}`.quiet().nothrow();
    rmSync(storageDir, { recursive: true, force: true });
  }
}, 30000);

test("Android taps once in CSS pixels on device-width and fitted pages, including after scroll", async () => {
  const session = new BrowseSession(android);
  const sequence = (id: string) => [
    ["pointerdown", id, "touch", true],
    ["touchstart", id, "", true],
    ["touchend", id, "", true],
    ["click", id, "", true],
  ];
  try {
    for (const path of ["/phone", "/wide"]) {
      await session.open(base + path);
      if (path === "/phone")
        await session.eval(
          `localStorage.setItem('pref','phone'); document.cookie='tap=ok'`,
        );
      const snap = await session.snapshot();
      const target = snap.refs.find((r) => r.name === "Near")!.ref;
      expect(await session.tap(target)).toEqual({
        ok: true,
        target,
        url: base + path,
        title: "Touch",
      });
      expect((await session.eval("[events,scrollY,mutations]")).value).toEqual([
        sequence("near"),
        0,
        0,
      ]);
      await session.act([{ kind: "tap", target: "#far" }]);
      expect((await session.eval("scrollY")).value).toBeGreaterThan(0);
      expect((await session.eval("[events,mutations]")).value).toEqual([
        [...sequence("near"), ...sequence("far")],
        0,
      ]);
      expect(
        (
          await session.eval(
            "[innerWidth,devicePixelRatio,localStorage.pref,document.cookie]",
          )
        ).value,
      ).toEqual([path === "/phone" ? 412 : 980, 2.625, "phone", "tap=ok"]);
    }
  } finally {
    await session.close();
  }
}, 20000);

test("desktop rejects touch and preserves mouse click", async () => {
  const session = new BrowseSession({ ...android, platform: "windows" });
  try {
    await session.open(base + "/phone");
    await expect(session.tap("#near")).rejects.toMatchObject({
      code: "TOUCH_UNSUPPORTED",
    });
    await session.click("#near");
    expect((await session.eval("events")).value).toEqual([
      ["pointerdown", "near", "mouse", true],
      ["click", "near", "", true],
    ]);
  } finally {
    await session.close();
  }
}, 15000);

test("tap rejects stale, covered, disabled, hidden, frame and shadow controls before input", async () => {
  const session = new BrowseSession(android);
  try {
    await session.open(base + "/guards");
    const { refs } = await session.snapshot({ shadow: "open" });
    for (const [target, code] of [
      [refs.find((r) => r.frameIndex)!.ref, "CHILD_FRAME_ACTION_UNSUPPORTED"],
      [refs.find((r) => r.shadow)!.ref, "SHADOW_ACTION_UNSUPPORTED"],
      ["#shadow", "SHADOW_ACTION_UNSUPPORTED"],
      ["iframe", "CHILD_FRAME_ACTION_UNSUPPORTED"],
      ["#near", "TAP_BLOCKED"],
      ["#disabled", "TAP_DISABLED"],
      ["#aria", "TAP_DISABLED"],
      ["#hidden", "TAP_HIDDEN"],
    ])
      await expect(session.tap(target)).rejects.toMatchObject({ code });
    await expect(
      session.act([{ kind: "tap", target: "#far" }], { readOnly: true }),
    ).rejects.toMatchObject({ code: "READ_ONLY" });
    await session.eval(
      `document.querySelector('#far').replaceWith(document.querySelector('#far').cloneNode(true))`,
    );
    await expect(
      session.tap(refs.find((r) => r.name === "Far")!.ref),
    ).rejects.toMatchObject({ code: "STALE_TARGET" });
    expect((await session.eval("events")).value).toEqual([]);
  } finally {
    await session.close();
  }
}, 15000);

test("tap verifies the epoch and preserves a single uncertain receipt across errors and expired recipes", async () => {
  for (const failure of ["navigate", "tap", "title", "timeout"]) {
    const session = new BrowseSession({ statePath: ":memory:" });
    const calls: string[] = [];
    const dispatches: unknown[] = [];
    let url = base;
    const frame = { url: () => url, parentFrame: () => null };
    const receipts = () =>
      session["state"].db.query("SELECT state FROM action_tickets").all();
    const touchscreen = {
      async tap(x: number, y: number) {
        calls.push("tap");
        dispatches.push({ x, y, receipts: receipts() });
        if (failure === "timeout") return new Promise(() => {});
        if (failure === "tap") throw Error("lost response");
      },
    };
    const handle = {
      async evaluate() {
        if (failure === "navigate") url += "/changed";
        return { x: 12, y: 34 };
      },
      async dispose() {},
      async click() {
        calls.push("click");
      },
    };
    session["pages"].push({
      isClosed: () => false,
      on() {},
      off() {},
      title: async () => {
        throw Error("lost title");
      },
      mainFrame: () => frame,
      url: frame.url,
      evaluate: async () => 1,
      locator: () => ({ elementHandle: async () => handle }),
      touchscreen,
    } as unknown as Page);
    try {
      const stale = failure === "navigate";
      await expect(
        session.act([{ kind: "tap", target: "#near" }], { timeoutMs: 100 }),
      ).rejects.toMatchObject({
        code: stale ? "STALE_TARGET" : "ACTION_UNCERTAIN",
      });
      expect(calls).toEqual(stale ? [] : ["tap"]);
      expect(dispatches).toEqual(
        stale ? [] : [{ x: 12, y: 34, receipts: [{ state: "started" }] }],
      );
      expect(receipts()).toEqual(stale ? [] : [{ state: "ACTION_UNCERTAIN" }]);
    } finally {
      await session.close();
    }
  }
});

test("daemon client distinguishes missing mutation replies from read-only timeouts and explicit errors", async () => {
  const sessionDir = mkdtempSync(join(tmpdir(), "obx-touch-"));
  const { socketPath } = sessionPaths("test", sessionDir);
  const received: string[] = [];
  const listener = Bun.listen({
    unix: socketPath,
    socket: {
      data(socket, chunk) {
        const { id, method, params } = JSON.parse(chunk.toString());
        if (method === "ping") {
          socket.write(
            JSON.stringify({ id, ok: true, result: { pong: true } }) + "\n",
          );
          return;
        }
        received.push(method);
        if (params.target === "#reply") {
          socket.write(
            JSON.stringify({
              id,
              ok: false,
              error: { code: "ACTION_UNCERTAIN", message: "original failure" },
            }) + "\n",
          );
        } else if (method !== "tap" && method !== "act") socket.end();
      },
    },
  });
  try {
    const call = (method: string, params: Record<string, unknown>) =>
      callSession("test", method, params, { sessionDir }, 150);
    await expect(call("tap", { target: "#reply" })).rejects.toMatchObject({
      code: "ACTION_UNCERTAIN",
      message: "original failure",
    });
    const target = "#save";
    const mutations = {
      tap: { target },
      click: { target },
      fill: { target, value: "" },
      type: { target, text: "x" },
      press: { target, key: "Enter" },
      select: { target, value: "a" },
      check: { target },
      uncheck: { target },
      act: { steps: [{ kind: "tap", target }] },
    };
    for (const [method, params] of Object.entries(mutations))
      await expect(call(method, params)).rejects.toMatchObject({
        code: "ACTION_UNCERTAIN",
      });
    await expect(
      call("act", { steps: [{ kind: "snapshot" }], readOnly: true }),
    ).rejects.toMatchObject({ code: "DEADLINE_EXCEEDED" });
    await expect(
      call("act", { steps: [{ kind: "wait", text: "absent" }] }),
    ).rejects.toMatchObject({ code: "DEADLINE_EXCEEDED" });
    expect(received).toEqual(["tap", ...Object.keys(mutations), "act", "act"]);
  } finally {
    listener.stop(true);
    rmSync(sessionDir, { recursive: true, force: true });
  }
});
