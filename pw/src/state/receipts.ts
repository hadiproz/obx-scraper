import { deserialize, serialize } from "bun:jsc";
import { ObxError } from "../runtime/deadline";
import type { StateDatabase } from "./database";

export function attempted(state: StateDatabase, ticket: string) {
  return !!state.db
    .query("SELECT 1 FROM action_tickets WHERE ticket_id=?")
    .get(ticket);
}

export function startAction(
  state: StateDatabase,
  ticket: string,
  kind: string,
) {
  const result = state.db
    .query("INSERT OR IGNORE INTO action_tickets VALUES (?,?,?,'started')")
    .run(ticket, kind, Date.now());
  if (!result.changes)
    throw new ObxError("ACTION_UNCERTAIN", "Mutation already attempted");
}
export function finishAction(
  state: StateDatabase,
  ticket: string,
  confirmed: boolean,
) {
  state.db
    .query(
      "UPDATE action_tickets SET state=? WHERE ticket_id=? AND state='started'",
    )
    .run(confirmed ? "confirmed" : "ACTION_UNCERTAIN", ticket);
}

export interface Work {
  record_id: string;
  seq: number;
  url: string;
  depth: number;
  idx: number | null;
  anchor: string;
}
export interface JobStatus {
  runId: string;
  status: "running" | "cancelled" | "completed" | "failed";
  pending: number;
  leased: number;
  committed: number;
  acknowledged: number;
  failed: number;
  counts: {
    total: number;
    pending: number;
    ok: number;
    partial: number;
    failed: number;
  };
}

export class Receipts<T> {
  readonly owner = crypto.randomUUID();
  readonly db;
  private readonly state: StateDatabase;
  constructor(
    state: StateDatabase,
    readonly runId: string,
    kind: "batch" | "crawl",
    config: string,
  ) {
    this.state = state;
    const db = (this.db = state.db);
    db.transaction(() => {
      const now = Date.now();
      const row = db
        .query<{ kind: string; config_json: string }, [string]>(
          "SELECT kind,config_json FROM runs WHERE run_id=?",
        )
        .get(runId);
      if (!row) {
        db.query(
          "INSERT INTO runs(run_id,kind,config_json,status,created_at,updated_at,owner) VALUES (?,?,?,'running',?,?,?)",
        ).run(runId, kind, config, now, now, this.owner);
        return;
      }
      if (row.kind !== kind || row.config_json !== config)
        throw new ObxError("RUN_CONFLICT", "Run configuration differs");
      db.query(
        "UPDATE runs SET owner=?,status='running',updated_at=? WHERE run_id=?",
      ).run(this.owner, now, runId);
      db.query(
        "UPDATE requests SET state='pending' WHERE run_id=? AND state='leased'",
      ).run(runId);
    }).immediate();
  }

  assertOwner() {
    if (
      !this.db
        .query(
          "SELECT 1 FROM runs WHERE run_id=? AND owner=? AND status='running'",
        )
        .get(this.runId, this.owner)
    )
      throw new ObxError("RUN_REPLACED", "Run ownership changed");
  }

  get seeded() {
    return !!this.db
      .query("SELECT 1 FROM runs WHERE run_id=? AND seeded=1")
      .get(this.runId);
  }

  enqueue(url: string, depth = 0, anchor = "", index?: number) {
    this.db
      .query(
        `INSERT INTO requests(run_id,record_id,dedup,url,depth,anchor,idx) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(run_id,dedup) DO UPDATE SET depth=excluded.depth,anchor=excluded.anchor
      WHERE requests.state='pending' AND (excluded.depth<requests.depth OR
        (excluded.depth=requests.depth AND requests.anchor='' AND excluded.anchor!=''))`,
      )
      .run(
        this.runId,
        crypto.randomUUID(),
        index === undefined ? url : String(index),
        url,
        depth,
        anchor,
        index ?? null,
      );
  }

  seed(insert: () => void) {
    this.db
      .transaction(() => {
        this.assertOwner();
        if (this.seeded) return;
        insert();
        this.db
          .query("UPDATE runs SET seeded=1 WHERE run_id=?")
          .run(this.runId);
      })
      .immediate();
  }

  commit(
    work: Work,
    item: T,
    outcome: "ok" | "partial" | "failed",
    discover: () => void,
  ) {
    const bytes = new Uint8Array(serialize(item));
    this.db
      .transaction(() => {
        this.assertOwner();
        const updated = this.db
          .query(
            "UPDATE requests SET result=?,outcome=?,state='materialized' WHERE record_id=? AND state='leased'",
          )
          .run(bytes, outcome, work.record_id);
        if (!updated.changes) throw new Error("Missing lease");
        discover();
        this.db
          .query(
            "UPDATE requests SET state='committed' WHERE record_id=? AND state='materialized'",
          )
          .run(work.record_id);
        this.db
          .query("UPDATE runs SET updated_at=? WHERE run_id=?")
          .run(Date.now(), this.runId);
      })
      .immediate();
  }

  next(after: number, ordered: boolean): { seq: number; item: T } | undefined {
    this.assertOwner();
    const row = this.db
      .query<{ seq: number; result: Uint8Array | null }, [string, number]>(
        `SELECT seq,result FROM requests WHERE run_id=? AND seq>? AND ${ordered ? "state!='acknowledged'" : "state IN ('committed','failed')"} ORDER BY seq LIMIT 1`,
      )
      .get(this.runId, after);
    if (row?.result) return { seq: row.seq, item: deserialize(row.result) };
  }

  ack(recordId: string) {
    const row = this.db
      .query(
        `UPDATE requests SET state='acknowledged',result=NULL WHERE run_id=? AND record_id=? AND state IN ('committed','failed','acknowledged') AND EXISTS (SELECT 1 FROM runs WHERE run_id=? AND owner=?)`,
      )
      .run(this.runId, recordId, this.runId, this.owner);
    if (!row.changes)
      throw new ObxError("INVALID_RECEIPT", "Unknown or incomplete receipt");
  }

  status(): JobStatus {
    const row = this.db
      .query<
        Omit<JobStatus, "counts"> & {
          total: number;
          ready: number;
          ok: number;
          partial: number;
          outcomeFailed: number;
        },
        [string]
      >(
        `SELECT run_id AS runId,status,
       count(r.seq) total,
       count(r.seq) FILTER(WHERE r.state='pending') pending,count(r.seq) FILTER(WHERE r.state='leased') leased,
       count(r.seq) FILTER(WHERE r.state='committed') committed,count(r.seq) FILTER(WHERE r.state='acknowledged') acknowledged,
       count(r.seq) FILTER(WHERE r.state IN ('pending','leased')) ready,
       count(r.seq) FILTER(WHERE r.outcome='ok') ok,
       count(r.seq) FILTER(WHERE r.outcome='partial') partial,
       count(r.seq) FILTER(WHERE r.outcome='failed') outcomeFailed
       FROM runs LEFT JOIN requests AS r USING(run_id) WHERE runs.run_id=? GROUP BY runs.run_id`,
      )
      .get(this.runId);
    if (!row) throw new ObxError("INVALID_RUN", "Unknown run ID");
    return {
      runId: row.runId,
      status: row.status,
      pending: row.pending,
      leased: row.leased,
      committed: row.committed,
      acknowledged: row.acknowledged,
      failed: row.outcomeFailed,
      counts: {
        total: row.total,
        pending: row.ready,
        ok: row.ok,
        partial: row.partial,
        failed: row.outcomeFailed,
      },
    };
  }

  end(status: JobStatus["status"]) {
    this.db
      .transaction(() => {
        const changed = this.db
          .query(
            "UPDATE runs SET status=?,updated_at=? WHERE run_id=? AND owner=? AND status='running'",
          )
          .run(status, Date.now(), this.runId, this.owner);
        if (changed.changes)
          this.db
            .query(
              "UPDATE requests SET state='pending' WHERE run_id=? AND state='leased'",
            )
            .run(this.runId);
      })
      .immediate();
    this.stateMaybePrune();
  }

  private stateMaybePrune() {
    // Keep routine maintenance outside the run-ending SQLite transaction.
    this.state.maybePrune();
  }
}
