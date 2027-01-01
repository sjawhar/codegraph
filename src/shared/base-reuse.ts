import type { QueryBuilder } from '../db/queries';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { hashContent, type ExtractionSelection } from '../extraction';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../file-limits';
import type { Language } from '../types';
import { attachImmutableBase, type BaseAttachGuard } from './attachment';
import { BaseInvariantError } from './base-invariants';
import type { RetainedReferenceSpan } from './base-resolution-replay';
import { baseRawRows, columns, EXTRACTION_CONTEXT } from './replay-facts';
import type { CheckoutDelta } from './snapshot';
import { engineId, META, type BaseManifest } from './store';

type ExtractionContextMatches = (file: string, language: Language, stored: string) => boolean;

export interface BaseExtractionReuse {
  selection: ExtractionSelection;
  markChangedExtraction: (matches: ExtractionContextMatches) => void;
  changedExtraction: ReadonlySet<string>;
  retainedReferences: ReadonlyMap<string, RetainedReferenceSpan>;
  readonly reparsedRetainedFiles: number;
  close: () => void;
}

export function reuseBaseExtraction(
  db: SqliteDatabase, queries: QueryBuilder, filename: string, parent: BaseManifest, delta: CheckoutDelta,
  guard?: BaseAttachGuard,
): BaseExtractionReuse {
  attachImmutableBase(db, filename, guard);
  const close = () => db.exec('DETACH DATABASE base');
  try {
    const identity = new Map(db.prepare('SELECT key, value FROM base.project_metadata WHERE key IN (?, ?, ?)')
      .all(META.repo, META.generation, META.engine).map(({ key, value }) => [key, value]));
    if (identity.get(META.repo) !== parent.repo || identity.get(META.generation) !== parent.generation ||
        identity.get(META.engine) !== engineId) throw new Error('Parent database does not match its manifest');

    const changed = new Set(delta.changed);
    const retained = new Map(parent.files.map(file => [file.path, file]));
    const changedExtraction = new Set<string>();
    const retainedReferences = new Map<string, RetainedReferenceSpan>();
    let reparsedRetainedFiles = 0;
    const before = baseRawRows(db, 'nodes', 'n.file_path = ?');
    const nodeIds = `SELECT id FROM (${before})`;
    const copy = (table: string, rows: string, order: string) => {
      const fields = columns(db, table).filter(name => table === 'nodes' || name !== 'id').join(', ');
      return db.prepare(`INSERT INTO main.${table} (${fields}) SELECT ${fields} FROM (${rows}) ORDER BY ${order}`);
    };
    const nodes = copy('nodes', before, 'raw_order');
    const edges = copy('edges', baseRawRows(db, 'edges', `n.source IN (${nodeIds})`), 'raw_order');
    const members = copy('object_members', baseRawRows(db, 'object_members', `n.owner IN (${nodeIds})`), 'raw_order');
    const refs = copy('unresolved_refs', 'SELECT * FROM base.raw_unresolved_refs WHERE file_path = ?', 'id');
    const referenceRange = db.prepare(`SELECT min(id) AS first, max(id) AS last
      FROM base.raw_unresolved_refs WHERE file_path = ?`);
    const files = db.prepare(`INSERT INTO main.files
      (path, content_hash, language, size, modified_at, indexed_at, node_count, errors, generated)
      SELECT path, content_hash, language, ?, ?, ?, node_count, errors, generated FROM base.files WHERE path = ?`);
    const original = db.prepare(`SELECT f.size, f.content_hash, f.language, f.node_count, c.signature
      FROM base.files f LEFT JOIN base.${EXTRACTION_CONTEXT} c ON c.path = f.path WHERE f.path = ?`);
    const lastNode = db.prepare('SELECT coalesce(max(rowid), 0) AS last FROM main.nodes');
    const names = db.prepare("SELECT DISTINCT name FROM main.nodes WHERE rowid > ? AND kind NOT IN ('file', 'import')");

    const markChangedExtraction = (matches: ExtractionContextMatches): void => {
      for (const prior of parent.files) {
        const size = delta.indexedSizes.get(prior.path);
        if (size === undefined || size > MAX_SOURCE_FILE_SIZE_BYTES || prior.size > MAX_SOURCE_FILE_SIZE_BYTES) continue;
        const saved = original.get(prior.path);
        // The parent's language holds content-driven choices such as C versus C++ fixed.
        if (typeof saved?.signature !== 'string') {
          throw new BaseInvariantError('extraction_context', `Parent base has no extraction signature for ${prior.path}`);
        }
        if (!matches(prior.path, saved.language, saved.signature)) changedExtraction.add(prior.path);
      }
    };

    const selection: ExtractionSelection = {
      reuseFile(file, language, stats, content) {
        const prior = retained.get(file);
        if (!prior || (prior.size > MAX_SOURCE_FILE_SIZE_BYTES) !== (stats.size > MAX_SOURCE_FILE_SIZE_BYTES) ||
            (changed.has(file) && hashContent(content) !== prior.contentHash)) return undefined;
        if (changedExtraction.has(file)) {
          reparsedRetainedFiles++;
          return undefined;
        }
        return db.transaction(() => {
          const saved = original.get(file);
          if (!saved || saved.size !== prior.size || saved.language !== language || saved.content_hash !== prior.contentHash) {
            throw new BaseInvariantError('raw_facts', `Parent extraction facts do not match ${file}`);
          }
          const previousRow = lastNode.get().last;
          nodes.run(file, file);
          const { changes } = edges.run(file, file, file, file);
          members.run(file, file, file, file);
          const references = refs.run(file);
          if (references.changes) {
            const { first, last } = referenceRange.get(file);
            if (last - first + 1 !== references.changes) throw new Error(`Parent reference IDs are discontinuous in ${file}`);
            retainedReferences.set(file, { oldFirst: first, newFirst: Number(references.lastInsertRowid) - references.changes + 1,
              population: references.changes });
          }
          files.run(stats.size, stats.mtimeMs, Date.now(), file);
          queries.insertNameSegmentsBatch(names.all(previousRow).map(({ name }) => name));
          return { nodes: saved.node_count, edges: changes };
        });
      },
    };
    return { selection, markChangedExtraction, changedExtraction, retainedReferences,
      get reparsedRetainedFiles() { return reparsedRetainedFiles; }, close };
  } catch (error) { close(); throw error; }
}
