import { StateDatabase } from "@obx/core";
import { parse } from "../lib/args";
import { usage } from "../lib/out";
import { stringify } from "../lib/present";
import { status } from "./engine";
export const help = "obx doctor [--state-path path] [--json]";
export async function run(args: string[]) {
  const { positionals, values: f } = parse(args, {});
  if (positionals.length) usage(help);
  const state = new StateDatabase(f["state-path"]);
  let healthy = false;
  try {
    healthy =
      state.db.query<{ quick_check: string }, []>("PRAGMA quick_check").get()
        ?.quick_check === "ok";
  } catch {
    /* Report unhealthy state alongside other checks. */
  } finally {
    state.close();
  }
  const engine = await status().catch(() => null);
  let playwright: string | undefined;
  try {
    const path = Bun.resolveSync(
      "playwright-core/package.json",
      Bun.resolveSync("@obx/core", import.meta.dir),
    );
    playwright = (await Bun.file(path).json()).version;
  } catch {
    /* Missing dependency. */
  }
  const env = Object.fromEntries(
    ["EXA_API_KEY", "FIRECRAWL_API_KEY", "TINYFISH_API_KEY", "SEARXNG_URL"].map(
      (key) => [key, !!Bun.env[key]],
    ),
  );
  const bun = {
    version: Bun.version,
    supported: Bun.semver.satisfies(Bun.version, ">=1.4.5"),
  };
  const data = {
    bun,
    engine,
    playwrightCore: playwright ?? null,
    sqlite: { path: state.path, healthy },
    env,
  };
  const ok = bun.supported && engine && playwright && healthy;
  return {
    data,
    text: stringify(data),
    exit: ok ? 0 : 1,
    error: ok
      ? undefined
      : { code: "DOCTOR_FAILED", message: "Local setup check failed" },
  };
}
