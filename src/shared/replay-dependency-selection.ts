import type { SqliteDatabase, SqliteStatement } from '../db/sqlite-adapter';
import { isDeclarationFile } from '../resolution/ambient-modules';
import { contentClassesNamed, mayBeInContentClass } from '../resolution/content-classes';
import { CLASS_EXPRESSION_REF_LANGUAGES } from '../resolution/js-class-expressions';
import { isJsFamilyFile, PYTHON_TOOL_CONFIGS } from '../resolution/import-resolver';
import { replayInput, type InputWitness } from '../resolution/input-reader';
import { isManualMockPath } from '../resolution/name-matcher';
import { isObjectDataMember, OBJECT_DATA_MEMBER_SQL } from '../resolution/object-members';
import { parseListedMemberId } from '../search/object-member-names';
import { overlayNodeMasks } from './attachment';
import { readBaseDependencySchedule } from './replay-base-schedule';
import { DEPENDENCY_POSTINGS, dependencyReceipt } from './resolution-dependencies';
import { EXTRACTION_RECEIPT } from './replay-extraction';
import { columns } from './replay-facts';
import type { ReferenceBundlePatch } from './replay-reference-bundles';
import { REFERENCE_FIELDS } from './replay-references';
import { inputOperationKey } from './witnesses';

// The extraction marks named class expressions with a signature. A change
// within one can affect CommonJS export binding even if the node is unchanged.
function hasClassExpression(nodes: readonly Record<string, unknown>[]): boolean {
  return nodes.some(node => node.kind === 'class' && node.signature &&
    typeof node.language === 'string' && CLASS_EXPRESSION_REF_LANGUAGES.has(node.language));
}

export type LookupAddress = readonly [kind: string, key: string];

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
  hasPrior: boolean, {
    alignTouchedSlots = false, bundles, inputPaths = paths, sourceOrderChanged = false,
    changedInputOperations = [], onUnprovedInputOperation, postExtractIds = [], contentClassesOf,
  }: {
    alignTouchedSlots?: boolean; bundles?: ReferenceBundlePatch; inputPaths?: readonly string[]; sourceOrderChanged?: boolean;
    changedInputOperations?: readonly string[];
    postExtractIds?: readonly string[];
    onUnprovedInputOperation?: (reason: UnprovedInputOperation, operation: string) => void;
    /**
     * The content classes (resolution/content-classes.ts) an indexed changed
     * file is a member of now. Without it, every class the path can be in.
     */
    contentClassesOf?: (file: string) => readonly string[];
  } = {}): DependencySelection | undefined {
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
  const membershipChanges = new Map<string, boolean>();
  const changedNames = new Set<string>();
  const add = (kind: string, key: string) => contacts.set(`${kind}\0${key}`, [kind, key]);
  const putNode = (node: Record<string, unknown>) => {
    const { id, language, kind, name, qualified_name: qualified, file_path: file } = node as Record<string, string>;
    changedNodes.add(id!);
    changedNames.add(name!);
    add('node', id!);
    add('hierarchy', id!);
    add('graph-file', file!);
    if (isDeclarationFile(file!)) add('ambient', 'declaration-files');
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
  if (sourceOrderChanged) add('source-order', '');
  const operationReaders = new Map<string, UnprovedInputOperation | null>();
  for (const operation of changedInputOperations) {
    operationReaders.set(operation, 'missing-input-operation-reader');
    add(INPUT_OPERATION_POSTING_KIND, operation);
  }
  for (const file of inputPaths) {
    add('source', file);
    if (isDeclarationFile(file)) add('ambient', 'declaration-files');
    if (bundles) add('path-exists', file);
    const basename = file.slice(file.lastIndexOf('/') + 1);
    if (bundles && (PYTHON_TOOL_CONFIGS.has(basename) || basename === 'pyproject.toml' || basename === 'setup.cfg')) {
      add('python-root-set', '');
    }
    if (isManualMockPath(file)) add('manual-mocks', '');
    if (/(?:^|\/)package\.json$/.test(file)) {
      add('workspace-set', '');
      add('declared-package', '');
    }
    if (/\.jsonc?$/i.test(file)) add('alias-config', '');
    if (/(?:^|\/)go\.mod$/.test(file)) add('go-module-layout', '');
  }
  for (const file of paths) {
    const old = before(file);
    const current = after(file);
    existingFiles &&= old.exists && current.exists;
    if (old.exists !== current.exists) {
      add('path-exists', file);
      membershipChanges.set(file, current.exists);
      add('graph-file', file);
      add('source-order', '');
      // A directory listing holds the directory's direct children (QueryBuilder.getFilesInDirectory),
      // so a path that entered or left the indexed set changes its parent's listing and no other (ruling 206).
      const slash = file.lastIndexOf('/');
      add('directory-files', slash < 0 ? '' : file.slice(0, slash));
    }
    if (hasClassExpression(old.nodes) || hasClassExpression(current.nodes)) add('class-expressions', '');
    // Ruling 199: a file that is indexed now (edited, new, renamed in, or newly
    // indexed) and is in a content class may have joined it; one that left it
    // was a member, whose readers read its source.
    if (current.exists && mayBeInContentClass(file)) {
      // Without the reader, every registry class the path can be in (a family's keys need the text).
      for (const id of contentClassesOf ? contentClassesOf(file) : contentClassesNamed(file).map(({ id }) => id)) {
        add('content-class', id);
      }
    }
    if (!inputPaths.includes(file)) {
      add('source', file);
      if (isDeclarationFile(file)) add('ambient', 'declaration-files');
    }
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
  const comparedPaths = new Set(paths);
  if (postExtractIds.length) {
    const priorMasks = overlayNodeMasks(db, 'prior_overlay');
    const previousNode = db.prepare(`SELECT ${nodes} FROM prior_overlay.nodes WHERE id = @id
      UNION ALL SELECT ${nodes} FROM base.nodes WHERE id = @id
        AND NOT EXISTS (SELECT 1 FROM ${priorMasks} m WHERE m.node_id = @id) LIMIT 1`);
    const currentNode = db.prepare(`SELECT ${nodes} FROM temp.nodes WHERE id = ?`);
    for (const id of postExtractIds) {
      const old = previousNode.get({ id });
      const current = currentNode.get(id);
      if (old && current && fields.every(field => old[field] === current[field])) continue;
      if (old) {
        putNode(old);
        comparedPaths.add(old.file_path);
      }
      if (current) {
        putNode(current);
        comparedPaths.add(current.file_path);
      }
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
  const candidateRows = bundles
    ? retainChangedCandidateAnswers(db, fields, contacts, [...comparedPaths], membershipChanges, hasPrior)
    : undefined;
  const priorResult = hasPrior && bundles ? db.prepare(`SELECT 1 FROM prior_overlay.${DEPENDENCY_POSTINGS}
    INDEXED BY resolution_dependency_by_producer WHERE producer = ? LIMIT 1`) : undefined;
  const baseProducer = bundles ? db.prepare(`SELECT r.file_path,
    EXISTS (SELECT 1 FROM prior_overlay.mask_path m WHERE m.path = r.file_path) AS masked
    FROM base.raw_unresolved_refs r WHERE r.rowid = ?`) : undefined;
  const liveBase = new Map<number, boolean>();
  const seek = (schema: 'base' | 'prior_overlay') => {
    const read = db.prepare(`SELECT producer FROM ${schema}.${DEPENDENCY_POSTINGS} WHERE kind = ? AND key = ?`);
    let rows = 0;
    for (const address of contacts.values()) {
      for (const { producer } of read.iterate(...address)) {
        rows++;
        if (address[0] === INPUT_OPERATION_POSTING_KIND) {
          const operation = address[1];
          if (!Number.isSafeInteger(producer) || producer <= 0) {
            operationReaders.set(operation, 'unowned-input-operation-reader');
          } else if (operationReaders.get(operation) === 'missing-input-operation-reader') {
            operationReaders.set(operation, null);
          }
        }
        if (producer <= 0 || bundles?.withdrawn.has(producer)) continue;
        if (schema === 'base' && bundles) {
          let live = liveBase.get(producer);
          if (live === undefined) {
            const owner = baseProducer?.get(producer);
            live = !!owner && !owner.masked && !priorResult?.get(producer);
            liveBase.set(producer, live);
          }
          if (!live) continue;
        }
        producers.add(producer);
      }
    }
    return rows;
  };
  const basePostings = seek('base');
  const overlayPostings = hasPrior ? seek('prior_overlay') : 0;
  let unprovedOperation = false;
  for (const [operation, reason] of operationReaders) {
    if (reason === null) continue;
    unprovedOperation = true;
    onUnprovedInputOperation?.(reason, operation);
  }
  if (unprovedOperation) return undefined;
  return { keys: contacts.size, basePostings, overlayPostings, producers: [...producers].sort((a, b) => a - b),
    changedNodes, changedLookups: [...contacts.values()], changedOccurrences, existingFiles,
    candidateRows, ...(aligned ? { alignedSlots } : {}) };
}

/**
 * The stage and predecessor share all nodes outside the edited bundles.
 * Read the effective graph, including masks and post-extraction changes.
 */
function retainChangedCandidateAnswers(
  db: SqliteDatabase, fields: readonly string[], contacts: Map<string, [kind: string, key: string]>,
  paths: readonly string[], membershipChanges: ReadonlyMap<string, boolean>, hasPrior: boolean,
): number {
  let visited = 0;
  const priorMasks = hasPrior && overlayNodeMasks(db, 'prior_overlay');
  const select = (columns: string, filter: string, order = '', limit = '') => {
    const old = hasPrior
      ? `SELECT ${columns} FROM prior_overlay.nodes WHERE ${filter}
        UNION ALL SELECT ${columns} FROM base.nodes n WHERE ${filter}
        AND NOT EXISTS (SELECT 1 FROM ${priorMasks} m WHERE m.node_id = n.id)`
      : `SELECT ${columns} FROM base.nodes WHERE ${filter}`;
    return [db.prepare(`${old} ${order} ${limit}`),
      db.prepare(`SELECT ${columns} FROM temp.nodes WHERE ${filter} ${order} ${limit}`)] as const;
  };

  // Scope the JavaScript fold to the edited files. SQLite's lower() is ASCII
  // only. It can supply an extra positive witness, but cannot prove a miss.
  const folded = new Map<string, number>();
  const touchedNames = select('name', 'file_path = @file');
  for (const [side, names] of touchedNames.entries()) {
    for (const file of paths) {
      for (const { name } of names.iterate({ file })) {
        visited++;
        const key = (name as string).toLowerCase();
        folded.set(key, (folded.get(key) ?? 0) | (1 << side));
        // The unordered lower-name read can change when re-extraction moves
        // an unchanged declaration to the first arm of the staged view.
        const lower = (name as string).replace(/[A-Z]/g, letter => letter.toLowerCase());
        contacts.set(`lower-name\0${lower}`, ['lower-name', lower]);
      }
    }
  }
  const indexedFold = select('name', 'lower(name) = @key', '', 'LIMIT 1');
  const indexed = compareFilePresence(db, hasPrior, 'path = @file');
  visited += addPythonMembershipContacts(db, contacts, membershipChanges, hasPrior);
  const projection = fields.join(', ');
  const byFile = 'ORDER BY start_line, id';
  const acrossFiles = 'ORDER BY file_path, start_line, id';
  const reads = {
    name: select(projection, 'name = @key', acrossFiles),
    qualified: select(projection, `qualified_name = @key AND NOT ${OBJECT_DATA_MEMBER_SQL}`, acrossFiles),
    // Keep QueryBuilder.getNodesByLowerName's native order. A predecessor
    // overlay's publication does not preserve the stage's union-arm order.
    'lower-name': select('*', 'lower(name) = lower(@key)'),
    'file-name': select(projection, `file_path = @file AND name = @key AND NOT ${OBJECT_DATA_MEMBER_SQL}`, byFile),
    'graph-file': select(projection, `file_path = @key AND (NOT ${OBJECT_DATA_MEMBER_SQL} OR is_exported = 1)`, byFile),
    node: select(projection, 'id = @key'),
  };
  // exportedByName takes the first eligible declaration before reading an
  // export clause. Its alias branch has independent source and graph reads.
  const directExport = select(projection, `file_path = @file AND name = @key
    AND (@members = 1 OR qualified_name = name)
    AND (is_exported = 1 OR (@python = 1 AND kind IN ('function', 'class', 'variable', 'constant')
      AND instr(qualified_name, '::') = 0))`, byFile, 'LIMIT 1');

  const equal = (
    [old, next]: readonly [SqliteStatement, SqliteStatement], args: Record<string, string | number>,
    { single = false, requireHit = false, excludeFields = false } = {},
  ): boolean => {
    const before = old.iterate(args);
    const after = next.iterate(args);
    let seen = false;
    try {
      // The lower-name query returns raw rows in physical order. Skip the
      // same TypeScript/JavaScript fields the resolver filters after reading.
      const read = (rows: typeof before) => {
        while (true) {
          const row = rows.next();
          if (row.done) return row;
          visited++;
          if (!excludeFields || !isObjectDataMember(row.value)) return row;
        }
      };
      while (true) {
        const a = read(before);
        const b = read(after);
        if (a.done && b.done) return seen || !requireHit;
        if (a.done || b.done || single && seen || fields.some(field => a.value[field] !== b.value[field])) return false;
        seen = true;
      }
    } finally {
      before.return?.();
      after.return?.();
    }
  };
  for (const [address, [kind, key]] of contacts) {
    switch (kind) {
      case 'folded-name': {
        const present = folded.get(key) ?? 0;
        if (present === 0 || present === 3 || indexedFold.every(statement => {
          const row = statement.get({ key });
          visited += Number(row !== undefined);
          return typeof row?.name === 'string' && row.name.toLowerCase() === key;
        })) contacts.delete(address);
        break;
      }
      case 'path-exists': {
        const [before, after] = indexed({ file: key.replace(/\\/g, '/') });
        visited += Number(before) + Number(after);
        // fileExists may also see unindexed files, directories or symlinks.
        // Neither a missing file row nor equal bytes establish disk presence.
        if (before && after) contacts.delete(address);
        break;
      }
      case 'graph-file': {
        const [before, after] = indexed({ file: key.replace(/\\/g, '/') });
        visited += Number(before) + Number(after);
        if (before === after && equal(reads[kind], { key })) contacts.delete(address);
        break;
      }
      case 'file-name':
      case 'export-name': {
        const [file, name] = JSON.parse(key) as [string, string];
        if (kind === 'file-name' ? equal(reads[kind], { file, key: name })
          : equal(directExport, { file, key: name, members: Number(!isJsFamilyFile(file)),
            python: Number(file.endsWith('.py')) }, { requireHit: true })) contacts.delete(address);
        break;
      }
      case 'node':
        // A listed object member can be returned without a nodes row.
        if (!parseListedMemberId(key) && equal(reads[kind], { key })) contacts.delete(address);
        break;
      case 'lower-name':
        if (equal(reads[kind], { key }, { single: hasPrior, excludeFields: true })) contacts.delete(address);
        break;
      case 'name':
      case 'qualified':
        if (equal(reads[kind], { key })) contacts.delete(address);
        break;
    }
  }
  return visited;
}

function compareFilePresence(db: SqliteDatabase, hasPrior: boolean, filter: string) {
  const before = db.prepare(hasPrior ? `SELECT 1 FROM (
    SELECT path FROM prior_overlay.files WHERE ${filter}
    UNION ALL SELECT f.path FROM base.files f WHERE ${filter}
    AND NOT EXISTS (SELECT 1 FROM prior_overlay.mask_path p WHERE p.path = f.path)) LIMIT 1`
    : `SELECT 1 FROM base.files WHERE ${filter} LIMIT 1`);
  const after = db.prepare(`SELECT 1 FROM temp.files WHERE ${filter} LIMIT 1`);
  return (args: Record<string, string>) => {
    return [before.get(args) !== undefined, after.get(args) !== undefined] as const;
  };
}

const PATH_RANGE = 'path >= @start AND path < @end';

/**
 * Whether an indexed `.py` file lies below a folder, before and after the change: the folders of the
 * Python module index (import-resolver.ts buildPythonModuleIndex `dirs`), one range probe of each view.
 */
function pythonFolderPresence(db: SqliteDatabase, hasPrior: boolean) {
  const python = compareFilePresence(db, hasPrior, `${PATH_RANGE} AND substr(path, -3) = '.py'`);
  return (dir: string) => python({ start: `${dir}/`, end: `${dir}0` });
}

/** The folders above each Python source of `paths`, the top ('') left out, which always holds Python. */
function pythonSourceFolders(paths: Iterable<string>): Set<string> {
  const directories = new Set<string>();
  for (const path of paths) {
    if (!path.endsWith('.py')) continue;
    for (let end = path.lastIndexOf('/'); end > 0; end = path.lastIndexOf('/', end - 1)) directories.add(path.slice(0, end));
  }
  return directories;
}

/**
 * Whether the sources that entered or left the indexed list change which folders hold Python: a folder
 * above one gained its first indexed `.py` file or lost its last. The Python root set reads the other
 * Python sources only for that (ruling 202), so with changesPythonRootInput (a config by its text, an
 * `__init__.py` or `setup.py` by entering or leaving) it is every way a change can move a root. It is
 * the probe with which the keyed selection touches ('python-root-set','') (addPythonMembershipContacts),
 * and it needs no bundles, so the keyed patch decides with it, before scoped post-extract, whether the
 * roots can be staged up front (C2Review3 finding 1). Runs on the stage: `base`, `prior_overlay` and
 * `temp.files`.
 */
export function movesPythonFolders(db: SqliteDatabase, enteredOrLeft: readonly string[], hasPrior: boolean): boolean {
  const directories = pythonSourceFolders(enteredOrLeft);
  if (directories.size === 0) return false;
  const presence = pythonFolderPresence(db, hasPrior);
  for (const dir of directories) {
    const [before, after] = presence(dir);
    if (before !== after) return true;
  }
  return false;
}

/** The Python import memo records the concrete probes made from its importer. */
function addPythonMembershipContacts(
  db: SqliteDatabase, contacts: Map<string, [kind: string, key: string]>,
  changes: ReadonlyMap<string, boolean>, hasPrior: boolean,
): number {
  if (changes.size === 0) return 0;
  let visited = 0;
  const directories = pythonSourceFolders(changes.keys());
  const suffixes = new Map<string, { sides: number; paths: Set<string> }>();
  for (const [path, added] of changes) {
    const python = path.endsWith('.py');
    if (python) {
      contacts.set(`python-module-file\0${path}`, ['python-module-file', path]);
      const basename = path.slice(path.lastIndexOf('/') + 1);
      const head = basename.slice(0, -3);
      contacts.set(`python-root-head\0${head}`, ['python-root-head', head]);
      if (basename === '__init__.py' || basename === 'setup.py') {
        // Regular packages affect local roots. setup.py makes a service root.
        contacts.set('python-root-set\0', ['python-root-set', '']);
      }
    }
    for (let end = path.lastIndexOf('/'); end > 0; end = path.lastIndexOf('/', end - 1)) {
      const directory = path.slice(0, end);
      for (let start = 0; start < directory.length;) {
        const suffix = directory.slice(start);
        let seen = suffixes.get(suffix);
        if (!seen) suffixes.set(suffix, seen = { sides: 0, paths: new Set() });
        seen.sides |= added ? 2 : 1;
        seen.paths.add(directory);
        const slash = directory.indexOf('/', start);
        if (slash < 0) break;
        start = slash + 1;
      }
    }
  }
  // A directory's path range is indexed on both views. A suffix only admits
  // a positive witness from a concrete directory above a changed file.
  const presence = (probe: (args: Record<string, string>) => readonly [boolean, boolean], dir: string) => {
    const [before, after] = probe({ start: `${dir}/`, end: `${dir}0` });
    visited += Number(before) + Number(after);
    return [before, after] as const;
  };
  if (directories.size > 0) {
    const python = pythonFolderPresence(db, hasPrior);
    for (const dir of directories) {
      const [before, after] = python(dir);
      visited += Number(before) + Number(after);
      if (before === after) continue;
      contacts.set(`python-module-dir\0${dir}`, ['python-module-dir', dir]);
      const head = dir.slice(dir.lastIndexOf('/') + 1);
      contacts.set(`python-root-head\0${head}`, ['python-root-head', head]);
      // A namespace directory can expose a configured root.
      contacts.set('python-root-set\0', ['python-root-set', '']);
    }
  }
  if (suffixes.size > 0) {
    const exists = compareFilePresence(db, hasPrior, PATH_RANGE);
    for (const [suffix, { sides, paths }] of suffixes) {
      if (sides === 3 || [...paths].some(dir => presence(exists, dir).every(Boolean))) continue;
      contacts.set(`python-folder-suffix\0${suffix}`, ['python-folder-suffix', suffix]);
    }
  }
  return visited;
}
