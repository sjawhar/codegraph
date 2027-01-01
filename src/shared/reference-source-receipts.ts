import { QueryBuilder } from '../db/queries';
import { registerReplayFunction, type SqliteDatabase } from '../db/sqlite-adapter';
import { ReferenceResolver } from '../resolution';
import { createYielder } from '../resolution/cooperative-yield';
import { ReplayInputChecks, type SourceReadVerifier } from './witnesses';

const RECEIPTS = 'reference_group_source_receipts';
const CHECKS = 'reference_group_check';

/** Certify direct text probes against the same verified bytes as the manifest. */
export async function sealReferenceSourceReceipts(
  db: SqliteDatabase, root: string, inputs: ReadonlyMap<string, string>,
  verifyBytes: SourceReadVerifier,
): Promise<void> {
  if (!db.prepare('SELECT 1 FROM main.sqlite_schema WHERE name = ? AND type = ?').get(CHECKS, 'table')) return;
  const checks = new ReplayInputChecks(root, verifyBytes);
  const resolver = new ReferenceResolver(root, new QueryBuilder(db), checks);
  const probes = db.prepare(`SELECT DISTINCT c.probe, c.digest, f.path FROM main.${CHECKS} c
    JOIN main.files f ON f.path = json_extract(c.probe, '$[1][0]')
    WHERE json_extract(c.probe, '$[0]') IN ('readFile', 'getFileLines')
      AND json_array_length(c.probe, '$[1]') = 1 ORDER BY f.path, c.probe`);
  const maybeYield = createYielder();
  db.exec('BEGIN');
  try {
    db.exec(`CREATE TABLE main.${RECEIPTS} (
      probe TEXT NOT NULL, digest TEXT NOT NULL, path TEXT NOT NULL, input_digest TEXT NOT NULL,
      PRIMARY KEY (probe, digest)
    ) WITHOUT ROWID;`);
    const put = db.prepare(`INSERT INTO main.${RECEIPTS} VALUES (?, ?, ?, ?)`);
    for (const { probe, digest, path } of probes.iterate()) {
      const pause = maybeYield();
      if (pause) await pause;
      const inputDigest = inputs.get(path);
      if (inputDigest !== undefined && resolver.verifyReferenceGroupProbe(probe, digest) && checks.hasVerifiedBytes(path)) {
        put.run(probe, digest, path, inputDigest);
      }
    }
    checks.observed();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function registerSourceReceiptCheck(db: SqliteDatabase, inputs: ReadonlyMap<string, string>): void {
  registerReplayFunction(db, 'replay_source_receipt_matches', (probe: string, path: string, inputDigest: string) => {
    if (inputs.get(path) !== inputDigest) return 0;
    return Number(probe === JSON.stringify(['readFile', [path]]) || probe === JSON.stringify(['getFileLines', [path]]));
  });
}

/** Leave any uncertified probe on the existing exact verification path. */
export function selectReferenceGroupChecks(db: SqliteDatabase) {
  const all = `SELECT c.probe, c.digest FROM base.${CHECKS} c WHERE c.path = ?`;
  if (!db.prepare('SELECT 1 FROM base.sqlite_schema WHERE name = ? AND type = ?').get(RECEIPTS, 'table')) {
    return db.prepare(all);
  }
  const columns = new Map(db.prepare(`PRAGMA base.table_info(${RECEIPTS})`).all().map(({ name, pk }) => [name, pk]));
  if (columns.get('probe') !== 1 || columns.get('digest') !== 2 || !columns.has('path') || !columns.has('input_digest')) {
    return db.prepare(all);
  }
  return db.prepare(`${all} AND NOT EXISTS (
    SELECT 1 FROM base.${RECEIPTS} r WHERE r.probe = c.probe AND r.digest = c.digest
      AND replay_source_receipt_matches(c.probe, r.path, r.input_digest)
  )`);
}
