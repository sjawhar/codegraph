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

function hasProof(db: SqliteDatabase, schema: 'prior_overlay' | 'extracted'): boolean {
  return db.prepare(`SELECT 1 FROM ${schema}.sqlite_schema WHERE type = 'table' AND name = ?`).get(EXTRACTION_RECEIPT) !== undefined;
}

export function attachImmutablePriorOverlay(db: SqliteDatabase, overlayPath: string): void {
  const url = pathToFileURL(overlayPath);
  url.search = '?mode=ro&immutable=1';
  db.prepare('ATTACH DATABASE ? AS prior_overlay').run(url.href);
}

export function replayExtractionSelection(
  db: SqliteDatabase, differing: ReadonlySet<string>, digests: ReadonlyMap<string, string>,
  signature: (file: string, language: Language) => string, previousOverlayPath?: string,
): Pick<ExtractionSelection, 'onFileStored' | 'reuseFile'> {
  db.exec(createProof);
  if (differing.size === 0) return {};

  // Ordinary extraction and reuse both commit a whole file before the next
  // file writes its facts. Capture the bounds with rowid seeks at that boundary.
  const end = db.prepare(`SELECT ${FACTS.map(table =>
    `COALESCE((SELECT rowid FROM main.${table} ORDER BY rowid DESC LIMIT 1), 0) AS ${table}`).join(', ')}`);
  const put = db.prepare(`INSERT INTO main.${EXTRACTION_RECEIPT} VALUES (?, ?, ?, ${BOUNDS.map(() => '?').join(', ')})`);
  let before = end.get();
  const onFileStored = (file: string, language: Language, clean: boolean) => {
    const after = end.get();
    const digest = differing.has(file) ? digests.get(file) : undefined;
    if (clean && digest !== undefined) {
      put.run(file, digest, signature(file, language), ...FACTS.flatMap(table => [before[table], after[table]]));
    }
    before = after;
  };
  if (!previousOverlayPath) return { onFileStored };

  attachImmutablePriorOverlay(db, previousOverlayPath);
  let lookup: SqliteStatement;
  let copyFile: SqliteStatement;
  let copyFacts: SqliteStatement[];
  try {
    if (!hasProof(db, 'prior_overlay')) return { onFileStored };
    lookup = db.prepare(`SELECT ${BOUNDS.map(name => `p.${name}`).join(', ')}, f.node_count
      FROM prior_overlay.${EXTRACTION_RECEIPT} p JOIN prior_overlay.raw_files f ON f.path = p.path
      WHERE p.path = ? AND p.digest = ? AND p.signature = ?`);
    copyFile = db.prepare(`INSERT INTO main.files
      (path, content_hash, language, size, modified_at, indexed_at, node_count, errors, generated)
      SELECT path, content_hash, language, size, ?, ?, node_count, errors, generated
      FROM prior_overlay.raw_files WHERE path = ?`);
    copyFacts = FACTS.map(table => {
      const fields = columns(db, table).filter(name => table === 'nodes' || name !== 'id').join(', ');
      return db.prepare(`INSERT INTO main.${table} (${fields}) SELECT ${fields} FROM prior_overlay.raw_${table}
        WHERE rowid > ? AND rowid <= ? ORDER BY rowid`);
    });
  } catch {
    // An incompatible optional receipt leaves every file eligible for parsing.
    return { onFileStored };
  }
  const reuseFile: ExtractionSelection['reuseFile'] = (file, language, stats) => {
    const digest = differing.has(file) ? digests.get(file) : undefined;
    if (digest === undefined) return undefined;
    const extractionSignature = signature(file, language);
    let prior: ReturnType<typeof lookup.get>;
    try {
      prior = lookup.get(file, digest, extractionSignature);
    } catch {
      // An unreadable prior proof can be rebuilt by parsing this file.
      return undefined;
    }
    if (!prior) return undefined;
    return db.transaction(() => {
      let edges = 0;
      for (const [i, table] of FACTS.entries()) {
        const { changes } = copyFacts[i]!.run(prior[`${table}_after`], prior[`${table}_through`]);
        if (table === 'edges') edges = changes;
      }
      copyFile.run(stats.mtimeMs, Date.now(), file);
      onFileStored(file, language, true);
      return { nodes: prior.node_count, edges };
    });
  };
  return { onFileStored, reuseFile };
}

export function seedReplayExtraction(db: SqliteDatabase): void {
  for (const table of ['files', ...FACTS] as const) {
    const fields = db.prepare(`PRAGMA extracted.table_info(${table})`).all();
    const names = fields.map(({ name }) => name).join(', ');
    const key = table === 'nodes' ? undefined : table === 'files' ? 'path' : 'id';
    const declarations = fields.map(({ name, type }) => `${name} ${type}${name === key ? ' PRIMARY KEY' : ''}`);
    // VACUUM can renumber implicit rowids. Keep the bound coordinates as
    // integer primary keys, including for nodes whose graph IDs are text.
    if (table === 'nodes') declarations.unshift('raw_order INTEGER PRIMARY KEY');
    db.exec(`CREATE TABLE main.raw_${table} (${declarations.join(', ')});
      INSERT INTO main.raw_${table} SELECT ${table === 'nodes' ? 'rowid, ' : ''}${names} FROM extracted.${table} ORDER BY rowid`);
  }
  if (hasProof(db, 'extracted')) {
    db.exec(`${createProof}; INSERT INTO main.${EXTRACTION_RECEIPT} SELECT * FROM extracted.${EXTRACTION_RECEIPT}`);
  }
}
