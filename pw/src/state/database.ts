import { Database } from "bun:sqlite";
import { closeSync, constants, fchmodSync, mkdirSync, openSync } from "node:fs";
import { dirname, join } from "node:path";

const migrations = [
  `
  CREATE TABLE hints (
    origin TEXT, route TEXT, action TEXT, identity TEXT, fingerprint TEXT NOT NULL,
    verified INTEGER NOT NULL, used INTEGER NOT NULL,
    PRIMARY KEY(origin,route,action,identity)
  ) STRICT;
  CREATE INDEX hint_age ON hints(used);
  CREATE TABLE cache (key TEXT PRIMARY KEY, saved INTEGER NOT NULL, result BLOB NOT NULL) STRICT;
  CREATE TABLE runs (
    run_id TEXT PRIMARY KEY, kind TEXT NOT NULL, config_json TEXT NOT NULL,
    status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    owner TEXT NOT NULL, seeded INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE TABLE requests (
    seq INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs ON DELETE CASCADE,
    record_id TEXT NOT NULL UNIQUE, dedup TEXT NOT NULL, url TEXT NOT NULL,
    depth INTEGER NOT NULL, anchor TEXT NOT NULL, idx INTEGER,
    state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN
      ('pending','leased','materialized','committed','acknowledged','failed')),
    result BLOB, UNIQUE(run_id,dedup)
  ) STRICT;
  CREATE INDEX frontier ON requests(run_id,state,depth,seq);
  CREATE TABLE action_tickets (
    ticket_id TEXT PRIMARY KEY, kind TEXT NOT NULL, started_at INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('started','confirmed','ACTION_UNCERTAIN'))
  ) STRICT;
`,
];

function open(path: string) {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const fd = openSync(
      path,
      constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      fchmodSync(fd, 0o600);
    } finally {
      closeSync(fd);
    }
  }
  const db = new Database(path, { create: true, strict: true });
  try {
    db.run(
      "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA cache_size=-2048;",
    );
    db.transaction(() => {
      const version = db
        .query<{ user_version: number }, []>("PRAGMA user_version")
        .get()!.user_version;
      if (version > migrations.length)
        throw new Error("Newer obx database schema");
      for (let i = version; i < migrations.length; i++)
        db.run(`${migrations[i]} PRAGMA user_version=${i + 1};`);
    }).immediate();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export class StateDatabase {
  private handle?: Database;
  private closed = false;
  constructor(
    readonly path = join(
      Bun.env.XDG_STATE_HOME || join(Bun.env.HOME!, ".local/state"),
      "obx/state.sqlite",
    ),
  ) {}
  get db() {
    if (this.closed) throw new Error("State database is closed");
    return (this.handle ??= open(this.path));
  }
  close() {
    this.closed = true;
    this.handle?.close();
  }
}

export function digest(value: unknown) {
  return new Bun.CryptoHasher("sha256")
    .update(JSON.stringify(value))
    .digest("hex");
}
