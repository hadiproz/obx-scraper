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
    outcome TEXT CHECK(outcome IN ('ok','partial','failed')),
    result BLOB, UNIQUE(run_id,dedup)
  ) STRICT;
  CREATE INDEX frontier ON requests(run_id,state,depth,seq);
  CREATE TABLE action_tickets (
    ticket_id TEXT PRIMARY KEY, kind TEXT NOT NULL, started_at INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('started','confirmed','ACTION_UNCERTAIN'))
  ) STRICT;
`,
  `CREATE TABLE crawl_seeds (
    run_id TEXT PRIMARY KEY REFERENCES runs ON DELETE CASCADE,
    origin TEXT NOT NULL
  ) STRICT;`,
  `CREATE INDEX requests_ordered ON requests(run_id,seq);`,
];

export interface PruneStats {
  runs: number;
  cache: number;
  tickets: number;
  hints: number;
}

const DAY_MS = 86_400_000;
const BATCH_TTL_MS = DAY_MS;
const RUN_TTL_MS = 7 * DAY_MS;
const ABANDONED_RUN_TTL_MS = DAY_MS;
const CACHE_TTL_MS = 7 * DAY_MS;
const TICKET_TTL_MS = 7 * DAY_MS;
const HINT_TTL_MS = 30 * DAY_MS;
const MAX_FINISHED_RUNS = 20;
const MAX_CACHE_ENTRIES = 200;

function pruneDb(db: Database, now = Date.now()): PruneStats {
  const stats = db
    .transaction((): PruneStats => {
      const r1 = db
        .query(
          "DELETE FROM runs WHERE kind='batch' AND status!='running' AND updated_at<=?",
        )
        .run(now - BATCH_TTL_MS).changes;
      const r2 = db
        .query("DELETE FROM runs WHERE status!='running' AND updated_at<=?")
        .run(now - RUN_TTL_MS).changes;
      const rAbandoned = db
        .query("DELETE FROM runs WHERE status='running' AND updated_at<=?")
        .run(now - ABANDONED_RUN_TTL_MS).changes;
      const r3 = db
        .query(
          `DELETE FROM runs WHERE run_id IN (
            SELECT run_id FROM runs WHERE status!='running'
            AND NOT (kind='crawl' AND (status IN ('cancelled','paused') OR EXISTS (
              SELECT 1 FROM requests WHERE requests.run_id=runs.run_id AND state IN ('pending','leased')
            )))
            ORDER BY updated_at DESC, rowid DESC LIMIT -1 OFFSET ?)`,
        )
        .run(MAX_FINISHED_RUNS).changes;
      const c1 = db
        .query("DELETE FROM cache WHERE saved<=?")
        .run(now - CACHE_TTL_MS).changes;
      const c2 = db
        .query(
          "DELETE FROM cache WHERE key IN (SELECT key FROM cache ORDER BY saved DESC LIMIT -1 OFFSET ?)",
        )
        .run(MAX_CACHE_ENTRIES).changes;
      const tickets = db
        .query(
          `DELETE FROM action_tickets
          WHERE started_at<=? AND NOT EXISTS (
            SELECT 1 FROM requests
            JOIN runs USING(run_id)
            WHERE runs.status='running'
              AND (action_tickets.ticket_id=requests.record_id
                OR action_tickets.ticket_id GLOB requests.record_id || '/*')
          )`,
        )
        .run(now - TICKET_TTL_MS).changes;
      const hints = db
        .query("DELETE FROM hints WHERE verified<=?")
        .run(now - HINT_TTL_MS).changes;
      return {
        runs: r1 + r2 + rAbandoned + r3,
        cache: c1 + c2,
        tickets,
        hints,
      };
    })
    .immediate();
  if (stats.runs + stats.cache + stats.tickets + stats.hints > 0)
    db.run("PRAGMA incremental_vacuum(64);");
  return stats;
}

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
      "PRAGMA auto_vacuum=INCREMENTAL; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA cache_size=-2048;",
    );
    db.transaction(() => {
      const version = db
        .query<{ user_version: number }, []>("PRAGMA user_version")
        .get()!.user_version;
      if (version > migrations.length)
        throw new Error("Newer obx database schema");
      for (let i = version; i < migrations.length; i++)
        db.run(`${migrations[i]} PRAGMA user_version=${i + 1};`);
      const columns = db
        .query<{ name: string }, []>("PRAGMA table_info(requests)")
        .all();
      if (!columns.some(({ name }) => name === "outcome"))
        db.run(
          "ALTER TABLE requests ADD COLUMN outcome TEXT CHECK(outcome IN ('ok','partial','failed'))",
        );
    }).immediate();
    pruneDb(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export class StateDatabase {
  private handle?: Database;
  private closed = false;
  private lastPrunedAt = 0;
  constructor(
    readonly path = join(
      Bun.env.XDG_STATE_HOME || join(Bun.env.HOME!, ".local/state"),
      "obx/state.sqlite",
    ),
  ) {}
  get db() {
    if (this.closed) throw new Error("State database is closed");
    if (!this.handle) {
      this.handle = open(this.path);
      this.lastPrunedAt = Date.now();
    }
    return this.handle;
  }
  prune(now = Date.now(), compact = false): PruneStats {
    const stats = pruneDb(this.db, now);
    this.lastPrunedAt = now;
    if (compact) {
      this.db.run("PRAGMA wal_checkpoint(TRUNCATE);");
      this.db.run("VACUUM;");
    }
    return stats;
  }
  maybePrune(now = Date.now(), intervalMs = 5 * 60_000) {
    if (now - this.lastPrunedAt < intervalMs) return;
    this.prune(now);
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
