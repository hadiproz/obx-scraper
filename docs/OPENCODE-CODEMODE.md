# In-process obx tools for OpenCode v2

`cli/src/opencode-adapter.ts` exports `createObxCodeModeTools(runtimeConfig)`. The adapter uses the workspace's `@obx/core` and structural plugin types. The host supplies `@opencode/plugin`. No new dependency is needed.

## Switch the global plugin

Install the workspace dependencies with `bun install` and check `bin/obx doctor` from the repository. Run `bin/obx engine install` if the engine is missing. When switching, keep a backup outside the plugin directory and replace the contents of `~/.config/opencode/plugins/obx-get.ts` with the following wrapper. Adjust the absolute import if the checkout moves.

```ts
import { Plugin } from "@opencode/plugin";
import { createObxCodeModeTools } from "/home/hadiproz/obx-scraper/cli/src/opencode-adapter.ts";

export default Plugin.define({
  id: "obx-get",
  async setup(ctx) {
    const obx = createObxCodeModeTools({ idleTimeoutMs: 300_000 });
    await ctx.tool.transform((editor) => {
      editor.namespace(obx.namespace);
      for (const tool of obx.tools(ctx.permission)) editor.add(tool);
    });
    return obx.close;
  },
});
```

The factory belongs in `setup` so every catalog transform and concurrent invocation shares one lazy runtime promise. Calls execute directly in Bun without spawning the CLI. Browser escalation starts the local engine on demand. The browser connection closes after five idle minutes. Unloading the plugin closes the runtime and SQLite handle. To roll back, restore the backup and use `/reload`.

## Permissions and output

All four tools use the `obx` namespace and `codemode: { pinned: true, idempotent: true }`. The adapter returns structured `output` for composition and text `content` for display. It limits responses to 5 MiB. Single-page timeout is in seconds, default 30, range 1–120.

- `get` accepts `url`, `format`, `query`, `schema`, `onlyMainContent` and `timeout`. The result includes `content`, `status`, `metadata` and any highlights or extracted JSON.
- `search` returns `engine`, `level`, `results` and fallback warnings. It asks for `webfetch` on each applicable search endpoint. Denial stops the chain. The adapter keeps this call search-only so each subsequent page read has its own permission check.
- `map` checks the supplied root URL and returns `{ urls }` from same-origin links and sitemaps.
- `batch` checks every target before starting the job and returns ordered page objects. Use `ok` to distinguish individual failures.

The permission assertion carries the session, agent and tool-call source. It strips fragments, rejects embedded credentials and non-HTTP(S) schemes, and scopes saved permission to the origin. The core retains its default private-network restrictions. Provider keys stay in the host environment. Configured keyed tiers may consume quota after free tiers fail.

## Verify the switch

Use `/reload` and check that Code Mode lists all four tools. In one `execute` call, try the following with a permitted query and URLs.

```js
const { results } = await tools.obx.search({ query: "Bun runtime", top: 3 });
const pages = await tools.obx.batch({
  urls: results.map((hit) => hit.url),
  query: "runtime",
});
return pages.filter((p) => p.ok).map((p) => [p.url, p.highlights]);
```

Run `bun test cli/test/adapter.test.ts` from the checkout for local coverage of denial, fragment handling, structured output and shared calls without installing the plugin.
