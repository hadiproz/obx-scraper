import { runBrowseDaemon, type DaemonConfig } from "./daemon";

const raw = Bun.env.OBX_DAEMON_CONFIG;
if (!raw) {
  console.error("Missing OBX_DAEMON_CONFIG");
  process.exit(2);
}

const config = JSON.parse(raw) as DaemonConfig;
await runBrowseDaemon(config);
