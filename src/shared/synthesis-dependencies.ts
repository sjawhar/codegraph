import type { SqliteDatabase } from '../db/sqlite-adapter';
import { isGoFuncFieldProof, type GoFuncFieldInputKind, type GoFuncFieldProof } from '../resolution/go-func-field-inputs';
import { startSharedPhase } from './phases';

// Bump when the Go pass changes the meaning or coverage of these addresses.
const VERSION = 2;
const BATCH_SIZE = 2000;
const INPUT_ADDRESSES = {
  files: 'inventory', generated: 'inventory', struct: 'inventory', type_alias: 'inventory',
  source: 'key', scope: 'key', imports: 'key', package: 'package',
  name: 'key', fileNodes: 'key', node: 'key', calls: 'key', functionValues: 'key', members: 'key', instances: 'key',
} as const satisfies Record<GoFuncFieldInputKind, 'inventory' | 'key' | 'package'>;

export type GoFuncFieldChangedInput = readonly [kind: GoFuncFieldInputKind, key: string, detail: string];
export type GoFuncFieldChangedInputs =
  | { complete: true; keys: readonly GoFuncFieldChangedInput[] }
  | { complete: false };
type GoFuncFieldPlan = { result: 'unaffected' | 'unavailable' } |
  { result: 'affected'; input: GoFuncFieldChangedInput };

/** Stage every observed address, including lookups whose result was empty. */
export async function stageGoFuncFieldDependencies(
  db: SqliteDatabase,
  proof: GoFuncFieldProof,
  betweenBatches: () => Promise<void>,
): Promise<(() => void) | undefined> {
  const finish = startSharedPhase('go-func-field-dependency-stage');
  let inputs = 0;
  try {
    if (!isGoFuncFieldProof(proof)) return undefined;
    db.exec(`CREATE TABLE main.synthesis_go_dependencies (
      kind TEXT NOT NULL, key TEXT NOT NULL, detail TEXT NOT NULL, PRIMARY KEY (kind, key, detail)
    ) STRICT, WITHOUT ROWID`);
    const insert = db.prepare('INSERT INTO main.synthesis_go_dependencies VALUES (?, ?, ?)');
    const writeBatch = db.transaction((start: number) => {
      const end = Math.min(start + BATCH_SIZE, proof.length);
      for (let i = start; i < end; i++) {
        const [kind, key, detail] = proof[i]!;
        insert.run(kind, key, detail);
      }
      inputs = end;
    });
    for (let i = 0; i < proof.length; i += BATCH_SIZE) {
      writeBatch(i);
      await betweenBatches();
    }
    // Publish this marker in the same transaction as the proposal seal.
    return () => {
      db.exec(`CREATE TABLE main.synthesis_go_dependency_receipt (version INTEGER NOT NULL, icu TEXT NOT NULL) STRICT;
        ${['INSERT', 'UPDATE', 'DELETE'].map(op =>
          `CREATE TRIGGER synthesis_go_dependencies_invalidate_${op.toLowerCase()} AFTER ${op} ON synthesis_go_dependencies
            BEGIN DELETE FROM synthesis_go_dependency_receipt; END;`).join('\n')}`);
      db.prepare('INSERT INTO main.synthesis_go_dependency_receipt VALUES (?, ?)').run(VERSION, process.versions.icu ?? '');
    };
  } catch {
    return undefined;
  } finally {
    finish(undefined, { inputs });
  }
}

function isChangedInput(input: unknown): input is GoFuncFieldChangedInput {
  if (!Array.isArray(input) || input.length !== 3) return false;
  const [kind, key, detail] = input;
  if (typeof kind !== 'string' || !Object.hasOwn(INPUT_ADDRESSES, kind) ||
      typeof key !== 'string' || typeof detail !== 'string') return false;
  switch (INPUT_ADDRESSES[kind as GoFuncFieldInputKind]) {
    case 'inventory': return key === '' && detail === '';
    case 'package': return key !== '' && detail !== '';
    case 'key': return key !== '' && detail === '';
  }
}

/**
 * The caller certifies every possibly changed probe answer since this base's
 * synthesis barrier, using verified sources and the graph after the Go
 * structural stages. Only `unaffected` permits reuse with a compatible
 * proposal receipt. The other outcomes call for exact synthesis.
 */
export function planGoFuncFieldSynthesis(
  db: SqliteDatabase,
  changes: GoFuncFieldChangedInputs | undefined,
  schema: 'base' | 'main' = 'base',
): GoFuncFieldPlan {
  if (!changes || changes.complete !== true || !Array.isArray(changes.keys)) return { result: 'unavailable' };
  try {
    const header = db.prepare(`SELECT version, icu FROM ${schema}.synthesis_go_dependency_receipt LIMIT 2`).all();
    if (header.length !== 1 || header[0].version !== VERSION || header[0].icu !== (process.versions.icu ?? '')) {
      return { result: 'unavailable' };
    }
    const seek = db.prepare(`SELECT 1 FROM ${schema}.synthesis_go_dependencies
      INDEXED BY sqlite_autoindex_synthesis_go_dependencies_1 WHERE kind = ? AND key = ? AND detail = ?`);
    for (const input of changes.keys) {
      if (!isChangedInput(input)) return { result: 'unavailable' };
      if (seek.get(...input)) return { result: 'affected', input };
    }
    return { result: 'unaffected' };
  } catch {
    return { result: 'unavailable' };
  }
}
