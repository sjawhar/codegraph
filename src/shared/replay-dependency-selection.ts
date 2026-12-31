import type { SqliteDatabase, SqliteStatement } from '../db/sqlite-adapter';
import { replayInput, type InputWitness } from '../resolution/input-reader';
import { overlayNodeMasks } from './attachment';
import {
  ANSWER_FACT_FIELDS, hierarchyFeed, refusedSelectionSource, selectChangedReaders, sealedRawNodesSql, sqlSelectionView,
  type ExtractionBundle, type LookupAddress, type NodeFacts, type PostingLookup, type ProducerId, type SelectionSource,
  type SqlSelectionSide,
} from './dependency-selection';
import { readBaseDependencySchedule } from './replay-base-schedule';
import { EXTRACTION_RECEIPT } from './replay-extraction';
import { columns } from './replay-facts';
import { IncompatibleOrDamaged } from './replay-refusals';
import type { ReferenceBundlePatch } from './replay-reference-bundles';
import { REFERENCE_FIELDS } from './replay-references';
import { DEPENDENCY_POSTINGS, dependencyReceipt } from './resolution-dependencies';
import { inputOperationKey } from './witnesses';

export type { LookupAddress } from './dependency-selection';

export const INPUT_OPERATION_POSTING_KIND = 'input-operation';
export type UnprovedInputOperation = 'missing-input-operation-reader' | 'unowned-input-operation-reader';

export interface InheritedInputChanges {
  unchanged: InputWitness[];
  changedOperations: string[];
  changedDetectionOperations: string[];
}

/** Compare one current operation against all answers retained for that operation. */
export function classifyInheritedInputChanges(root: string, inherited: readonly InputWitness[]): InheritedInputChanges {
  const groups = new Map<string, InputWitness[]>();
  for (const witness of inherited) {
    const key = inputOperationKey(witness.op);
    const group = groups.get(key);
    if (group) group.push(witness);
    else groups.set(key, [witness]);
  }
  const result: InheritedInputChanges = { unchanged: [], changedOperations: [], changedDetectionOperations: [] };
  for (const [key, group] of groups) {
    const first = group[0]!;
    // One current answer cannot agree with two different inherited digests.
    if (group.every(witness => witness.digest === first.digest) && replayInput(root, first)) {
      result.unchanged.push(first);
    } else if (first.op.profile === 'resolver') {
      result.changedOperations.push(key);
    } else {
      result.changedDetectionOperations.push(key);
    }
  }
  return result;
}

export interface DependencySelection {
  keys: number;
  basePostings: number;
  overlayPostings: number;
  producers: readonly number[];
  changedNodes: ReadonlySet<string>;
  changedOccurrences: number;
  changedLookups: readonly LookupAddress[];
  existingFiles: boolean;
  alignedSlots?: readonly AlignedReferenceSlot[];
  candidateRows?: number;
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
  if (db.prepare('SELECT 1 FROM main.raw_unresolved_refs LIMIT 1').get()) return undefined;
  const schedule = readBaseDependencySchedule(db);
  if (!schedule) return undefined;
  const ordered = db.prepare('SELECT path FROM base.resolution_dependency_files ORDER BY first_raw').all().map(row => row.path);
  const rawPaths = new Set(ordered);
  const current = paths.filter(file => rawPaths.has(file));
  // With no reference file the order check below is vacuous, so an empty population must be
  // proved on its own: the sealed schedule counts none and the base holds no raw reference.
  const proved = ordered.length > 0 ||
    (schedule.population === 0 && !db.prepare('SELECT 1 FROM base.raw_unresolved_refs LIMIT 1').get());
  return proved && current.length === ordered.length && current.every((file, i) => file === ordered[i])
    ? schedule.population : undefined;
}

/** A bundle of this source, with the first reference ID that the aligned route checks. */
interface SchemaBundle extends ExtractionBundle { readonly firstRef?: number }

export interface SchemaSelectionOptions {
  /** The predecessor is an overlay attached as `prior_overlay`; otherwise the base is the predecessor. */
  hasPrior: boolean;
  /** The changed paths whose extraction bundles are replaced. */
  paths: readonly string[];
  bundles?: ReferenceBundlePatch;
  inputPaths?: readonly string[];
  sourceOrderChanged?: boolean;
  changedInputOperations?: readonly string[];
  postExtractIds?: readonly string[];
}

interface SchemaSelection {
  source: SelectionSource;
  /** Absent when the source refuses. */
  detail?: {
    before(path: string): SchemaBundle;
    after(path: string): SchemaBundle;
    baseRefs: SqliteStatement;
    rows: { base: number; overlay: number };
  };
}

/**
 * The keyed sync's staged database: the new bundles in `main`, the old ones in
 * `base` or `prior_overlay`, the new effective graph in temp.nodes and
 * temp.files, and the postings of `base` and `prior_overlay`.
 */
export function schemaSelectionSource(db: SqliteDatabase, options: SchemaSelectionOptions): SelectionSource {
  return openSchemaSelection(db, options).source;
}

function openSchemaSelection(db: SqliteDatabase, {
  hasPrior, paths, bundles, inputPaths = paths, sourceOrderChanged = false, changedInputOperations = [], postExtractIds = [],
}: SchemaSelectionOptions): SchemaSelection {
  if (dependencyReceipt(db, 'base') !== 'sealed') {
    return { source: refusedSelectionSource(new IncompatibleOrDamaged('damaged-dependency-receipt'), paths) };
  }
  if (hasPrior && dependencyReceipt(db, 'prior_overlay') !== 'sealed') {
    return { source: refusedSelectionSource(new IncompatibleOrDamaged('damaged-prior-dependency-receipt'), paths) };
  }
  if (!db.prepare(`SELECT 1 FROM base.sqlite_schema WHERE type = 'index' AND name = 'raw_unresolved_refs_file'`).get()) {
    return { source: refusedSelectionSource(new IncompatibleOrDamaged('missing-base-reference-bundle-index'), paths) };
  }
  const fields = columns(db, 'raw_nodes').filter(field => field !== 'raw_order' && field !== 'updated_at');
  const nodes = fields.join(', ');
  const baseNodes = db.prepare(sealedRawNodesSql('base', nodes, fields.map(field => `b.${field}`).join(', ')));
  const baseRefs = db.prepare(`SELECT id, ${REFERENCE_FIELDS} FROM base.raw_unresolved_refs
    INDEXED BY raw_unresolved_refs_file WHERE file_path = ? ORDER BY id`);
  const baseFile = db.prepare('SELECT 1 FROM base.files WHERE path = ?');
  const fromBase = (file: string): SchemaBundle => {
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
    return (file: string): SchemaBundle => {
      const range = receipt.get(file);
      if (!range) {
        if (local.get(file)) {
          // An older engine stored a file that parsed with a warning and wrote no receipt.
          if (schema === 'prior_overlay') throw new IncompatibleOrDamaged('missing-prior-extraction-receipt');
          // This sync's own stage writes a receipt for every stored file.
          throw new Error(`Missing raw extraction receipt for ${file}`);
        }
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
  // One read per changed path: the derivation and the aligned route share it.
  const remembered = (read: (file: string) => SchemaBundle) => {
    const seen = new Map<string, SchemaBundle>();
    return (file: string) => {
      let bundle = seen.get(file);
      if (!bundle) seen.set(file, bundle = read(file));
      return bundle;
    };
  };
  const before = remembered(hasPrior ? overlayBundle('prior_overlay') : fromBase);
  const after = remembered(overlayBundle('main'));

  let priorMasks: string | undefined;
  const masks = () => priorMasks ??= overlayNodeMasks(db, 'prior_overlay');
  const className = (schema: 'base' | 'prior_overlay') => `SELECT kind, signature, language FROM ${schema}.nodes
    INDEXED BY idx_nodes_name WHERE name = @name AND kind = 'class' AND signature <> ''`;
  const previous: SqlSelectionSide = {
    nodes: (select, filter) => hasPrior
      ? `SELECT ${select} FROM prior_overlay.nodes WHERE ${filter}
        UNION ALL SELECT ${select} FROM base.nodes n WHERE ${filter}
        AND NOT EXISTS (SELECT 1 FROM ${masks()} m WHERE m.node_id = n.id)`
      : `SELECT ${select} FROM base.nodes WHERE ${filter}`,
    files: filter => hasPrior ? `SELECT 1 FROM (
      SELECT path FROM prior_overlay.files WHERE ${filter}
      UNION ALL SELECT f.path FROM base.files f WHERE ${filter}
      AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_path p WHERE p.path = f.path)) LIMIT 1`
      : `SELECT 1 FROM base.files WHERE ${filter} LIMIT 1`,
    classRows: hasPrior ? `${className('base')} UNION ALL ${className('prior_overlay')}` : className('base'),
    bundle: before,
    firstLowerNameOnly: hasPrior,
  };
  const staged: SqlSelectionSide = {
    nodes: (select, filter) => `SELECT ${select} FROM temp.nodes WHERE ${filter}`,
    files: filter => `SELECT 1 FROM temp.files WHERE ${filter} LIMIT 1`,
    classRows: `SELECT kind, signature, language FROM temp.nodes WHERE name = @name AND kind = 'class' AND signature <> ''`,
    bundle: after,
  };

  const postExtractChanges: Iterable<{ before?: NodeFacts; after?: NodeFacts }> = {
    *[Symbol.iterator]() {
      if (!postExtractIds.length) return;
      const priorNodeMasks = overlayNodeMasks(db, 'prior_overlay');
      const previousNode = db.prepare(`SELECT ${nodes} FROM prior_overlay.nodes WHERE id = @id
        UNION ALL SELECT ${nodes} FROM base.nodes WHERE id = @id
          AND NOT EXISTS (SELECT 1 FROM ${priorNodeMasks} m WHERE m.node_id = @id) LIMIT 1`);
      const currentNode = db.prepare(`SELECT ${nodes} FROM temp.nodes WHERE id = ?`);
      for (const id of postExtractIds) yield { before: previousNode.get({ id }), after: currentNode.get(id) };
    },
  };

  // Without reference bundles every posted producer is read (the aligned route
  // and the old-builder feed). With them, a base producer is live while its raw
  // row is unmasked and the prior overlay holds no result of its own.
  const rows = { base: 0, overlay: 0 };
  const priorResult = hasPrior && bundles ? db.prepare(`SELECT 1 FROM prior_overlay.${DEPENDENCY_POSTINGS}
    INDEXED BY resolution_dependency_by_producer WHERE producer = ? LIMIT 1`) : undefined;
  const baseProducer = bundles ? db.prepare(`SELECT r.file_path,
    EXISTS (SELECT 1 FROM prior_overlay.mask_path m WHERE m.path = r.file_path) AS masked
    FROM base.raw_unresolved_refs r WHERE r.rowid = ?`) : undefined;
  const readBase = db.prepare(`SELECT producer FROM base.${DEPENDENCY_POSTINGS} WHERE kind = ? AND key = ?`);
  const readPrior = hasPrior ? db.prepare(`SELECT producer FROM prior_overlay.${DEPENDENCY_POSTINGS} WHERE kind = ? AND key = ?`) : undefined;
  const liveBase = new Map<number, boolean>();
  // The hierarchy feed reads both predecessor schemas; a producer that the prior
  // overlay re-ran wired the edges of its recorded attempts.
  const baseHierarchy = hierarchyFeed(db, 'base');
  const priorHierarchy = hasPrior ? hierarchyFeed(db, 'prior_overlay') : undefined;
  let priorProducer: SqliteStatement | undefined;
  const reranInPrior = (producer: ProducerId) => (priorProducer ??=
    db.prepare('SELECT 1 FROM prior_overlay.resolution_reference_producers WHERE raw_id = ?')).get(producer) !== undefined;
  const postings: PostingLookup = {
    sealed: true,
    *subtypes(node) {
      yield* baseHierarchy.subtypes(node);
      if (priorHierarchy) yield* priorHierarchy.subtypes(node);
    },
    wiredSubtypes: producer => priorHierarchy && reranInPrior(producer)
      ? priorHierarchy.attemptWiring(producer) : baseHierarchy.basalWiring(producer),
    *readers(address) {
      for (const { producer } of readBase.iterate(...address)) {
        rows.base++;
        if (producer <= 0 || bundles?.withdrawn.has(producer)) continue;
        if (baseProducer) {
          let live = liveBase.get(producer);
          if (live === undefined) {
            const owner = baseProducer.get(producer);
            live = !!owner && !owner.masked && !priorResult?.get(producer);
            liveBase.set(producer, live);
          }
          if (!live) continue;
        }
        yield producer;
      }
      if (!readPrior) return;
      for (const { producer } of readPrior.iterate(...address)) {
        rows.overlay++;
        if (producer <= 0 || bundles?.withdrawn.has(producer)) continue;
        yield producer;
      }
    },
  };
  return {
    source: {
      views: { before: sqlSelectionView(db, previous, fields), after: sqlSelectionView(db, staged, fields) },
      postings,
      change: {
        changedPaths: paths, inputPaths, changedInputOperations, sourceOrderChanged, postExtractChanges,
        withdrawn: bundles?.withdrawn ?? new Set(), nodeFields: ANSWER_FACT_FIELDS, ...(bundles ? {} : { legacyUncompared: true }),
      },
    },
    detail: { before, after, baseRefs, rows },
  };
}

/**
 * Compare the receipt ranges for just the edited extraction bundles. The
 * predecessor can inherit a base bundle or have its own raw receipt.
 * A thin wrapper over schemaSelectionSource and selectChangedReaders until its
 * last caller moves: it adds the aligned route's slots and the input-operation
 * reader checks, and keeps the DependencySelection shape its callers read.
 */
export function seekChangedReferenceDependencies(db: SqliteDatabase, paths: readonly string[],
  hasPrior: boolean, {
    alignTouchedSlots = false, bundles, inputPaths = paths, sourceOrderChanged = false,
    changedInputOperations = [], onUnprovedInputOperation, postExtractIds = [],
  }: {
    alignTouchedSlots?: boolean; bundles?: ReferenceBundlePatch; inputPaths?: readonly string[]; sourceOrderChanged?: boolean;
    changedInputOperations?: readonly string[];
    postExtractIds?: readonly string[];
    onUnprovedInputOperation?: (reason: UnprovedInputOperation, operation: string) => void;
  } = {}): DependencySelection | undefined {
  const { source, detail } = openSchemaSelection(db,
    { hasPrior, paths, bundles, inputPaths, sourceOrderChanged, changedInputOperations, postExtractIds });
  const result = selectChangedReaders(source.views, source.postings, source.change);
  if (result.route === 'refused' || !detail) return undefined;
  const producers = new Set<number>(result.producers);
  const alignedSlots: AlignedReferenceSlot[] = [];
  let aligned = alignTouchedSlots;
  let existingFiles = true;
  for (const file of paths) {
    const old = detail.before(file);
    const current = detail.after(file);
    existingFiles &&= old.exists && current.exists;
    if (!aligned) continue;
    const basal = detail.baseRefs.all(file);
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
  // Every changed input operation needs an owned reader in the predecessor.
  const operationReaders = new Map<string, UnprovedInputOperation | null>();
  for (const operation of changedInputOperations) operationReaders.set(operation, 'missing-input-operation-reader');
  if (operationReaders.size) {
    for (const schema of hasPrior ? ['base', 'prior_overlay'] as const : ['base'] as const) {
      const read = db.prepare(`SELECT producer FROM ${schema}.${DEPENDENCY_POSTINGS} WHERE kind = ? AND key = ?`);
      for (const operation of operationReaders.keys()) {
        for (const { producer } of read.iterate(INPUT_OPERATION_POSTING_KIND, operation)) {
          if (!Number.isSafeInteger(producer) || producer <= 0) {
            operationReaders.set(operation, 'unowned-input-operation-reader');
          } else if (operationReaders.get(operation) === 'missing-input-operation-reader') {
            operationReaders.set(operation, null);
          }
        }
      }
    }
  }
  let unprovedOperation = false;
  for (const [operation, reason] of operationReaders) {
    if (reason === null) continue;
    unprovedOperation = true;
    onUnprovedInputOperation?.(reason, operation);
  }
  if (unprovedOperation) return undefined;
  return { keys: result.work.keys, basePostings: detail.rows.base, overlayPostings: detail.rows.overlay,
    producers: [...producers].sort((a, b) => a - b),
    changedNodes: result.changedNodes, changedLookups: result.touchedKeys, changedOccurrences: result.changedOccurrences,
    existingFiles, candidateRows: bundles ? result.work.candidateRows : undefined, ...(aligned ? { alignedSlots } : {}) };
}
