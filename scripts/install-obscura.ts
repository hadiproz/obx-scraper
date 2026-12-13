#!/usr/bin/env bun

const DEFAULT_VERSION = "v0.2.9";
const RELEASE_BASE = "https://github.com/h4ckf0r0day/obscura/releases/download";
const variants = [
  "stealth",
  "no-render-stealth",
  "webgl-preview",
  "standard",
  "no-render",
] as const;
type Variant = (typeof variants)[number];

function fail(message: string): never {
  console.error(`install-obscura: ${message}`);
  process.exit(1);
}

function parseArgs(args: string[]) {
  const options = {
    version: DEFAULT_VERSION,
    variant: "stealth" as Variant,
    dest: Bun.env.OBX_BIN_DIR ?? `${import.meta.dir}/../.bin`,
    force: false,
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--force") options.force = true;
    else if (arg === "--version" || arg === "--variant" || arg === "--dest") {
      const value = args[++i];
      if (!value || value.startsWith("--")) fail(`expected value after ${arg}`);
      if (arg === "--version") options.version = value;
      if (arg === "--variant") {
        if (!variants.includes(value as Variant))
          fail(`unsupported variant ${value}; choose ${variants.join(", ")}`);
        options.variant = value as Variant;
      }
      if (arg === "--dest") options.dest = value;
    } else fail(`unknown argument ${arg}`);
  }
  if (!/^v\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(options.version))
    fail(`invalid version tag ${options.version}`);
  return options;
}

function platformAsset(variant: Variant) {
  const os = (
    { linux: "linux", darwin: "macos", win32: "windows" } as Record<
      string,
      string
    >
  )[process.platform];
  const arch = ({ x64: "x86_64", arm64: "aarch64" } as Record<string, string>)[
    process.arch
  ];
  if (!os || !arch)
    fail(`unsupported platform ${process.platform}/${process.arch}`);
  if (os === "windows" && arch !== "x86_64")
    fail("Windows is supported only on x86_64");
  if (variant === "webgl-preview") {
    if (os !== "linux" || arch !== "x86_64")
      fail("webgl-preview is available only on Linux x86_64");
    return "obscura-x86_64-linux-webgl-preview.tar.gz";
  }
  const stem = `obscura-${arch}-${os}`;
  const suffix = variant === "standard" ? "" : `-${variant}`;
  return `${stem}${suffix}.${os === "windows" ? "zip" : "tar.gz"}`;
}

async function run(command: string[], options: { cwd?: string } = {}) {
  const child = Bun.spawn(command, {
    cwd: options.cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (exitCode !== 0)
    fail(`${command[0]} exited ${exitCode}: ${stderr || stdout}`);
  return stdout.trim();
}

const options = parseArgs(Bun.argv.slice(2));
const asset = platformAsset(options.variant);
const dest = options.dest.startsWith("/")
  ? options.dest
  : `${import.meta.dir}/../${options.dest}`;
const binaryName = process.platform === "win32" ? "obscura.exe" : "obscura";
const workerName =
  process.platform === "win32" ? "obscura-worker.exe" : "obscura-worker";
const binaryPath = `${dest}/${binaryName}`;
const metadataPath = `${dest}/.installed.json`;

try {
  const current = (await Bun.file(metadataPath)
    .json()
    .catch(() => null)) as {
    version?: string;
    variant?: string;
    asset?: string;
  } | null;
  if (
    !options.force &&
    current?.version === options.version &&
    current.variant === options.variant &&
    current.asset === asset &&
    (await Bun.file(binaryPath).exists())
  ) {
    await run([binaryPath, "--version"]);
    console.log(
      `obscura ${options.version} (${options.variant}) already installed at ${dest}`,
    );
    process.exit(0);
  }

  const base = `${RELEASE_BASE}/${options.version}`;
  const [sumsResponse, archiveResponse] = await Promise.all([
    fetch(`${base}/SHA256SUMS`),
    fetch(`${base}/${asset}`),
  ]);
  if (!sumsResponse.ok)
    fail(`SHA256SUMS download failed: HTTP ${sumsResponse.status}`);
  if (!archiveResponse.ok)
    fail(`${asset} download failed: HTTP ${archiveResponse.status}`);
  const sums = await sumsResponse.text();
  const entry = sums
    .split(/\r?\n/)
    .map((line) => line.trim().match(/^([a-fA-F0-9]{64})\s+\*?(\S+)$/))
    .find((match) => match?.[2] === asset);
  if (!entry) fail(`SHA256SUMS has no entry for ${asset}`);
  const archive = new Uint8Array(await archiveResponse.arrayBuffer());
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(archive);
  const sha256 = hasher.digest("hex");
  if (sha256.toLowerCase() !== entry[1].toLowerCase())
    fail(`SHA-256 mismatch for ${asset}: expected ${entry[1]}, got ${sha256}`);

  await Bun.$`mkdir -p ${dest}`;
  const archivePath = `${dest}/${asset}`;
  await Bun.write(archivePath, archive);
  if (asset.endsWith(".zip"))
    await run(["unzip", "-o", archivePath, binaryName, workerName, "-d", dest]);
  else
    await run(["tar", "-xzf", archivePath, "-C", dest, binaryName, workerName]);
  await Bun.$`chmod 0755 ${binaryPath} ${dest}/${workerName}`;
  const versionOutput = await run([binaryPath, "--version"]);
  if (!versionOutput.includes(options.version.slice(1)))
    fail(`installed binary reported unexpected version: ${versionOutput}`);
  await Bun.write(
    metadataPath,
    `${JSON.stringify({ version: options.version, variant: options.variant, asset, sha256, installedAt: new Date().toISOString() }, null, 2)}\n`,
  );
  await Bun.$`rm -f ${archivePath}`;
  console.log(
    `Installed obscura ${options.version} (${options.variant}) at ${dest}; sha256=${sha256}`,
  );
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
