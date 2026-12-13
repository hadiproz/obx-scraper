import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
const legacy = resolve(Bun.argv[2] ?? `${root}/../obscura-local`);
const cli = { new: `${root}/bin/obx`, legacy: `${legacy}/obx` };
type Side = keyof typeof cli;
const sides: Side[] = ["new", "legacy"];
const engines = { new: `${root}/.bin/obscura`, legacy: `${legacy}/obscura` };
console.log(`Bun ${Bun.version}, ${process.platform} ${process.arch}`);
for (const side of sides) {
  const version = Bun.spawnSync([engines[side], "--version"]);
  const expected = side === "new" ? "0.2.9" : "0.2.6";
  if (
    version.exitCode ||
    version.stdout.toString().trim() !== `obscura ${expected}`
  )
    throw Error(`Expected Obscura ${expected} for ${side}`);
  console.log(`${side}: ${version.stdout.toString().trim()}`);
}

const required = ["tidal pools", "eighteen nesting pairs", "spring survey"];
const noise = [
  "Member sign in",
  "Browse the archive",
  "Subscribe for updates",
  "Privacy preferences",
];
const prose = `<p>At sunrise the team crossed the dunes to inspect the tidal pools along the north shore. Volunteers recorded water temperature, salinity and the depth of each pool before the tide turned.</p>
  <p>The colony on the outer island now has eighteen nesting pairs. A second team checked the count from a sheltered observation platform on the mainland.</p>
  <p>During the spring survey we will revisit the same sites with a new group of students and compare the results with last winter's field notes.</p>`;
function html(body: string) {
  return `<!doctype html><html lang="en"><head><title>Coastal journal</title></head><body>${body}</body></html>`;
}
const fixtures = new Map([
  [
    "/article",
    html(`<header>${noise[0]}</header><nav>${noise[1]}</nav>
    <main><article><h1>Winter bird census</h1>${prose}</article></main>
    <aside>${noise[2]}</aside><footer>${noise[3]}</footer>`),
  ],
  [
    "/spa",
    html(`<main id="app"></main><script>
    window.addEventListener('load', () => {
      const count = [12, 18, 7].reduce((a, b) => a + b);
      document.getElementById('app').innerHTML = '<article><h1>Daily report</h1><p>Today we counted ' + count + ' shorebirds across three sites during the morning census.</p></article>';
    });</script>`),
  ],
  [
    "/dense",
    html(
      `<main><h1>Survey records</h1><ol>${Array.from({ length: 1000 }, (_, i) => `<li>Station ${i + 1} recorded high tide</li>`).join("")}</ol></main>`,
    ),
  ],
]);
const paths = Array.from({ length: 30 }, (_, i) => `/reports/${i}`);
for (const [i, path] of paths.entries()) {
  const links = Array.from({ length: i === 0 ? 29 : 3 }, (_, j) => {
    const next = (i + j + 1) % paths.length;
    return `<a href="${paths[next]}">Station ${next}</a>`;
  }).join(" ");
  fixtures.set(
    path,
    html(
      `<main><article><h1>Survey report ${i}</h1><p>Site ${i} recorded ${i + 20} visitors.</p>${prose}</article></main><nav>${links}</nav>`,
    ),
  );
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const body = fixtures.get(new URL(request.url).pathname);
    return body
      ? new Response(body, {
          headers: { "content-type": "text/html; charset=utf-8" },
        })
      : new Response(null, { status: 404 });
  },
});
const base = server.url.origin;
const dir = mkdtempSync(`${Bun.env.TMPDIR || "/tmp"}/obx-ab-`);
const guard = `${dir}/unexpected-browser.ts`;
const marker = `${dir}/spawned`;
const round = (ms: number) => Number(ms.toFixed(3));

async function run(side: Side, args: string[]) {
  const cwd = mkdtempSync(`${dir}/run-`);
  const checkSpawns = side === "new" && args[0] !== "get";
  const env = {
    PATH: Bun.env.PATH,
    HOME: cwd,
    TMPDIR: cwd,
    XDG_STATE_HOME: cwd,
    OBX_OUT_DIR: `${cwd}/out`,
    OBSCURA_BIN: checkSpawns ? guard : engines[side],
  };
  const start = performance.now();
  const child = Bun.spawn(
    [cli[side], ...args, "--json", "--allow-private-network"],
    {
      cwd,
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 120000,
    },
  );
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const ms = performance.now() - start;
  if (checkSpawns && (await Bun.file(marker).exists()))
    throw Error(`Unexpected browser launch during ${args[0]}`);
  if (code !== 0)
    throw Error(
      `${side} ${args.join(" ")} exited ${code}: ${stderr.slice(-500)} ${stdout.slice(0, 500)}`,
    );
  return { ms, data: JSON.parse(stdout).data };
}

async function gets(path: string, labels: string[], flags: string[] = []) {
  const variants: (Side | "full")[] =
    path === "/article" ? ["new", "full", "legacy"] : sides;
  const samples = new Map<string, number[]>();
  const removed = new Map<string, number>();
  for (let trial = 0; trial < 3; trial++) {
    for (let j = 0; j < variants.length; j++) {
      const variant = variants[(trial + j) % variants.length];
      const { ms, data } = await run(variant === "full" ? "new" : variant, [
        "get",
        base + path,
        "--max-chars",
        "0",
        ...(variant === "full" ? ["--full"] : flags),
      ]);
      const content: string = data.content;
      const missing = labels.filter((label) => !content.includes(label));
      if (missing.length)
        throw Error(
          `${variant} ${path} missing ${missing.length} labels: ${missing[0]}`,
        );
      const count = noise.filter((label) => !content.includes(label)).length;
      if (removed.has(variant) && removed.get(variant) !== count)
        throw Error(`Inconsistent output for ${variant} ${path}`);
      removed.set(variant, count);
      samples.set(variant, [...(samples.get(variant) ?? []), round(ms)]);
    }
  }
  for (const [variant, times] of samples) {
    console.log(
      JSON.stringify({
        path,
        variant,
        times,
        medianMs: times.toSorted((a, b) => a - b)[1],
        preserved: labels.length,
        removed: path === "/article" ? removed.get(variant) : undefined,
      }),
    );
  }
}

interface Row {
  url: string;
  ok?: boolean;
  success?: boolean;
  content?: string;
  file?: string;
  acquisitionMode?: string;
}
async function bulk(side: Side, command: "batch" | "crawl") {
  const batch = command === "batch";
  const count = batch ? 10 : 30;
  const args = batch
    ? ["batch", `${dir}/urls.txt`]
    : [
        "crawl",
        base + paths[0],
        ...(side === "new"
          ? ["--max-pages", "30", "--max-depth", "2"]
          : ["--limit", "30", "--depth", "2", "--wait"]),
      ];
  const { ms, data } = await run(side, [...args, "--concurrency", "4"]);
  let rows: Row[] = data.items ?? data.results;
  if (side === "legacy" && !batch) {
    const manifest = await Bun.file(data.manifest).text();
    rows = manifest
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  }
  const seen = new Set<string>();
  for (const row of rows) {
    const i = paths.findIndex((path) => base + path === row.url);
    const content = row.file
      ? await Bun.file(`${data.runDir}/${row.file}`).text()
      : row.content;
    if (
      i < 0 ||
      i >= count ||
      !(row.ok ?? row.success) ||
      !content?.includes(`Site ${i} recorded ${i + 20} visitors`)
    )
      throw Error(`Invalid ${side} ${command} result for ${row.url}`);
    if (side === "new" && row.acquisitionMode !== "http-html")
      throw Error(`Unexpected ${row.acquisitionMode} for ${row.url}`);
    seen.add(row.url);
  }
  if (rows.length !== count || seen.size !== count)
    throw Error(
      `${side} ${command}: ${seen.size} unique pages in ${rows.length} rows`,
    );
  console.log(
    JSON.stringify({
      command,
      side,
      ms: round(ms),
      unique: seen.size,
      pagesPerSecond: round((seen.size * 1000) / ms),
      browserSpawns: side === "new" ? 0 : undefined,
    }),
  );
}

try {
  // A launch through OBSCURA_BIN leaves evidence even if the CLI catches the error.
  await Bun.write(
    guard,
    `#!/usr/bin/env bun\nawait Bun.write(${JSON.stringify(marker)}, "spawned");\nprocess.exit(1);\n`,
  );
  chmodSync(guard, 0o700);
  await Bun.write(
    `${dir}/urls.txt`,
    paths
      .slice(0, 10)
      .map((path) => base + path)
      .join("\n") + "\n",
  );
  await gets("/article", required);
  await gets("/spa", ["Today we counted 37 shorebirds"]);
  await gets(
    "/dense",
    Array.from(
      { length: 1000 },
      (_, i) => `Station ${i + 1} recorded high tide`,
    ),
    ["--js"],
  );
  for (const side of sides) await bulk(side, "batch");
  for (const side of sides) await bulk(side, "crawl");
} finally {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
}
