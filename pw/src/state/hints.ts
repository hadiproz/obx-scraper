import type { Fingerprint } from "../targets/fingerprint";
import { digest, type StateDatabase } from "./database";

export interface HintKey {
  origin: string;
  routeKey: string;
  actionKind: string;
  identityKey: string;
}
const ttl = 30 * 86400000;
function params(key: HintKey) {
  return [
    new URL(key.origin).origin,
    digest(key.routeKey),
    digest(key.actionKind),
    digest(key.identityKey),
  ] as const;
}

export function lookupHint(
  state: StateDatabase,
  key: HintKey,
  now = Date.now(),
): Fingerprint | undefined {
  const row = state.db
    .query<
      { fingerprint: string },
      [number, string, string, string, string, number]
    >(
      `UPDATE hints SET used=? WHERE origin=? AND route=? AND action=? AND identity=? AND verified>? RETURNING fingerprint`,
    )
    .get(now, ...params(key), now - ttl);
  if (row) return JSON.parse(row.fingerprint);
}

export function saveHint(
  state: StateDatabase,
  key: HintKey,
  fp: Fingerprint,
  now = Date.now(),
) {
  const db = state.db;
  const { tag, role, id, name, testId, ariaLabel, label, text, context } = fp;
  const safe = JSON.stringify({
    tag,
    role,
    id,
    name,
    testId,
    ariaLabel,
    label,
    text,
    context,
  });
  db.transaction(() => {
    db.query("DELETE FROM hints WHERE verified<=?").run(now - ttl);
    db.query("INSERT OR REPLACE INTO hints VALUES (?,?,?,?,?,?,?)").run(
      ...params(key),
      safe,
      now,
      now,
    );
    db.run(
      "DELETE FROM hints WHERE rowid IN (SELECT rowid FROM hints ORDER BY used DESC,rowid DESC LIMIT -1 OFFSET 1000)",
    );
  }).immediate();
}
