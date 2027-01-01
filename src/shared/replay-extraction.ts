import { pathToFileURL } from 'node:url';
import type { SqliteDatabase, SqliteStatement } from '../db/sqlite-adapter';
import type { ExtractionSelection } from '../extraction';
import type { Language } from '../types';
import { columns } from './replay-facts';

export const EXTRACTION_RECEIPT = 'raw_extraction_reuse_v1';
const FACTS = ['nodes', 'edges', 'unresolved_refs', 'object_members'] as const;
const BOUNDS = FACTS.flatMap(table => [`${table}_after`, `${table}_through`]);
const createProof = `CREATE TABLE main.${EXTRACTION_RECEIPT} (
  path TEXT PRIMARY KEY, digest TEXT NOT NULL, signature TEXT NOT NULL,
  ${BOUNDS.map(name => `${name} INTEGER NOT NULL`).join(', ')}
) WITHOUT ROWID`;

type ExtractionSource = 'prior_overlay' | 'verified_extraction';

function hasProof(db: SqliteDatabase, schema: ExtractionSource | 'extracted'): boolean {
  return db.prepare(`SELECT 1 FROM ${schema}.sqlite_schema WHERE type = 'table' AND name = ?`).get(EXTRACTION_RECEIPT) !== undefined;
}

function attachExtractionSource(db: SqliteDatabase, filename: string, schema: ExtractionSource): void {
  const url = pathToFileURL(filename);
  url.search = '?mode=ro';
  db.prepare(`ATTACH DATABASE ? AS ${schema}`).run(url.href);
}

export function attachPriorOverlay(db: SqliteDatabase, overlayPath: string): void {
  attachExtractionSource(db, overlayPath, 'prior_overlay');
}

export function replayExtractionSelection(
  db: SqliteDatabase, differing: ReadonlySet<string>, digests: ReadonlyMap<string, string>,
  signature: (file: string, language: Language) => string, previousOverlayPath?: string, verifiedExtractionPath?: string,
): Pick<ExtractionSelection, 'onFileStored' | 'onOversizeStored' | 'reuseFile'> {
  db.exec(createProof);
  // No early return for an empty `differing`: exact replay adds a file to it when it re-extracts the
  // file for a new extraction signature (replay.ts selectFiles), after this call, and that file needs
  // its receipt even when no added or changed file started the set.

  // Ordinary extraction and reuse both commit a whole file before the next
  // file writes its facts. Capture the bounds with rowid seeks at that boundary.
  const end = db.prepare(`SELECT ${FACTS.map(table =>
    `COALESCE((SELECT rowid FROM main.${table} ORDER BY rowid DESC LIMIT 1), 0) AS ${table}`).join(', ')}`);
  const put = db.prepare(`INSERT INTO main.${EXTRACTION_RECEIPT} VALUES (?, ?, ?, ${BOUNDS.map(() => '?').join(', ')})`);
  let before = end.get();
  // Every stored file gets its receipt, a warning or an error included: the
  // receipt is the file's bundle range, and the keyed sync reads each local
  // raw file through it. Reuse below still takes only a file stored clean.
  const onFileStored = (file: string, language: Language) => {
    const after = end.get();
    const digest = differing.has(file) ? digests.get(file) : undefined;
    if (digest !== undefined) {
      put.run(file, digest, signature(file, language), ...FACTS.flatMap(table => [before[table], after[table]]));
    }
    before = after;
  };
  // A file over the source limit is stored as a row with no facts, and can be
  // stored while another file's facts are half written. Its receipt is an empty
  // range at the last boundary, which leaves that file's run untouched.
  const onOversizeStored = (file: string, language: Language) => {
    const digest = differing.has(file) ? digests.get(file) : undefined;
    if (digest !== undefined) put.run(file, digest, signature(file, language), ...FACTS.flatMap(table => [before[table], before[table]]));
  };
  // A rejected sparse stage may have already extracted these bytes. Reuse
  // its sealed extraction database, separate from any provisional graph work.
  const proofs: { lookup: SqliteStatement; copyFile: SqliteStatement; copyFacts: SqliteStatement[] }[] = [];
  for (const [schema, filename, rawPrefix] of [
    ['verified_extraction', verifiedExtractionPath, ''],
    ['prior_overlay', previousOverlayPath, 'raw_'],
  ] as const) {
    if (!filename) continue;
    attachExtractionSource(db, filename, schema);
    try {
      if (!hasProof(db, schema)) continue;
      // A file stored with no errors has a null `errors` column; only such a
      // file is reused, so a parse that reported a problem runs again.
      const lookup = db.prepare(`SELECT ${BOUNDS.map(name => `p.${name}`).join(', ')}, f.node_count
        FROM ${schema}.${EXTRACTION_RECEIPT} p JOIN ${schema}.${rawPrefix}files f ON f.path = p.path
        WHERE p.path = ? AND p.digest = ? AND p.signature = ? AND f.errors IS NULL`);
      const copyFile = db.prepare(`INSERT INTO main.files
        (path, content_hash, language, size, modified_at, indexed_at, node_count, errors, generated)
        SELECT path, content_hash, language, size, ?, ?, node_count, errors, generated
        FROM ${schema}.${rawPrefix}files WHERE path = ?`);
      const copyFacts = FACTS.map(table => {
        const fields = columns(db, table).filter(name => table === 'nodes' || name !== 'id').join(', ');
        return db.prepare(`INSERT INTO main.${table} (${fields}) SELECT ${fields} FROM ${schema}.${rawPrefix}${table}
          WHERE rowid > ? AND rowid <= ? ORDER BY rowid`);
      });
      proofs.push({ lookup, copyFile, copyFacts });
    } catch {
      // An incompatible optional receipt leaves every file eligible for parsing.
    }
  }
  if (!proofs.length) return { onFileStored, onOversizeStored };
  const reuseFile: ExtractionSelection['reuseFile'] = (file, language, stats) => {
    const digest = differing.has(file) ? digests.get(file) : undefined;
    if (digest === undefined) return undefined;
    const extractionSignature = signature(file, language);
    for (const { lookup, copyFile, copyFacts } of proofs) {
      let prior: ReturnType<typeof lookup.get>;
      try { prior = lookup.get(file, digest, extractionSignature); }
      catch { continue; }
      if (!prior) continue;
      return () => db.transaction(() => {
        let edges = 0;
        for (const [i, table] of FACTS.entries()) {
          const { changes } = copyFacts[i]!.run(prior[`${table}_after`], prior[`${table}_through`]);
          if (table === 'edges') edges = changes;
        }
        copyFile.run(stats.mtimeMs, Date.now(), file);
        onFileStored(file, language);
        return { nodes: prior.node_count, edges };
      })();
    }
    return undefined;
  };
  return { onFileStored, onOversizeStored, reuseFile };
}

export function seedReplayExtraction(db: SqliteDatabase, source: 'extracted' | 'main' = 'extracted'): void {
  for (const table of ['files', ...FACTS] as const) {
    const fields = db.prepare(`PRAGMA ${source}.table_info(${table})`).all();
    const key = table === 'nodes' ? undefined : table === 'files' ? 'path' : 'id';
    const declarations = fields.map(({ name, type }) => `${name} ${type}${name === key ? ' PRIMARY KEY' : ''}`);
    // VACUUM can renumber implicit rowids. Keep the bound coordinates as
    // integer primary keys, including for nodes whose graph IDs are text.
    if (table === 'nodes') declarations.unshift('raw_order INTEGER PRIMARY KEY');
    db.exec(`CREATE TABLE main.raw_${table} (${declarations.join(', ')})`);
    if (source === 'extracted') {
      const names = fields.map(({ name }) => name).join(', ');
      db.exec(`INSERT INTO main.raw_${table} SELECT ${table === 'nodes' ? 'rowid, ' : ''}${names} FROM extracted.${table} ORDER BY rowid`);
    }
  }
  if (source === 'main') db.exec(createProof);
  else if (hasProof(db, 'extracted')) {
    db.exec(`${createProof}; INSERT INTO main.${EXTRACTION_RECEIPT} SELECT * FROM extracted.${EXTRACTION_RECEIPT}`);
  }
}
