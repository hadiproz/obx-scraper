import {
  fixtureServer,
  firstLine,
  mainPage,
  probeEngine,
  record,
  startObscura,
} from "./obscura-harness";

const { binary, version } = probeEngine();
console.log(`obscura v${version} | ${binary}`);
const storageCheck = `v${version} flags + storage persistence smoke`;
const results: { name: string; ok: boolean; detail: string }[] = [];
const fixture = fixtureServer();
let server: Awaited<ReturnType<typeof startObscura>> | undefined;
try {
  server = await startObscura();
  const page = await mainPage(server.browser);
  await page.goto(`${fixture.origin}/`, { waitUntil: "load" });
  await page
    .frameLocator("#f")
    .locator("#fh")
    .waitFor({ timeout: 5000 })
    .catch(() => {});

  try {
    await page.locator("#q").fill("plain", { timeout: 5000 });
    const v1 = await page.locator("#q").inputValue();
    await page.locator("#q").fill('quo"te\nline2', { timeout: 5000 });
    const v2 = await page.locator("#q").inputValue();
    record(
      results,
      "locator.fill (+ newline/quote)",
      v1 === "plain" && v2 === 'quo"te\nline2',
      JSON.stringify(v2),
    );
  } catch (error) {
    record(results, "locator.fill (+ newline/quote)", false, firstLine(error));
  }

  try {
    await page.locator("#t").fill("area text", { timeout: 5000 });
    const value = await page.locator("#t").inputValue();
    record(
      results,
      "locator.fill on textarea",
      value === "area text",
      JSON.stringify(value),
    );
  } catch (error) {
    record(results, "locator.fill on textarea", false, firstLine(error));
  }

  try {
    await page.selectOption("#s", "b", { timeout: 5000 });
    const byValue = await page.locator("#s").inputValue();
    await page.selectOption("#s", { label: "Aye" }, { timeout: 5000 });
    const byLabel = await page.locator("#s").inputValue();
    record(
      results,
      "page.selectOption (value & label)",
      byValue === "b" && byLabel === "a",
      `value->${byValue} label->${byLabel}`,
    );
  } catch (error) {
    record(
      results,
      "page.selectOption (value & label)",
      false,
      firstLine(error),
    );
  }

  try {
    const logs: string[] = [];
    page.on("console", (message) =>
      logs.push(`${message.type()}:${message.text()}`),
    );
    await page.evaluate(() => console.log("eval-log"));
    await page.waitForTimeout(300);
    record(
      results,
      'page.on("console")',
      logs.some((line) => line.includes("eval-log")),
      logs.join(" | ") || "no events",
    );
  } catch (error) {
    record(results, 'page.on("console")', false, firstLine(error));
  }

  try {
    const responsePromise = page
      .waitForResponse((response) => response.url().includes("/api/ping"), {
        timeout: 6000,
      })
      .catch(() => null);
    await page.evaluate(() => fetch("/api/ping").catch(() => {}));
    const response = await responsePromise;
    record(
      results,
      "page.waitForResponse (fetch)",
      !!response,
      response ? `status=${response.status()}` : "timed out",
    );
  } catch (error) {
    record(results, "page.waitForResponse (fetch)", false, firstLine(error));
  }

  try {
    const seen: string[] = [];
    page.on("request", (request) => seen.push(request.url()));
    await page.evaluate(() => fetch("/api/ping?evt=1").catch(() => {}));
    await page.waitForTimeout(300);
    record(
      results,
      'page.on("request")',
      seen.some((url) => url.includes("evt=1")),
      seen.join(", ").slice(0, 120) || "no events",
    );
  } catch (error) {
    record(results, 'page.on("request")', false, firstLine(error));
  }

  try {
    await page.route("**/api/mock", (route) =>
      route.fulfill({ body: "MOCKED-NATIVE" }),
    );
    const body = await page.evaluate(() =>
      fetch("/api/mock").then((response) => response.text()),
    );
    record(
      results,
      "page.route + fulfill",
      body === "MOCKED-NATIVE",
      `body=${body}`,
    );
  } catch (error) {
    record(results, "page.route + fulfill", false, firstLine(error));
  }

  try {
    const child = page.frames().find((frame) => frame !== page.mainFrame());
    const text = child
      ? await child
          .locator("#fh")
          .textContent({ timeout: 4000 })
          .catch(() => null)
      : null;
    record(
      results,
      "page.frames() exposes child frame",
      !!child,
      `frames=${page.frames().length}`,
    );
    record(
      results,
      "child frame locator read",
      text === "frame-h1",
      `got=${text}`,
    );
  } catch (error) {
    record(
      results,
      "page.frames() exposes child frame",
      false,
      firstLine(error),
    );
    record(results, "child frame locator read", false, firstLine(error));
  }

  try {
    const text = await page
      .frameLocator("#f")
      .locator("#fh")
      .textContent({ timeout: 4000 })
      .catch(() => null);
    record(results, "frameLocator read", text === "frame-h1", `got=${text}`);
  } catch (error) {
    record(results, "frameLocator read", false, firstLine(error));
  }

  try {
    await page.goto(`${fixture.origin}/`, { waitUntil: "load" });
    try {
      await page.evaluate(() =>
        eval('history.pushState({}, "", "/spa-route")'),
      );
    } catch (error) {
      if (!/execution context was destroyed/i.test(firstLine(error)))
        throw error;
    }
    await page.waitForURL("**/spa-route", { timeout: 4000 });
    record(
      results,
      "waitForURL on pushState (SPA route)",
      page.url().includes("/spa-route"),
      page.url(),
    );
  } catch (error) {
    record(
      results,
      "waitForURL on pushState (SPA route)",
      false,
      firstLine(error),
    );
  }

  try {
    const snapshot = await page.locator("body").ariaSnapshot({ timeout: 5000 });
    const roleText = await page
      .getByRole("button", { name: "Main action" })
      .textContent({ timeout: 3000 });
    const label = await page
      .getByLabel("Search query")
      .getAttribute("id", { timeout: 3000 });
    record(
      results,
      "main-frame ariaSnapshot + getByRole / getByLabel",
      snapshot.includes("Search query") &&
        roleText === "Main action" &&
        label === "q",
      `snapshot=${snapshot.length} chars; role=${roleText}; label=${label}`,
    );
  } catch (error) {
    record(
      results,
      "main-frame ariaSnapshot + getByRole / getByLabel",
      false,
      firstLine(error),
    );
  }

  try {
    const childButton = page.frameLocator("#f").locator("#child-action");
    let clickPath = "locator.click";
    let clickPosition = "locator action";
    try {
      await childButton.click({ timeout: 2500 });
    } catch {
      clickPath = "page.mouse.click at child locator bounding box";
      const box = await childButton.boundingBox({ timeout: 2500 });
      if (!box) throw new Error("child button has no bounding box");
      clickPosition = `${box.x.toFixed(1)},${box.y.toFixed(1)} ${box.width.toFixed(1)}x${box.height.toFixed(1)}`;
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    }
    const clicked = await page
      .frameLocator("#f")
      .locator("body")
      .getAttribute("data-clicked", { timeout: 3000 });
    record(
      results,
      "child-frame click",
      clicked === "yes",
      `data-clicked=${clicked}; path=${clickPath}; position=${clickPosition}`,
    );
  } catch (error) {
    record(results, "child-frame click", false, firstLine(error));
  }

  try {
    const snapshot = await page
      .frameLocator("#f")
      .locator("body")
      .ariaSnapshot({ timeout: 5000 });
    record(
      results,
      "child-frame ariaSnapshot()",
      snapshot.includes("frame-h1") && snapshot.includes("Child action"),
      `${snapshot.slice(0, 180).replaceAll("\n", " | ")}`,
    );
  } catch (error) {
    record(results, "child-frame ariaSnapshot()", false, firstLine(error));
  }

  const storageDir = `/tmp/obx-phase0-storage-${process.pid}`;
  await Bun.$`mkdir -p ${storageDir}`;
  let smoke: Awaited<ReturnType<typeof startObscura>> | undefined;
  let seedFlagAvailable = true;
  try {
    try {
      smoke = await startObscura([
        "--stealth",
        "--platform",
        "linux",
        "--fingerprint-seed",
        "42",
        "--storage-dir",
        storageDir,
      ]);
    } catch (error) {
      if (
        !/: error: unexpected argument '--fingerprint-seed' found$/.test(
          firstLine(error),
        )
      )
        throw error;
      seedFlagAvailable = false;
      smoke = await startObscura(
        ["--stealth", "--platform", "linux", "--storage-dir", storageDir],
        { OBSCURA_FINGERPRINT_SEED: "42" },
      );
    }
    const smokePage = await mainPage(smoke.browser);
    await smokePage.goto(`${fixture.origin}/`, { waitUntil: "load" });
    await smokePage.evaluate(() =>
      eval(
        'document.cookie = "obx_probe=present; path=/"; localStorage.setItem("obx_probe", "persisted")',
      ),
    );
    await smoke.stop();
    smoke = await startObscura(
      seedFlagAvailable
        ? [
            "--stealth",
            "--platform",
            "linux",
            "--fingerprint-seed",
            "42",
            "--storage-dir",
            storageDir,
          ]
        : ["--stealth", "--platform", "linux", "--storage-dir", storageDir],
      seedFlagAvailable ? {} : { OBSCURA_FINGERPRINT_SEED: "42" },
    );
    const restored = await mainPage(smoke.browser);
    await restored.goto(`${fixture.origin}/`, { waitUntil: "load" });
    const state = await restored
      .evaluate(
        () =>
          eval(
            'JSON.stringify({ cookie: document.cookie, local: localStorage.getItem("obx_probe") })',
          ) as string,
      )
      .then(
        (value) =>
          JSON.parse(value) as { cookie: string; local: string | null },
      );
    record(
      results,
      storageCheck,
      state.cookie.includes("obx_probe=present") && state.local === "persisted",
      `${JSON.stringify(state)}; fingerprint seed ${seedFlagAvailable ? "CLI flag accepted" : "CLI flag rejected; env fallback used"}`,
    );
  } catch (error) {
    record(results, storageCheck, false, firstLine(error));
  } finally {
    await smoke?.stop();
    await Bun.$`rm -rf ${storageDir}`;
  }
} finally {
  await server?.stop();
  fixture.close();
}

const failed = results.filter((result) => !result.ok);
console.log(
  `\n${results.length - failed.length}/${results.length} native APIs WORK`,
);
if (failed.length)
  console.log(
    `Still broken: ${failed.map((result) => result.name).join(", ")}`,
  );
if (failed.length) process.exitCode = 1;
