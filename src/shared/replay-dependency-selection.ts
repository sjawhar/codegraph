import type { SqliteDatabase } from '../db/sqlite-adapter';
import { CLASS_EXPRESSION_REF_LANGUAGES } from '../resolution/js-class-expressions';
import { isManualMockPath } from '../resolution/name-matcher';
import { DEPENDENCY_POSTINGS, dependencyReceipt } from './resolution-dependencies';
import { EXTRACTION_RECEIPT } from './replay-extraction';
import { columns } from './replay-facts';
import { REFERENCE_FIELDS } from './replay-references';

// The extraction marks named class expressions with a signature. A change
// within one can affect CommonJS export binding even if the node is unchanged.
function hasClassExpression(nodes: readonly Record<string, unknown>[]): boolean {
  return nodes.some(node => node.kind === 'class' && node.signature &&
    typeof node.language === 'string' && CLASS_EXPRESSION_REF_LANGUAGES.has(node.language));
}

export interface DependencySelection {
  keys: number;
  basePostings: number;
  overlayPostings: number;
  producers: readonly number[];
  changedNodes: ReadonlySet<string>;
  changedOccurrences: number;
  existingFiles: boolean;
  alignedSlots?: readonly AlignedReferenceSlot[];
}

export interface AlignedReferenceSlot {
  rawId: number;
  extractedId: number;
}

function phaseOf(ref: Record<string, unknown>): 'prerequisite' | 'dependent' {
  return ref.reference_kind === 'imports' || ref.reference_kind === 'extends' || ref.reference_kind === 'implements'
    ? 'prerequisite' : 'dependent';
}

/** Check stable raw occurrence positions for an overlay with no local reference rows. */
export function matchingBaseReferencePopulation(db: SqliteDatabase, paths: readonly string[]): number | undefined {
  if (!db.prepare(`SELECT 1 FROM base.sqlite_schema WHERE type = 'table' AND name = 'resolution_dependency_schedule'`).get() ||
      db.prepare(`SELECT 1 FROM main.raw_unresolved_refs LIMIT 1`).get()) return undefined;
  const schedule = db.prepare('SELECT population FROM base.resolution_dependency_schedule WHERE version IN (1, 2)').get();
  if (!schedule) return undefined;
  const ordered = db.prepare('SELECT path FROM base.resolution_dependency_files ORDER BY first_raw').all().map(row => row.path);
  const rawPaths = new Set(ordered);
  const current = paths.filter(file => rawPaths.has(file));
  return ordered.length > 0 && current.length === ordered.length && current.every((file, i) => file === ordered[i])
    ? schedule.population : undefined;
}

type Bundle = {
  exists: boolean;
  nodes: Record<string, unknown>[];
  refs: Record<string, unknown>[];
  firstRef?: number;
};

/**
 * Compare the receipt ranges for just the edited extraction bundles. The
 * predecessor can inherit a base bundle or have its own raw receipt.
 */
export function seekChangedReferenceDependencies(db: SqliteDatabase, paths: readonly string[],
  hasPrior: boolean, { alignTouchedSlots = false } = {}): DependencySelection | undefined {
  if (dependencyReceipt(db, 'base') !== 'sealed' || hasPrior && dependencyReceipt(db, 'prior_overlay') !== 'sealed') return undefined;
  if (!db.prepare(`SELECT 1 FROM base.sqlite_schema WHERE type = 'index' AND name = 'raw_unresolved_refs_file'`).get()) return undefined;
  const fields = columns(db, 'raw_nodes').filter(field => field !== 'raw_order' && field !== 'updated_at');
  const nodes = fields.join(', ');
  const baseNodes = db.prepare(`SELECT ${nodes} FROM (
    SELECT b.rowid AS raw_order, ${fields.map(field => `b.${field}`).join(', ')} FROM base.nodes b
    WHERE b.file_path = @file AND b.rowid <= (SELECT max_order FROM base.raw_nodes_scope)
      AND NOT EXISTS (SELECT 1 FROM base.raw_nodes_mask m WHERE m.id = b.id)
      AND NOT EXISTS (SELECT 1 FROM base.raw_nodes r WHERE r.id = b.id)
    UNION ALL SELECT raw_order, ${nodes} FROM base.raw_nodes WHERE file_path = @file
  ) ORDER BY raw_order`);
  const baseRefs = db.prepare(`SELECT id, ${REFERENCE_FIELDS} FROM base.raw_unresolved_refs
    INDEXED BY raw_unresolved_refs_file WHERE file_path = ? ORDER BY id`);
  const baseFile = db.prepare('SELECT 1 FROM base.files WHERE path = ?');
  const fromBase = (file: string): Bundle => {
    const refs = baseRefs.all(file);
    return { exists: baseFile.get(file) !== undefined, nodes: baseNodes.all({ file }), refs, firstRef: refs[0]?.id };
  };
  const overlayBundle = (schema: 'main' | 'prior_overlay') => {
    const receipt = db.prepare(`SELECT nodes_after, nodes_through, unresolved_refs_after, unresolved_refs_through
      FROM ${schema}.${EXTRACTION_RECEIPT} WHERE path = ?`);
    const mask = db.prepare(`SELECT 1 FROM ${schema}.mask_path WHERE path = ?`);
    const local = db.prepare(`SELECT 1 FROM ${schema}.raw_files WHERE path = ?`);
    const source = db.prepare(`SELECT raw_order, ${nodes} FROM ${schema}.raw_nodes
      WHERE raw_order > ? AND raw_order <= ? ORDER BY raw_order`);
    const references = db.prepare(`SELECT id, ${REFERENCE_FIELDS} FROM ${schema}.raw_unresolved_refs
      WHERE id > ? AND id <= ? ORDER BY id`);
    return (file: string): Bundle => {
      const range = receipt.get(file);
      if (!range) {
        if (local.get(file)) throw new Error(`Missing raw extraction receipt for ${file}`);
        return mask.get(file) ? { exists: false, nodes: [], refs: [] } : fromBase(file);
      }
      return {
        exists: true,
        nodes: source.all(range.nodes_after, range.nodes_through),
        refs: references.all(range.unresolved_refs_after, range.unresolved_refs_through),
        firstRef: range.unresolved_refs_after + 1,
      };
    };
  };
  const before = hasPrior ? overlayBundle('prior_overlay') : fromBase;
  const after = overlayBundle('main');
  const contacts = new Map<string, [kind: string, key: string]>();
  const changedNodes = new Set<string>();
  const changedNames = new Set<string>();
  const add = (kind: string, key: string) => contacts.set(`${kind}\0${key}`, [kind, key]);
  const putNode = (node: Record<string, unknown>) => {
    const { id, language, kind, name, qualified_name: qualified, file_path: file } = node as Record<string, string>;
    changedNodes.add(id!);
    changedNames.add(name!);
    add('node', id!);
    add('hierarchy', id!);
    add('graph-file', file!);
    add('name', name!);
    add('folded-name', name!.toLowerCase());
    add('lower-name', name!.replace(/[A-Z]/g, letter => letter.toLowerCase()));
    add('qualified', qualified!);
    const inFile = JSON.stringify([file, name]);
    add('file-name', inFile);
    add('export-name', inFile);
    add('node-kind', kind!);
    add('language-kind', JSON.stringify([language, kind]));
  };
  const producers = new Set<number>();
  const alignedSlots: AlignedReferenceSlot[] = [];
  let aligned = alignTouchedSlots;
  let changedOccurrences = 0;
  let existingFiles = true;
  for (const file of paths) {
    const old = before(file);
    const current = after(file);
    existingFiles &&= old.exists && current.exists;
    if (isManualMockPath(file)) add('manual-mocks', '');
    if (hasClassExpression(old.nodes) || hasClassExpression(current.nodes)) add('class-expressions', '');
    if (/(?:^|\/)package\.json$/.test(file)) {
      add('workspace-set', '');
      add('declared-package', '');
    }
    if (/\.jsonc?$/i.test(file)) add('alias-config', '');
    if (/(?:^|\/)go\.mod$/.test(file)) add('go-module-layout', '');
    add('source', file);
    add('deferred-member-file', file);
    const nextNodes = new Map(current.nodes.map(node => [node.id, node]));
    for (const node of old.nodes) {
      const next = nextNodes.get(node.id);
      nextNodes.delete(node.id);
      if (next && fields.every(field => node[field] === next[field])) continue;
      putNode(node);
      if (next) putNode(next);
    }
    for (const node of nextNodes.values()) putNode(node);
    if (aligned) {
      const basal = baseRefs.all(file);
      aligned = old.refs.length === basal.length && current.refs.length === basal.length;
      for (const [i, ref] of basal.entries()) {
        const next = current.refs[i];
        const previous = old.refs[i];
        if (!next || !previous || phaseOf(ref) !== phaseOf(previous) || phaseOf(ref) !== phaseOf(next) ||
            next.file_path !== file || previous.file_path !== file || next.id !== Number(current.firstRef) + i ||
            previous.id !== Number(old.firstRef) + i || !Number.isSafeInteger(next.id) || !Number.isSafeInteger(ref.id)) {
          aligned = false;
          break;
        }
        alignedSlots.push({ rawId: ref.id, extractedId: next.id as number });
        producers.add(ref.id);
      }
    }
    const count = Math.max(old.refs.length, current.refs.length);
    for (let i = 0; i < count; i++) {
      const previous = old.refs[i];
      const next = current.refs[i];
      if (previous && next && Object.keys(previous).every(field => field === 'id' || previous[field] === next[field])) continue;
      changedOccurrences++;
    }
  }
  // A declaration outside an expression can also change whether the name
  // is visible globally. Probe only names whose effective node facts changed.
  if (!contacts.has('class-expressions\0') && changedNames.size > 0) {
    const from = (schema: 'base' | 'prior_overlay') => `SELECT kind, signature, language FROM ${schema}.nodes
      INDEXED BY idx_nodes_name WHERE name = @name AND kind = 'class' AND signature <> ''`;
    const named = db.prepare(hasPrior ? `${from('base')} UNION ALL ${from('prior_overlay')}` : from('base'));
    for (const name of changedNames) {
      if (hasClassExpression(named.all({ name }))) {
        add('class-expressions', '');
        break;
      }
    }
  }
  if (paths.length) add('scope', 'project');
  const seek = (schema: 'base' | 'prior_overlay') => {
    const read = db.prepare(`SELECT producer FROM ${schema}.${DEPENDENCY_POSTINGS} WHERE kind = ? AND key = ?`);
    let rows = 0;
    for (const address of contacts.values()) {
      for (const { producer } of read.iterate(...address)) {
        producers.add(producer);
        rows++;
      }
    }
    return rows;
  };
  const basePostings = seek('base');
  const overlayPostings = hasPrior ? seek('prior_overlay') : 0;
  return { keys: contacts.size, basePostings, overlayPostings, producers: [...producers].sort((a, b) => a - b),
    changedNodes, changedOccurrences, existingFiles, ...(aligned ? { alignedSlots } : {}) };
}
