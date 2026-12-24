import { version } from "../package.json";

const commands = {
  get: () => import("./commands/get"),
  browse: () => import("./commands/browse"),
  search: () => import("./commands/search"),
  map: () => import("./commands/map"),
  batch: () => import("./commands/batch"),
  crawl: () => import("./commands/crawl"),
  shot: () => import("./commands/shot"),
  engine: () => import("./commands/engine"),
  identity: () => import("./commands/identity"),
  doctor: () => import("./commands/doctor"),
};
const [name, ...args] = Bun.argv.slice(2);
if (name === "--version" || name === "-V") console.log(version);
else if (!name || ["--help", "-h", "help"].includes(name))
  console.log(`obx ${version} — local web extraction and search

Usage: obx <command> [options]
  get <url>           Extract a page, schema or highlights
  browse <cmd>        Interactive warm Obscura browser session
  search <keywords>   Search the web, optionally read hits locally
  map <domain>        Discover links and sitemaps
  batch <url...|file|-> Read URLs in input order
  crawl <url|runId>   Crawl or resume a saved run
  shot <url>          Capture PNG or PDF
  engine install|status|update
  identity add|list|rm
  doctor              Check local setup

Use obx <command> --help for options and --json for structured output.`);
else {
  const { emit, failure } = await import("./lib/out");
  const json = args.includes("--json");
  const ndjson = ["batch", "crawl"].includes(name) && args.includes("--ndjson");
  let output: import("./lib/out").Output | undefined;
  try {
    if (!Object.hasOwn(commands, name))
      throw Object.assign(new Error("Unknown command. Run obx --help"), {
        code: "USAGE",
      });
    const command = await commands[name as keyof typeof commands]();
    if (args.includes("--help") || args.includes("-h"))
      console.log(command.help);
    else {
      output = await command.run(args);
      await emit(name, json, output, ndjson);
    }
  } catch (error) {
    await output?.onDeliveryFailure?.();
    await emit(name, json, failure(error), ndjson);
  }
}
