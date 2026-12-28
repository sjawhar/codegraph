import { QueryBuilder } from '../db/queries';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { ReferenceResolver } from '../resolution';
import { createYielder } from '../resolution/cooperative-yield';
import { ReplayInputChecks } from './witnesses';

const RECEIPTS = 'reference_group_source_receipts';
const CHECKS = 'reference_group_check';

/** Certify direct text probes against the same verified bytes as the manifest. */
export async function sealReferenceSourceReceipts(
  db: SqliteDatabase, root: string, inputs: ReadonlyMap<string, string>,
  verifyBytes: (file: string, bytes: Buffer) => boolean,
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
    ) WITHOUT ROWID;
    CREATE INDEX main.reference_group_receipt_path ON ${RECEIPTS}(path, input_digest);`);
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

/** Leave any uncertified probe on the existing exact verification path. */
export function selectReferenceGroupChecks(db: SqliteDatabase, inputs?: ReadonlyMap<string, string>) {
  const all = `SELECT c.probe, c.digest FROM base.${CHECKS} c WHERE c.path = ?`;
  if (!inputs || !db.prepare('SELECT 1 FROM base.sqlite_schema WHERE name = ? AND type = ?').get(RECEIPTS, 'table')) {
    return db.prepare(all);
  }
  db.exec('CREATE TEMP TABLE replay_uncertified_source (path TEXT PRIMARY KEY) WITHOUT ROWID');
  const mark = db.prepare('INSERT OR IGNORE INTO temp.replay_uncertified_source VALUES (?)');
  const receipts = db.prepare(`SELECT DISTINCT path, input_digest FROM base.${RECEIPTS}`);
  db.transaction(() => {
    for (const { path, input_digest } of receipts.iterate()) {
      if (inputs.get(path) !== input_digest) mark.run(path);
    }
  })();
  return db.prepare(`${all} AND NOT EXISTS (
    SELECT 1 FROM base.${RECEIPTS} r WHERE r.probe = c.probe AND r.digest = c.digest
      AND NOT EXISTS (SELECT 1 FROM temp.replay_uncertified_source s WHERE s.path = r.path)
  )`);
}
