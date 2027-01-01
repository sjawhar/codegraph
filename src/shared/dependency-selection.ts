import type { SqliteDatabase, SqliteStatement } from '../db/sqlite-adapter';
import { isDeclarationFile } from '../resolution/ambient-modules';
import { contentClassesNamed, mayBeInContentClass } from '../resolution/content-classes';
import { isIgnoredGoModuleDir } from '../resolution/go-module';
import { getFrameworkResolver } from '../resolution/frameworks';
import { GO_HEADER_KIND, goHeaderKeyRange } from '../resolution/go-file-header';
import { isJsFamilyFile, PYTHON_TOOL_CONFIGS } from '../resolution/import-resolver';
import type { InputOperation } from '../resolution/input-reader';
import { CLASS_EXPRESSION_REF_LANGUAGES } from '../resolution/js-class-expressions';
import { isManualMockPath } from '../resolution/name-matcher';
import {
  declaredClass, declaredPackagePrefix, DECLARED_PACKAGE_KIND, inventoryNames, isScopeManifest, manifestNames,
  PACKAGE_INVENTORY_KIND, parseDeclaredPackageKey, parseInventoryKey,
} from '../resolution/manifest-scope';
import { isObjectDataMember, OBJECT_DATA_MEMBER_SQL } from '../resolution/object-members';
import { parseListedMemberId } from '../search/object-member-names';
import { LANGUAGES } from '../types';
import { columns } from './replay-facts';
import { IncompatibleOrDamaged, RetryOrRefuse } from './replay-refusals';
import { REFERENCE_FIELDS } from './replay-row-fields';
import { BASE_SOURCE_PATHS, decodeSourcePaths, movedSourcePaths } from './replay-source-order';
import {
  DEPENDENCY_POSTINGS, dependencyReceipt, HIERARCHY_LOOKUP_SEPARATOR, HIERARCHY_VISIBILITY_KIND, hierarchyLookupKey,
  INPUT_OPERATION_POSTING_KIND,
} from './resolution-dependencies';

// Ruling 136 item 2 selects the readers whose answer at a touched lookup
// changed. One derivation (selectChangedReaders) reads two sources through the
// same interface: the keyed sync's staged database (schemaSelectionSource in
// replay-dependency-selection.ts) and T3's base update (parentBaseSelectionSource
// below). This module imports no replay driver module, so a base update can
// load it without the overlay replay code.

export type LookupAddress = readonly [kind: string, key: string];
/** A reader: a positive base reference id (a raw_unresolved_refs rowid, or for the parent base source also an appended resolution_post_extract_refs id), or a negative local overlay occurrence id. */
export type ProducerId = number;

/**
 * The node fields that decide a lookup's answer (scoring and visibility). One
 * list, read by D3's carry rule and by answer comparison (R6). Each member is
 * read by the resolver when it ranks or admits a candidate:
 * - language: name-matcher.ts:207-224 (per-language visibility of a candidate)
 * - start_line: name-matcher.ts:370, 646 (nearest and enclosing declaration)
 * - end_line: name-matcher.ts:646, 16149 (enclosing range of a reference)
 * - start_column: name-matcher.ts:2249, 2483 (same-line order, global words)
 * - end_column: name-matcher.ts:16149, js-class-expressions.ts:64 (range end on the reference's line)
 * - docstring: name-matcher.ts:3320 (implicit record accessor)
 * - signature: name-matcher.ts:638, 21952 (receiver type, C++ free function)
 * - visibility: name-matcher.ts:4839 (private definitions are file-local)
 * - is_exported: import-resolver.ts:324-325, index.ts:1266-1271 (exported names of a file)
 * - is_static: js-super-calls.ts:58, vbnet-receivers.ts:1415 (static against instance members)
 * - is_abstract: name-matcher.ts:16688-16690 (`super` skips abstract members)
 * - decorators: name-matcher.ts:5633, import-resolver.ts:3182 (pytest fixtures, Kotlin expect/actual)
 * - return_type: name-matcher.ts:6817, 17418 (receiver type of a call result)
 * Not listed: `type_parameters` and `is_async` (written by the extractor, read by no
 * resolver code) and `updated_at`. __tests__/shared-selection-sources.test.ts derives
 * this split from resolver answers.
 */
export const ANSWER_FIELDS = [
  'language', 'start_line', 'end_line', 'start_column', 'end_column', 'docstring', 'signature',
  'visibility', 'is_exported', 'is_static', 'is_abstract', 'decorators', 'return_type',
] as const;
/** The facts a line inserted above a declaration changes: its ID (which holds its line) and its position. */
const MOVED_FIELDS: ReadonlySet<string> = new Set(['id', 'start_line', 'end_line', 'start_column', 'end_column']);
/** The node facts that name a declaration (spec item S-f): ID, kind, name, qualified name and file. */
export const IDENTITY_FIELDS = ['id', 'kind', 'name', 'qualified_name', 'file_path'] as const;
/** Every fact whose change makes a declaration changed (S-f): the identity facts and ANSWER_FIELDS. */
export const ANSWER_FACT_FIELDS: readonly string[] = [...IDENTITY_FIELDS, ...ANSWER_FIELDS];

export type NodeFacts = Readonly<{ id: string; kind: string; name: string; file_path: string } & Record<(typeof ANSWER_FIELDS)[number], string | number | null>>;
export type ReferenceFacts = Readonly<{ id: number } & Record<string, string | number | null>>; // REFERENCE_FIELDS

/** Whether two node rows (SQLite column names) agree on every answer fact. */
export function answerFactsEqual(a: Readonly<Record<string, unknown>>, b: Readonly<Record<string, unknown>>): boolean {
  return ANSWER_FACT_FIELDS.every(field => a[field] === b[field]);
}

export interface ExtractionBundle { readonly exists: boolean; readonly nodes: readonly NodeFacts[]; readonly refs: readonly ReferenceFacts[] }

export type CandidateLookup =
  | { kind: 'name' | 'qualified' | 'lower-name' | 'graph-file' | 'node' | 'folded-name' | 'node-kind'; key: string }
  | { kind: 'language-kind'; language: string; nodeKind: string }
  | { kind: 'extends' | 'supertype'; node: string }
  | { kind: 'supertype-name'; node: string; language: string }
  | { kind: 'file-name'; file: string; name: string }
  | { kind: 'export-name'; file: string; name: string; members: boolean; python: boolean };

/** One side of the change: the predecessor graph ('before') or the target graph ('after'). */
export interface SelectionView {
  bundle(path: string): ExtractionBundle;
  /** Effective rows for one lookup, in the order the resolver reads them. */
  candidates(lookup: CandidateLookup): Iterable<NodeFacts>;
  fileIndexed(path: string): boolean;
  anyFileUnder(directory: string, filter: 'any' | 'python'): boolean;
  classExpressionNamed(name: string): boolean;
  /** Whether a manual mock (isManualMockPath) holds an effective node that is no object data member: manualMockNames is then not null. */
  anyManualMock(): boolean;
  /** Whether an effective file directly in project-relative `directory` ('' = the root) is a `.go` file. */
  goFileIn(directory: string): boolean;
  /** Added for today's derivation: the name of every effective node in `path`, in any order (the folded-name and lower-name probes). */
  namesInFile(path: string): Iterable<string>;
}

/** Reverse postings of the predecessor. */
export interface PostingLookup {
  readonly sealed: boolean;   // every predecessor schema's dependency receipt is sealed; false is IncompatibleOrDamaged, raised by part a's proof module (R6)
  readers(address: LookupAddress): Iterable<ProducerId>;      // live producers only
  /**
   * Added: the typed reason the predecessor's receipts cannot be read (an unsealed
   * dependency receipt, or a base without the raw reference bundle index).
   * selectChangedReaders returns it as the refused route.
   */
  readonly refusal?: IncompatibleOrDamaged;
  /**
   * Added: the predecessor's hierarchy feed (section 6 kind table, `extends`, `supertype`,
   * `supertype-name`, `hierarchy-visibility`): the sources of its `extends` and `implements`
   * edges into `node`.
   */
  subtypes(node: string): Iterable<string>;
  /** Added: the sources of the `extends` and `implements` edges `producer` wired as a prerequisite in the predecessor. */
  wiredSubtypes(producer: ProducerId): Iterable<string>;
  /**
   * Added (T3's Medium 11): whether the predecessor posted a resolver input operation on `path`
   * (`input-operation`: any operation, any producer, an unowned read included). The alias loader
   * reads each configuration file, its `extends` chain included, through the resolver's input
   * reader and probes it first, so only such a JSON file can change an alias map.
   */
  inputRead(path: string): boolean;
  /**
   * Added (L9): the distinct keys the predecessor posted under `kind`, readers live or not, each
   * once. With no `start`, every key: the root-set readers key `python-root-set` by the roots
   * fingerprint they read, and the change side touches each posted fingerprint the target's
   * differs from (census item 7). With `start` alone, the keys that start with it: a scope
   * manifest's `declared-package` keys (census items 3 and 6). With both, the keys in
   * [start, end): a changed file's `go-header` keys (goHeaderKeyRange, census item 4).
   */
  postedKeys(kind: string, start?: string, end?: string): Iterable<string>;
}

/**
 * The resolving frameworks (ReferenceResolver.getDetectedFrameworks, the names that
 * `resolver_frameworks_at_index` records) of the predecessor and of the target. `before`
 * is null when the predecessor recorded none.
 */
export interface FrameworkSets { readonly before: readonly string[] | null; readonly after: readonly string[] }

export interface ChangeSet {
  readonly changedPaths: readonly string[];                   // replaced bundles: added, changed, deleted
  readonly inputPaths: readonly string[];                     // changed non-source inputs
  readonly changedInputOperations: readonly string[];
  readonly sourceOrderChanged: boolean;
  readonly postExtractChanges: Iterable<{ before?: NodeFacts; after?: NodeFacts }>;
  readonly withdrawn: ReadonlySet<ProducerId>;                // producers of replaced bundles; always re-resolved
  /** Added: the node columns whose change makes a node changed: ANSWER_FACT_FIELDS (S-f), never a column no resolver reads. */
  readonly nodeFields: readonly string[];
  /** Added: the framework sets that the resolver's `framework-set` reads answer from, before and after the edit. */
  readonly frameworks: FrameworkSets;
  /**
   * The content classes (resolution/content-classes.ts) an indexed changed
   * file is a member of now. Without it, every class the path can be in.
   */
  readonly contentClassesOf?: (file: string) => readonly string[];
  /**
   * Added (L9, census item 7): the target's Python root-set key, the roots fingerprint its
   * resolver reads (PythonModuleLayout.rootsFingerprint). Read only when a root input changed.
   * Absent: unknown, and every posted root-set key is touched.
   */
  readonly targetPythonRoots?: () => string;
  /**
   * Added (L9): the target's bounded text of a changed input (readCheckoutInput), or null when it is
   * absent. Without it a manifest's edit re-runs every reader of the manifest's names.
   */
  readonly readInput?: (path: string) => string | null;
  /**
   * Added: the module path the target's go.mod in a project-relative directory ('' = the root)
   * declares, null for none (ReferenceResolver.goModulePathAt). Read only when a go.mod or a Go
   * package directory changes, and required then.
   */
  readonly goModulePath?: (directory: string) => string | null;
  /**
   * Added: the `go-header` key the target's text gives a changed path (goHeaderKeyOfBytes),
   * or undefined where the source does not read the target's text. Every `go-header` key of a
   * changed path other than this one is touched, so undefined touches them all.
   */
  readonly goHeaderKey?: (path: string) => string | undefined;
}

export type SelectionResult =
  | { route: 'keyed'; producers: readonly ProducerId[]; touchedKeys: readonly LookupAddress[];
      changedNodes: ReadonlySet<string>; changedOccurrences: number;
      /** A root input changed, so the posted root-set keys were compared with the target's (L9PyRoot merge). */
      rootSetCompared: boolean;
      work: { keys: number; postingRows: number; candidateRows: number } }
  | { route: 'refused'; refusal: IncompatibleOrDamaged | RetryOrRefuse };   // D1, replay-refusals.ts

export interface SelectionSource { readonly views: { readonly before: SelectionView; readonly after: SelectionView }; readonly postings: PostingLookup; readonly change: ChangeSet }

export interface ParentBaseInput {
  readonly changedPaths: readonly string[];
  readonly inputPaths?: readonly string[];
  readonly changedInputOperations?: readonly string[];
  /** The target's resolving frameworks: getDetectedFrameworks of a resolver that detected over T. */
  readonly targetFrameworks: readonly string[];
  /** As ChangeSet.targetPythonRoots: a resolver over T (ReferenceResolver.pythonRootSetKey). */
  readonly targetPythonRoots?: () => string;
  /**
   * The content classes each changed file of T is in now, read from T's checkout
   * (content-class-stage.ts contentClassReader), as the keyed sync reads them for
   * schemaSelectionSource. Without it the derivation would touch every class the
   * path can be in (ChangeSet.contentClassesOf), which the keyed sync does not.
   */
  readonly contentClassesOf: (file: string) => readonly string[];
  /** As ChangeSet.readInput, over T. */
  readonly readInput?: (path: string) => string | null;
  /** As ChangeSet.goModulePath: ReferenceResolver.goModulePathAt of a resolver over T. */
  readonly goModulePath?: (directory: string) => string | null;
}

/** The resolving frameworks that `schema` recorded (CodeGraph.stampIndexedFrameworks), or null when it recorded none. */
export function recordedResolverFrameworks(db: SqliteDatabase, schema: 'base' | 'prior_overlay'): readonly string[] | null {
  if (!hasTable(db, schema, 'project_metadata')) return null;
  const row = db.prepare(`SELECT value FROM ${schema}.project_metadata WHERE key = 'resolver_frameworks_at_index'`).get();
  if (typeof row?.value !== 'string') return null;
  try {
    const names: unknown = JSON.parse(row.value);
    return Array.isArray(names) && names.every(name => typeof name === 'string') ? names : null;
  } catch {
    return null;
  }
}

/**
 * The languages whose resolving framework set (getResolvingFrameworks) differs: the languages of
 * each framework in one set only, and every language for a framework with no language list, an
 * unknown framework name or a predecessor that recorded no set.
 */
function changedFrameworkLanguages({ before, after }: FrameworkSets): Iterable<string> {
  if (before === null) return LANGUAGES;
  const previous = new Set(before);
  const next = new Set(after);
  const languages = new Set<string>();
  for (const name of [...before.filter(name => !next.has(name)), ...after.filter(name => !previous.has(name))]) {
    const framework = getFrameworkResolver(name);
    const listed = framework?.resolveLanguages ?? framework?.languages;
    if (!listed) return LANGUAGES;
    for (const language of listed) languages.add(language);
  }
  return languages;
}

// The extraction marks named class expressions with a signature. A change
// within one can affect CommonJS export binding even if the node is unchanged.
export function hasClassExpression(nodes: Iterable<Readonly<Record<string, unknown>>>): boolean {
  for (const node of nodes) {
    if (node.kind === 'class' && node.signature &&
      typeof node.language === 'string' && CLASS_EXPRESSION_REF_LANGUAGES.has(node.language)) return true;
  }
  return false;
}

/** A build or tool config the Python root discovery reads, by its name (ruling 202). */
function isPythonRootConfig(file: string): boolean {
  const basename = file.slice(file.lastIndexOf('/') + 1);
  return PYTHON_TOOL_CONFIGS.has(basename) || basename === 'pyproject.toml' || basename === 'setup.cfg';
}

/** The path of an `input-operation` key (witnesses.ts inputOperationKey: [op, path, profile, ...]). */
function inputOperationPath(operation: string): string {
  const identity: unknown = JSON.parse(operation);
  return Array.isArray(identity) && typeof identity[1] === 'string' ? identity[1] : '';
}

/** Whether a mock file's nodes give manualMockNames a name: it reads every node but an object data member. */
function declaresManualMockName(nodes: readonly NodeFacts[]): boolean {
  return nodes.some(node => !isObjectDataMember(node as unknown as Parameters<typeof isObjectDataMember>[0]));
}

const isGoModPath = (file: string) => /(?:^|\/)go\.mod$/.test(file);

/** The project-relative directory of `file`, '' for the root (ReferenceResolver's goDirOf). */
function parentDir(file: string): string {
  const slash = file.lastIndexOf('/');
  return slash < 0 ? '' : file.slice(0, slash);
}

/**
 * Touch the `go-module-layout` keys (goModuleLayoutKeys, resolution/go-module.ts) whose
 * answer the change can move. getGoPackageDir's answer follows the module path of each
 * go.mod and which modules getGoModules lists: the root's, and the nearest of each directory
 * holding an indexed Go file. loadGoModule reads only the `module` directive, so a go.mod
 * whose path a predecessor reader saw (a `module` key) and the target keeps moves nothing.
 */
function addGoModuleLayoutContacts(
  { before, after }: { before: SelectionView; after: SelectionView }, postings: PostingLookup, change: ChangeSet,
  goModDirs: ReadonlySet<string>, goFileDirs: { added: ReadonlySet<string>; deleted: ReadonlySet<string> },
  add: (kind: string, key: string) => void,
): void {
  const modulePath = change.goModulePath;
  if (!modulePath) throw new Error('A Go module layout change needs the target module paths (ChangeSet.goModulePath)');
  const touch = (...key: string[]) => add('go-module-layout', JSON.stringify(key));
  const read = (...key: string[]) => !postings.readers(['go-module-layout', JSON.stringify(key)])[Symbol.iterator]().next().done;
  // The nearest go.mod at or above `dir` that declares a module, in the target (nearestGoModule).
  const nearest = (dir: string) => {
    for (let at = dir; ; at = parentDir(at)) {
      const found = modulePath(at);
      if (found !== null) return { dir: at, path: found };
      if (at === '') return null;
    }
  };
  for (const dir of goModDirs) {
    const target = modulePath(dir);
    if (target !== null && read('module', dir, target)) continue;
    touch('dir', dir);
    if (target !== null) touch('path', target);
    // Without a module here the directories below fall to the module above, and with a new
    // one they leave it; the importing files' own module changes. A module path change leaves
    // both as they were, but a go.mod whose module no reader matched may be new. The root's
    // module is always listed, so of it only a tie can turn on an own module.
    if (dir === '' || (target !== null && read('dir', dir))) continue;
    const above = nearest(parentDir(dir));
    if (!above) continue;
    touch('tie', above.path);
    if (above.dir !== '') {
      touch('dir', above.dir);
      touch('path', above.path);
    }
  }
  for (const [dirs, added] of [[goFileDirs.added, true], [goFileDirs.deleted, false]] as const) {
    for (const dir of dirs) {
      // The directory still, or already, holds a Go file: getGoModules lists the same modules.
      if ((added ? before : after).goFileIn(dir)) continue;
      const module = nearest(dir);
      if (!module || module.dir === '' || isIgnoredGoModuleDir(module.dir)) continue;
      // The module can enter or leave the list, which also moves its place among modules of one path.
      touch('tie', module.path);
      if (!added) touch('dir', module.dir);
      else if (!read('module', module.dir, module.path)) touch('path', module.path);
    }
  }
}

/**
 * Select the readers whose answers the change can alter: the touched lookup
 * addresses (ruling 136 item 2), less those whose ordered candidate answers
 * are equal on both sides, and the live readers posted at what remains.
 * A typed refusal from either source is the refused route; the derivation has
 * no edit-shape exit.
 */
export function selectChangedReaders(
  views: { before: SelectionView; after: SelectionView }, postings: PostingLookup, change: ChangeSet,
): SelectionResult {
  if (postings.refusal) return { route: 'refused', refusal: postings.refusal };
  if (!postings.sealed) return { route: 'refused', refusal: new IncompatibleOrDamaged('damaged-dependency-receipt') };
  try {
    return deriveChangedReaders(views, postings, change);
  } catch (error) {
    if (error instanceof IncompatibleOrDamaged || error instanceof RetryOrRefuse) return { route: 'refused', refusal: error };
    throw error;
  }
}

/**
 * The manifests getWorkspacePackages answers from: every package.json and
 * oh-package.json5, and the pnpm-workspace.yaml beside each (workspace-packages.ts:
 * readWorkspaceGlobs, collectPathDeps). An edit of any of them touches
 * ('workspace-set', ''), the read its callers record.
 */
const WORKSPACE_MANIFEST = /(?:^|\/)(?:package\.json|oh-package\.json5|pnpm-workspace\.yaml)$/;

function deriveChangedReaders(
  { before, after }: { before: SelectionView; after: SelectionView }, postings: PostingLookup, change: ChangeSet,
): SelectionResult {
  const fields = change.nodeFields;
  const contacts = new Map<string, LookupAddress>();
  const changedNodes = new Set<string>();
  const membershipChanges = new Map<string, boolean>();
  const changedNames = new Set<string>();
  const add = (kind: string, key: string) => contacts.set(`${kind}\0${key}`, [kind, key]);
  const putNode = (node: Readonly<Record<string, unknown>>) => {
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
  // Types whose supertype answer can change because a replaced bundle adds, removes
  // or retargets one of their extends or implements references.
  const hierarchyOwners = new Set<string>();
  let changedOccurrences = 0;
  // A change that can move the Python root set: a build or tool config, or (in
  // addPythonMembershipContacts) a package top, a setup.py or a Python directory.
  const rootInputs = { changed: false };
  if (change.sourceOrderChanged) add('source-order', '');
  // The directories of changed go.mod files, and of Go files added and deleted: addGoModuleLayoutContacts.
  const goModDirs = new Set<string>();
  const goFileDirs = { added: new Set<string>(), deleted: new Set<string>() };
  for (const operation of change.changedInputOperations) {
    add(INPUT_OPERATION_POSTING_KIND, operation);
    // The Python root discovery reads build and tool configs (PYTHON_ROOT_SET_PRODUCER): a
    // changed answer for one, a config added, deleted or edited, can move the root set.
    if (isPythonRootConfig(inputOperationPath(operation))) rootInputs.changed = true;
    // A go.mod that appears where the resolver read none is a changed inherited operation.
    const file = inputOperationPath(operation);
    if (isGoModPath(file)) goModDirs.add(parentDir(file));
  }
  // The resolver posts ('framework-set', language) for the frameworks that resolve a reference
  // written in that language (frameworksFor, src/resolution/index.ts).
  for (const language of changedFrameworkLanguages(change.frameworks)) add('framework-set', language);
  for (const file of change.inputPaths) {
    add('source', file);
    if (isDeclarationFile(file)) add('ambient', 'declaration-files');
    add('path-exists', file);
    if (isPythonRootConfig(file)) rootInputs.changed = true;
    // No reference reader posts `workspace-set`, `declared-package` or `alias-config` at the key ''
    // (L9): a reader posts the derived workspace map and alias map inputs, and what each scope
    // manifest says of its name (below). The keys stay for the synthesis passes, which still post
    // these whole-domain reads (synthesis-reads.ts), and for a predecessor built before.
    if (WORKSPACE_MANIFEST.test(file)) add('workspace-set', '');
    if (/(?:^|\/)package\.json$/.test(file)) {
      add('declared-package', '');
      // projectPackageNames reads the package.json at or above each indexed directory.
      add('project-package-inventory', '');
    }
    // A JSON file no resolver read cannot change an alias map (T3's Medium 11).
    if (/\.jsonc?$/i.test(file) && postings.inputRead(file)) add('alias-config', '');
    if (isGoModPath(file)) {
      // Bases from before the keyed go-module-layout reads posted ('go-module-layout', '').
      add('go-module-layout', '');
      goModDirs.add(parentDir(file));
    }
  }
  // A scope manifest's edit re-runs the readers whose name it now classes otherwise
  // (declaredPackageKey): each posted class against the one the target's text gives. A version
  // bump or another dependency changes no class. With no target text, every reader of it re-runs.
  for (const file of new Set([...change.inputPaths, ...change.changedPaths])) {
    if (!isScopeManifest(file)) continue;
    const names = change.readInput && manifestNames(file, change.readInput(file));
    for (const key of postings.postedKeys(DECLARED_PACKAGE_KIND, declaredPackagePrefix(file))) {
      const posted = parseDeclaredPackageKey(key);
      if (!names || !posted || posted.file !== file || declaredClass(names, posted.name) !== posted.declared) {
        add(DECLARED_PACKAGE_KIND, key);
      }
    }
  }
  const inputs = new Set(change.inputPaths);
  const membership: string[] = [];
  let mockSetMayEmpty = false;
  for (const file of change.changedPaths) {
    const old = before.bundle(file);
    const current = after.bundle(file);
    if (old.exists !== current.exists) {
      membership.push(file);
      add('path-exists', file);
      membershipChanges.set(file, current.exists);
      add('graph-file', file);
      add('source-order', '');
      // A directory listing holds the directory's direct children (QueryBuilder.getFilesInDirectory),
      // so a path that entered or left the indexed set changes its parent's listing and no other (ruling 206;
      // C2Review M4 b88428c0, ported from replay-dependency-selection.ts at the P1b merge).
      const slash = file.lastIndexOf('/');
      add('directory-files', slash < 0 ? '' : file.slice(0, slash));
      // An indexed directory can come or go, and with it the package.json files projectPackageNames reads.
      add('project-package-inventory', '');
      if (file.endsWith('.go')) goFileDirs[current.exists ? 'added' : 'deleted'].add(parentDir(file));
    }
    if (isGoModPath(file)) goModDirs.add(parentDir(file));
    if (hasClassExpression(old.nodes) || hasClassExpression(current.nodes)) add('class-expressions', '');
    // Ruling 199: a file that is indexed now (edited, new, renamed in, or newly
    // indexed) and is in a content class may have joined it; one that left it
    // was a member, whose readers read its source.
    if (current.exists && mayBeInContentClass(file)) {
      // Without the reader, every registry class the path can be in (a family's keys need the text).
      for (const id of change.contentClassesOf ? change.contentClassesOf(file) : contentClassesNamed(file).map(({ id }) => id)) {
        add('content-class', id);
      }
    }
    // manualMockNames (resolution/index.ts) answers null when no manual mock declares a
    // name, else which names. The mock-free view it gates differs from the whole graph
    // only by mock nodes, and a changed mock node touches its own name, lower-name,
    // qualified and kind keys below. So only a mock file that comes, goes, or starts or
    // stops declaring a name can move the answer to null or from it.
    if (isManualMockPath(file) &&
      (old.exists !== current.exists || declaresManualMockName(old.nodes) !== declaresManualMockName(current.nodes))) {
      mockSetMayEmpty = true;
    }
    if (!inputs.has(file)) {
      add('source', file);
      if (isDeclarationFile(file)) add('ambient', 'declaration-files');
    }
    add('deferred-member-file', file);
    const nextNodes = new Map<unknown, Readonly<Record<string, unknown>>>(current.nodes.map(node => [node.id, node]));
    for (const node of old.nodes as readonly Readonly<Record<string, unknown>>[]) {
      const next = nextNodes.get(node.id);
      nextNodes.delete(node.id);
      if (next && fields.every(field => node[field] === next[field])) continue;
      putNode(node);
      if (next) putNode(next);
    }
    for (const node of nextNodes.values()) putNode(node);
    const oldClauses = hierarchyClauses(old.refs);
    const newClauses = hierarchyClauses(current.refs);
    for (const owner of new Set([...oldClauses.keys(), ...newClauses.keys()])) {
      if (JSON.stringify(oldClauses.get(owner)) !== JSON.stringify(newClauses.get(owner))) hierarchyOwners.add(owner);
    }
    const count = Math.max(old.refs.length, current.refs.length);
    for (let i = 0; i < count; i++) {
      const previous = old.refs[i];
      const next = current.refs[i];
      if (previous && next && Object.keys(previous).every(field => field === 'id' || previous[field] === next[field])) continue;
      changedOccurrences++;
    }
  }
  addInventoryContacts({ before, after }, postings, change, membership, add);
  if (mockSetMayEmpty && before.anyManualMock() !== after.anyManualMock()) add('manual-mocks', '');
  if (goModDirs.size || goFileDirs.added.size || goFileDirs.deleted.size) {
    addGoModuleLayoutContacts({ before, after }, postings, change, goModDirs, goFileDirs, add);
  }
  // A Go header reader (go-file-header.ts) posted the header it read in its key. Its
  // answer changes only when the target's text gives that file another header.
  for (const file of new Set([...change.changedPaths, ...change.inputPaths])) {
    const [start, end] = goHeaderKeyRange(file);
    let current: string | undefined | null = null;
    for (const key of postings.postedKeys(GO_HEADER_KIND, start, end)) {
      if (current === null) current = change.goHeaderKey?.(file);
      if (key !== current) add(GO_HEADER_KIND, key);
    }
  }
  const comparedPaths = new Set(change.changedPaths);
  for (const { before: old, after: current } of change.postExtractChanges) {
    if (old && current && fields.every(field => (old as Record<string, unknown>)[field] === (current as Record<string, unknown>)[field])) continue;
    if (old) {
      putNode(old);
      comparedPaths.add(old.file_path);
    }
    if (current) {
      putNode(current);
      comparedPaths.add(current.file_path);
    }
  }
  // A declaration outside an expression can also change whether the name
  // is visible globally. Probe only names whose effective node facts changed.
  if (!contacts.has('class-expressions\0') && changedNames.size > 0) {
    for (const name of changedNames) {
      if (before.classExpressionNamed(name)) {
        add('class-expressions', '');
        break;
      }
    }
  }
  const candidateRows = retainChangedCandidateAnswers(
    { before, after }, fields, contacts, [...comparedPaths], membershipChanges, rootInputs, new Set(change.changedPaths));
  // A root-set reader posts the fingerprint of the roots it read, so it re-runs only when
  // the target's roots are not the ones it saw. A target whose fingerprint is unknown
  // touches every posted key.
  if (rootInputs.changed) {
    const posted = [...postings.postedKeys('python-root-set')];
    const target = posted.length ? change.targetPythonRoots?.() : undefined;
    for (const key of posted) if (key !== target) add('python-root-set', key);
  }
  // Hierarchy reads (section 6 kind table, read through hierarchyFeed). A type's
  // supertype answer can change when it extends or implements a changed node, when a
  // replaced bundle adds, removes or retargets one of its extends or implements
  // references, or when a selected prerequisite producer wired its edge. Every reader
  // of that type's hierarchy re-runs: before resolution the target's edges are not known.
  const hierarchySources = new Set<string>();
  const addHierarchy = (id: string) => {
    if (hierarchySources.has(id)) return;
    hierarchySources.add(id);
    add('hierarchy', id);
    for (const kind of ['extends', 'supertype'] as const) {
      add(kind, id);
      add(HIERARCHY_VISIBILITY_KIND, hierarchyLookupKey(kind, id) + HIERARCHY_READER);
    }
    for (const view of [before, after]) {
      const node = first(view.candidates({ kind: 'node', key: id }));
      if (!node) continue;
      add('supertype-name', node.name);
      add(HIERARCHY_VISIBILITY_KIND, hierarchyLookupKey('supertype-name', node.name, String(node.language)) + HIERARCHY_READER);
    }
  };
  for (const id of changedNodes) for (const source of postings.subtypes(id)) addHierarchy(source);
  for (const id of hierarchyOwners) addHierarchy(id);
  const producers = new Set<ProducerId>();
  let postingRows = 0;
  // A Map's iterator also visits the contacts a selected prerequisite adds below.
  for (const address of contacts.values()) {
    for (const producer of postings.readers(address)) {
      postingRows++;
      if (change.withdrawn.has(producer) || producers.has(producer)) continue;
      producers.add(producer);
      for (const source of postings.wiredSubtypes(producer)) addHierarchy(source);
    }
  }
  return {
    route: 'keyed', producers: [...producers].sort((a, b) => a - b), touchedKeys: [...contacts.values()],
    changedNodes, changedOccurrences, rootSetCompared: rootInputs.changed, work: { keys: contacts.size, postingRows, candidateRows },
  };
}

/**
 * The readers of the project's own package names (inventoryKey) whose name an edit can move in or out
 * of them. projectPackageNames reads the package.json of every folder at or above an indexed file:
 * a changed package.json can add a name its target text holds or drop any name it does not hold, and
 * a folder that gains its first indexed file (or loses its last) adds (or drops) its package.json's
 * names. With no target text every posted name is touched.
 */
function addInventoryContacts(
  { before, after }: { before: SelectionView; after: SelectionView }, postings: PostingLookup, change: ChangeSet,
  membership: readonly string[], add: (kind: string, key: string) => void,
): void {
  const read = (file: string) => change.readInput ? inventoryNames(change.readInput(file)) : undefined;
  // Each source of names: the names it holds in T (undefined: unknown), whether it can add one of
  // them, and which owned names it can drop: those its target text lacks, or those it holds.
  const sources: Array<{ names: ReadonlySet<string> | undefined; gains: boolean; drops: 'lacked' | 'held' | null }> = [];
  for (const file of new Set([...change.inputPaths, ...change.changedPaths])) {
    if (file === 'package.json' || file.endsWith('/package.json')) sources.push({ names: read(file), gains: true, drops: 'lacked' });
  }
  const folders = new Set<string>();
  for (const file of membership) {
    for (let at = file; at.includes('/');) {
      at = at.slice(0, at.lastIndexOf('/'));
      if (folders.has(at)) break;
      folders.add(at);
      const was = before.anyFileUnder(at, 'any');
      const is = after.anyFileUnder(at, 'any');
      if (was !== is) sources.push({ names: read(`${at}/package.json`), gains: is, drops: was ? 'held' : null });
    }
  }
  if (!sources.length) return;
  for (const key of postings.postedKeys(PACKAGE_INVENTORY_KIND, '[')) {
    const posted = parseInventoryKey(key);
    if (!posted || sources.some(({ names, gains, drops }) => !names || (posted.own
      ? drops !== null && (drops === 'held') === names.has(posted.name)
      : gains && names.has(posted.name)))) {
      add(PACKAGE_INVENTORY_KIND, key);
    }
  }
}

const HIERARCHY_REFERENCE_KINDS: ReadonlySet<string> = new Set(['extends', 'implements']);

/** Each owner's extends and implements references in bundle order, as kind and target name. */
function hierarchyClauses(refs: readonly ReferenceFacts[]): Map<string, string[]> {
  const clauses = new Map<string, string[]>();
  for (const ref of refs) {
    if (!HIERARCHY_REFERENCE_KINDS.has(String(ref.reference_kind))) continue;
    const owner = String(ref.from_node_id);
    let list = clauses.get(owner);
    if (!list) clauses.set(owner, list = []);
    list.push(`${String(ref.reference_kind)} ${String(ref.reference_name)}`);
  }
  return clauses;
}
/** The suffix of a live reader's `hierarchy-visibility` posting (resolution-dependencies.ts readHierarchy). */
const HIERARCHY_READER = `${HIERARCHY_LOOKUP_SEPARATOR}r`;

function first<T>(rows: Iterable<T>): T | undefined {
  const iterator = rows[Symbol.iterator]();
  try {
    const row = iterator.next();
    return row.done ? undefined : row.value;
  } finally {
    iterator.return?.();
  }
}

/**
 * The stage and predecessor share all nodes outside the edited bundles.
 * Read the effective graph, including masks and post-extraction changes.
 */
function retainChangedCandidateAnswers(
  { before, after }: { before: SelectionView; after: SelectionView }, fields: readonly string[],
  contacts: Map<string, LookupAddress>, paths: readonly string[], membershipChanges: ReadonlyMap<string, boolean>,
  rootInputs: { changed: boolean },
  reextracted: ReadonlySet<string>,
): number {
  let visited = 0;
  // Scope the JavaScript fold to the edited files. SQLite's lower() is ASCII
  // only. It can supply an extra positive witness, but cannot prove a miss.
  const folded = new Map<string, number>();
  for (const [side, view] of [before, after].entries()) {
    for (const file of paths) {
      for (const name of view.namesInFile(file)) {
        visited++;
        const key = name.toLowerCase();
        folded.set(key, (folded.get(key) ?? 0) | (1 << side));
        // Each name's lower-name read is compared below as a multiset of rows.
        const lower = name.replace(/[A-Z]/g, letter => letter.toLowerCase());
        contacts.set(`lower-name\0${lower}`, ['lower-name', lower]);
      }
    }
  }
  const indexed = (file: string) => [before.fileIndexed(file), after.fileIndexed(file)] as const;
  visited += addPythonMembershipContacts({ before, after }, contacts, membershipChanges, rootInputs);
  const equal = (lookup: CandidateLookup, { requireHit = false } = {}): boolean => {
    const old = before.candidates(lookup)[Symbol.iterator]();
    const next = after.candidates(lookup)[Symbol.iterator]();
    let seen = false;
    try {
      while (true) {
        const a = old.next();
        const b = next.next();
        visited += Number(!a.done) + Number(!b.done);
        if (a.done && b.done) return seen || !requireHit;
        if (a.done || b.done ||
          fields.some(field => (a.value as Record<string, unknown>)[field] !== (b.value as Record<string, unknown>)[field])) return false;
        seen = true;
      }
    } finally {
      old.return?.();
      next.return?.();
    }
  };
  // QueryBuilder.getNodesByLowerName orders its rows by (file_path, start_line, id), all among
  // the compared fields, so two sides that hold the same rows give every reader the same ordered
  // list. This read stays unordered (the stage and a published overlay list the replaced bundles
  // first), so compare its rows as a multiset. Skip the TypeScript and JavaScript object data
  // members the resolver filters after reading.
  const sameRows = (lookup: CandidateLookup): boolean => {
    const rows = (view: SelectionView) => {
      const list: string[] = [];
      for (const row of view.candidates(lookup)) {
        visited++;
        if (isObjectDataMember(row as unknown as Parameters<typeof isObjectDataMember>[0])) continue;
        list.push(JSON.stringify(fields.map(field => (row as Record<string, unknown>)[field])));
      }
      return list.sort();
    };
    const old = rows(before);
    const next = rows(after);
    return old.length === next.length && old.every((row, i) => row === next[i]);
  };
  // A name read whose candidates differ between the sides only in their IDs and positions
  // (MOVED_FIELDS), in replaced bundles: a line inserted above declarations. Resolution binds a name
  // to its candidates in (file_path, start_line, id) order (QueryBuilder.getNodesByName,
  // getNodesByQualifiedName, getNodesByLowerName) and keeps the first of equal ranks (findBestMatch),
  // so the sides are compared in that order, each candidate against the one in its place: the same
  // facts, and either the same row or a moved one, a row of a replaced bundle whose old ID is
  // touched through `node`. A reader whose answer did not move then keeps it: nothing that ranks the
  // candidates changed, and a declaration's ID and position decide no answer in another file while
  // its file keeps their order (__tests__/shared-selection-sources.test.ts, 'a declaration's ID and
  // position never decide an answer in another file while its file keeps their order'); every
  // reference of a replaced bundle is withdrawn and resolved again. A reader whose answer moved
  // posted ('node', its old ID), which stays touched. A move that changes which candidate comes first
  // keeps the key, even between candidates with the same facts ('a declaration that moves ahead of
  // another of its name'), and so does a declaration whose ID survives in another place
  // (__tests__/shared-replay-dependency-selection.test.ts, 'selects ordered readers when two
  // declarations exchange positions'). A row of a file that only post-extraction changed keeps the key: that
  // file's references are not re-resolved. Both sides are sorted by one comparison, so it need not
  // be SQLite's collation: the places that match are the same.
  const factFields = fields.filter(field => !MOVED_FIELDS.has(field));
  type CandidateRow = Readonly<Record<string, unknown>>;
  const resolverOrder = (a: CandidateRow, b: CandidateRow): number => {
    const [fileA, fileB] = [String(a.file_path), String(b.file_path)];
    if (fileA !== fileB) return fileA < fileB ? -1 : 1;
    const lines = Number(a.start_line) - Number(b.start_line);
    if (lines !== 0) return lines;
    const [idA, idB] = [String(a.id), String(b.id)];
    return idA < idB ? -1 : idA > idB ? 1 : 0;
  };
  const onlyMoved = (lookup: CandidateLookup, skip?: (row: CandidateRow) => boolean): boolean => {
    const [old, next] = [before, after].map(view => {
      const list: CandidateRow[] = [];
      for (const row of view.candidates(lookup) as Iterable<CandidateRow>) {
        visited++;
        if (!skip?.(row)) list.push(row);
      }
      return list.sort(resolverOrder);
    });
    if (old!.length !== next!.length) return false;
    const ids = (list: readonly CandidateRow[]) => new Set(list.map(row => String(row.id)));
    const [oldIds, nextIds] = [ids(old!), ids(next!)];
    const values = (row: CandidateRow, of: readonly string[]) => JSON.stringify(of.map(field => row[field]));
    return old!.every((row, place) => {
      const moved = next![place]!;
      if (values(row, fields) === values(moved, fields)) return true;
      const [id, movedId] = [String(row.id), String(moved.id)];
      // One declaration: the same ID, or an ID that left paired with one that arrived. An ID that
      // survives in another place changed places, and the order with it.
      return values(row, factFields) === values(moved, factFields) && reextracted.has(String(row.file_path)) &&
        contacts.has(`node\0${id}`) && (id === movedId || (!nextIds.has(id) && !oldIds.has(movedId)));
    });
  };
  for (const [address, [kind, key]] of contacts) {
    switch (kind) {
      case 'folded-name': {
        const present = folded.get(key) ?? 0;
        if (present === 0 || present === 3 || [before, after].every(view => {
          const row = first(view.candidates({ kind: 'folded-name', key }));
          visited += Number(row !== undefined);
          return typeof row?.name === 'string' && row.name.toLowerCase() === key;
        })) contacts.delete(address);
        break;
      }
      case 'path-exists': {
        const [old, current] = indexed(key.replace(/\\/g, '/'));
        visited += Number(old) + Number(current);
        // fileExists may also see unindexed files, directories or symlinks.
        // Neither a missing file row nor equal bytes establish disk presence.
        if (old && current) contacts.delete(address);
        break;
      }
      case 'graph-file': {
        const [old, current] = indexed(key.replace(/\\/g, '/'));
        visited += Number(old) + Number(current);
        if (old === current && equal({ kind, key })) contacts.delete(address);
        break;
      }
      case 'file-name':
      case 'export-name': {
        const [file, name] = JSON.parse(key) as [string, string];
        if (kind === 'file-name' ? equal({ kind, file, name })
          : equal({ kind, file, name, members: !isJsFamilyFile(file), python: file.endsWith('.py') },
            { requireHit: true })) contacts.delete(address);
        break;
      }
      case 'node':
        // A listed object member can be returned without a nodes row.
        if (!parseListedMemberId(key) && equal({ kind, key })) contacts.delete(address);
        break;
      case 'lower-name':
        if (sameRows({ kind, key }) || onlyMoved({ kind, key }, row =>
          isObjectDataMember(row as unknown as Parameters<typeof isObjectDataMember>[0]))) contacts.delete(address);
        break;
      case 'name':
      case 'qualified':
        if (equal({ kind, key }) || onlyMoved({ kind, key })) contacts.delete(address);
        break;
    }
  }
  return visited;
}

/**
 * The Python import memo records the concrete probes made from its importer. A change
 * that can move the root set sets `rootInputs.changed`; the caller touches the root-set
 * keys the target's roots differ from.
 */
function addPythonMembershipContacts(
  { before, after }: { before: SelectionView; after: SelectionView }, contacts: Map<string, LookupAddress>,
  changes: ReadonlyMap<string, boolean>, rootInputs: { changed: boolean },
): number {
  if (changes.size === 0) return 0;
  let visited = 0;
  const directories = new Set<string>();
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
        rootInputs.changed = true;
      }
    }
    for (let end = path.lastIndexOf('/'); end > 0; end = path.lastIndexOf('/', end - 1)) {
      const directory = path.slice(0, end);
      if (python) directories.add(directory);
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
  const presence = (filter: 'any' | 'python', dir: string) => {
    const old = before.anyFileUnder(dir, filter);
    const current = after.anyFileUnder(dir, filter);
    visited += Number(old) + Number(current);
    return [old, current] as const;
  };
  for (const dir of directories) {
    const [old, current] = presence('python', dir);
    if (old === current) continue;
    contacts.set(`python-module-dir\0${dir}`, ['python-module-dir', dir]);
    const head = dir.slice(dir.lastIndexOf('/') + 1);
    contacts.set(`python-root-head\0${head}`, ['python-root-head', head]);
    // A namespace directory can expose a configured root.
    rootInputs.changed = true;
  }
  for (const [suffix, { sides, paths }] of suffixes) {
    if (sides === 3 || [...paths].some(dir => presence('any', dir).every(Boolean))) continue;
    contacts.set(`python-folder-suffix\0${suffix}`, ['python-folder-suffix', suffix]);
  }
  return visited;
}

/** The SQL relations of one side; sqlSelectionView reads every lookup through them. */
export interface SqlSelectionSide {
  /** A SELECT of `projection` from this side's effective nodes where `filter` holds, without ORDER BY. */
  nodes(projection: string, filter: string): string;
  /** A statement that returns a row when one of this side's effective files matches `filter`. */
  files(filter: string): string;
  /** A SELECT of kind, signature and language of the class rows named @name that the class-expression probe reads. */
  readonly classRows: string;
  bundle(path: string): ExtractionBundle;
}

const ACROSS_FILES = 'ORDER BY file_path, start_line, id';
const BY_FILE = 'ORDER BY start_line, id';

/** A SelectionView over SQL relations, with statements prepared on first use. */
export function sqlSelectionView(db: SqliteDatabase, side: SqlSelectionSide, fields: readonly string[]): SelectionView {
  const projection = fields.join(', ');
  const statements = new Map<string, SqliteStatement>();
  const prepared = (name: string, sql: () => string) => {
    let statement = statements.get(name);
    if (!statement) statements.set(name, statement = db.prepare(sql()));
    return statement;
  };
  const rows = (statement: SqliteStatement, args: Record<string, string | number>): Iterable<NodeFacts> =>
    ({ [Symbol.iterator]: () => statement.iterate(args) as Iterator<NodeFacts> });
  const nodes = (name: string, select: string, filter: string, order = '', limit = '') =>
    prepared(name, () => `${side.nodes(select, filter)} ${order} ${limit}`);
  const range = 'path >= @start AND path < @end';
  return {
    bundle: path => side.bundle(path),
    candidates(lookup) {
      switch (lookup.kind) {
        case 'name':
          return rows(nodes('name', projection, 'name = @key', ACROSS_FILES), { key: lookup.key });
        case 'qualified':
          return rows(nodes('qualified', projection, `qualified_name = @key AND NOT ${OBJECT_DATA_MEMBER_SQL}`, ACROSS_FILES),
            { key: lookup.key });
        // Unordered: the derivation compares these rows as a multiset, which
        // QueryBuilder.getNodesByLowerName's total order makes exact.
        case 'lower-name':
          return rows(nodes('lower-name', '*', 'lower(name) = lower(@key)'), { key: lookup.key });
        case 'folded-name':
          return rows(nodes('folded-name', 'name', 'lower(name) = @key', '', 'LIMIT 1'), { key: lookup.key });
        case 'file-name':
          return rows(nodes('file-name', projection,
            `file_path = @file AND name = @key AND NOT ${OBJECT_DATA_MEMBER_SQL}`, BY_FILE), { file: lookup.file, key: lookup.name });
        case 'graph-file':
          return rows(nodes('graph-file', projection,
            `file_path = @key AND (NOT ${OBJECT_DATA_MEMBER_SQL} OR is_exported = 1)`, BY_FILE), { key: lookup.key });
        case 'node':
          return rows(nodes('node', projection, 'id = @key'), { key: lookup.key });
        // exportedByName takes the first eligible declaration before reading an
        // export clause. Its alias branch has independent source and graph reads.
        case 'export-name':
          return rows(nodes('export-name', projection, `file_path = @file AND name = @key
            AND (@members = 1 OR qualified_name = name)
            AND (is_exported = 1 OR (@python = 1 AND kind IN ('function', 'class', 'variable', 'constant')
              AND instr(qualified_name, '::') = 0))`, BY_FILE, 'LIMIT 1'),
          { file: lookup.file, key: lookup.name, members: Number(lookup.members), python: Number(lookup.python) });
        default:
          // The derivation compares no answer of these kinds: every reader posted at them re-runs.
          throw new Error(`No candidate read for lookup kind ${lookup.kind}`);
      }
    },
    fileIndexed: path => prepared('file', () => side.files('path = @file')).get({ file: path }) !== undefined,
    anyFileUnder: (directory, filter) => prepared(`under-${filter}`, () =>
      side.files(filter === 'python' ? `${range} AND substr(path, -3) = '.py'` : range))
      .get({ start: `${directory}/`, end: `${directory}0` }) !== undefined,
    classExpressionNamed: name => hasClassExpression(prepared('class-expression', () => side.classRows).all({ name })),
    goFileIn: directory => (directory === ''
      ? prepared('go-root', () => side.files("instr(path, '/') = 0 AND substr(path, -3) = '.go'")).get()
      : prepared('go-dir', () => side.files(`${range} AND substr(path, -3) = '.go' AND instr(substr(path, @skip), '/') = 0`))
        .get({ start: `${directory}/`, end: `${directory}0`, skip: directory.length + 2 })) !== undefined,
    anyManualMock() {
      // A scan of the side's nodes, made only when a mock file comes, goes, or starts or stops
      // declaring a name. SQL narrows to paths with a `__` directory; isManualMockPath decides.
      for (const { file_path: file } of nodes('manual-mock', 'file_path',
        `(instr(file_path, '__/') > 0 OR instr(file_path, '__' || char(92)) > 0) AND NOT ${OBJECT_DATA_MEMBER_SQL}`).iterate()) {
        if (isManualMockPath(file as string)) return true;
      }
      return false;
    },
    *namesInFile(path) {
      for (const { name } of nodes('names', 'name', 'file_path = @file').iterate({ file: path })) yield name as string;
    },
  };
}

/** A view whose reads are never made: the derivation refuses before it reads a side. */
const UNREAD_VIEW: SelectionView = {
  bundle: () => { throw new Error('Selection view read after a refusal'); },
  candidates: () => { throw new Error('Selection view read after a refusal'); },
  fileIndexed: () => { throw new Error('Selection view read after a refusal'); },
  anyFileUnder: () => { throw new Error('Selection view read after a refusal'); },
  classExpressionNamed: () => { throw new Error('Selection view read after a refusal'); },
  anyManualMock: () => { throw new Error('Selection view read after a refusal'); },
  goFileIn: () => { throw new Error('Selection view read after a refusal'); },
  namesInFile: () => { throw new Error('Selection view read after a refusal'); },
};

/** Every operation's `input-operation` posting key starts with `[op, path,` (witnesses.ts inputOperationKey). */
const PATH_OPERATIONS = { readText: true, kind: true, list: true, derived: true } satisfies Record<InputOperation['op'], true>;

/** PostingLookup.inputRead over the postings of `schemas`: one index range per operation and schema. */
export function inputReadIn(db: SqliteDatabase, schemas: readonly string[]): (path: string) => boolean {
  const reads = schemas.map(schema => db.prepare(`SELECT 1 FROM ${schema}.${DEPENDENCY_POSTINGS}
    WHERE kind = '${INPUT_OPERATION_POSTING_KIND}' AND key >= ? AND key < ? LIMIT 1`));
  return path => Object.keys(PATH_OPERATIONS).some(op => {
    // From `["kind","a.json",` up to `["kind","a.json"-`: the keys of that operation on that path.
    const start = `${JSON.stringify([op, path]).slice(0, -1)},`;
    const end = `${start.slice(0, -1)}-`;
    return reads.some(read => read.get(start, end) !== undefined);
  });
}

/**
 * PostingLookup.postedKeys over the postings of `schemas`. With a range or a prefix, one
 * primary-key range per schema; with neither, a skip scan of the primary key (kind, key,
 * producer): one index seek per distinct key, not one row per reader.
 */
export function postedKeysIn(db: SqliteDatabase, schemas: readonly string[]): PostingLookup['postedKeys'] {
  let ranges: SqliteStatement[] | undefined;
  let seeks: Array<{ first: SqliteStatement; next: SqliteStatement }> | undefined;
  return function* (kind, start, end) {
    const seen = new Set<string>();
    if (start === undefined) {
      seeks ??= schemas.map(schema => ({
        first: db.prepare(`SELECT key FROM ${schema}.${DEPENDENCY_POSTINGS} WHERE kind = ? AND key >= '' ORDER BY key LIMIT 1`),
        next: db.prepare(`SELECT key FROM ${schema}.${DEPENDENCY_POSTINGS} WHERE kind = ? AND key > ? ORDER BY key LIMIT 1`),
      }));
      for (const { first, next } of seeks) {
        for (let row = first.get(kind); row !== undefined; row = next.get(kind, row.key)) seen.add(String(row.key));
      }
      yield* seen;
      return;
    }
    if (end === undefined) {
      if (!start) throw new Error('postedKeys needs a key prefix');
      end = start.slice(0, -1) + String.fromCharCode(start.charCodeAt(start.length - 1) + 1);
    }
    ranges ??= schemas.map(schema => db.prepare(`SELECT DISTINCT key FROM ${schema}.${DEPENDENCY_POSTINGS}
      WHERE kind = ? AND key >= ? AND key < ?`));
    for (const range of ranges) {
      for (const { key } of range.iterate(kind, start, end) as Iterable<{ key: string }>) {
        if (seen.has(key)) continue;
        seen.add(key);
        yield key;
      }
    }
  };
}

/** The source of a predecessor whose receipts cannot be read. */
export function refusedSelectionSource(refusal: IncompatibleOrDamaged, changedPaths: readonly string[] = []): SelectionSource {
  return {
    views: { before: UNREAD_VIEW, after: UNREAD_VIEW },
    postings: {
      sealed: false, refusal, readers: () => [], subtypes: () => [], wiredSubtypes: () => [], inputRead: () => false,
      postedKeys: () => [],
    },
    change: { changedPaths, inputPaths: [], changedInputOperations: [], sourceOrderChanged: false,
      postExtractChanges: [], withdrawn: new Set(), nodeFields: [], frameworks: { before: [], after: [] } },
  };
}

function hasTable(db: SqliteDatabase, schema: string, name: string, type: 'table' | 'index' = 'table'): boolean {
  return db.prepare(`SELECT 1 FROM ${schema}.sqlite_schema WHERE type = ? AND name = ?`).get(type, name) !== undefined;
}

/** The raw (pre-post-extract) node rows of `schema`, in extraction order, as a sealed base stores them. */
export function sealedRawNodesSql(schema: 'base' | 'main', projection: string, prefixed: string): string {
  return `SELECT ${projection} FROM (
    SELECT b.rowid AS raw_order, ${prefixed} FROM ${schema}.nodes b
    WHERE b.file_path = @file AND b.rowid <= (SELECT max_order FROM ${schema}.raw_nodes_scope)
      AND NOT EXISTS (SELECT 1 FROM ${schema}.raw_nodes_mask m WHERE m.id = b.id)
      AND NOT EXISTS (SELECT 1 FROM ${schema}.raw_nodes r WHERE r.id = b.id)
    UNION ALL SELECT raw_order, ${projection} FROM ${schema}.raw_nodes WHERE file_path = @file
  ) ORDER BY raw_order`;
}

/** The node IDs post-extract added, changed or removed in a sealed graph. */
function sealedPostExtractIds(schema: 'base' | 'main'): string {
  return `SELECT id FROM ${schema}.raw_nodes UNION SELECT id FROM ${schema}.raw_nodes_mask
    UNION SELECT id FROM ${schema}.nodes WHERE rowid > (SELECT max_order FROM ${schema}.raw_nodes_scope)`;
}

/**
 * T3's base update: the target working database is `main` (after extraction and
 * post-extract) and the sealed parent base is attached as `base`; there is no
 * prior overlay. Before = the parent's raw bundles and nodes; after = the
 * target's raw bundles and nodes; postings = the parent's
 * resolution_dependency_posting; withdrawn = the parent producers of the changed
 * paths.
 *
 * The target's raw nodes are read in the form `main` holds: sealed
 * (raw_nodes, raw_nodes_scope, raw_nodes_mask, as sealBaseFacts writes them) or,
 * before that seal, the temp.before_nodes snapshot that captureBaseFacts takes.
 * Every changed path is also an input path, as the keyed sync's discovery lists it.
 */
/** The hierarchy feed reads of one predecessor schema: subtypes, and the supertypes a producer wired. */
export function hierarchyFeed(db: SqliteDatabase, schema: 'base' | 'prior_overlay'): {
  subtypes(node: string): Iterable<string>;
  basalWiring(producer: ProducerId): Iterable<string>;
  attemptWiring(producer: ProducerId): Iterable<string>;
} {
  const statements = new Map<string, SqliteStatement>();
  const sources = (name: string, sql: () => string) => function* (key: string | number): Generator<string> {
    let statement = statements.get(name);
    if (!statement) statements.set(name, statement = db.prepare(sql()));
    for (const { source } of statement.iterate(key) as Iterable<{ source: string }>) yield source;
  };
  return {
    subtypes: sources('subtypes', () => `SELECT source FROM ${schema}.edges INDEXED BY idx_edges_target_kind
      WHERE target = ? AND kind IN ('extends', 'implements')`),
    // A base producer's admitted prerequisite edges.
    basalWiring: sources('basal', () => `SELECT e.source FROM ${schema}.resolution_edge_admission a
      INDEXED BY resolution_admission_reference CROSS JOIN ${schema}.edges e ON e.id = a.edge_id
      WHERE a.raw_id = ? AND a.phase = 'prerequisite' AND e.kind IN ('extends', 'implements')`),
    // An overlay's recorded prerequisite attempts.
    attemptWiring: sources('attempts', () => `SELECT source FROM ${schema}.resolution_edge_attempts
      INDEXED BY resolution_attempts_producer
      WHERE raw_id = ? AND phase = 'prerequisite' AND kind IN ('extends', 'implements')`),
  };
}

export function parentBaseSelectionSource(db: SqliteDatabase, input: ParentBaseInput): SelectionSource {
  const changedPaths = [...input.changedPaths];
  if (dependencyReceipt(db, 'base') !== 'sealed') {
    return refusedSelectionSource(new IncompatibleOrDamaged('damaged-dependency-receipt'), changedPaths);
  }
  if (!hasTable(db, 'base', 'raw_unresolved_refs_file', 'index')) {
    return refusedSelectionSource(new IncompatibleOrDamaged('missing-base-reference-bundle-index'), changedPaths);
  }
  if (!hasTable(db, 'main', 'raw_unresolved_refs_file', 'index')) {
    throw new Error('The target working database has no raw reference bundles: index it with captureRawFacts');
  }
  const sealedTarget = hasTable(db, 'main', 'raw_nodes_scope');
  if (!sealedTarget && !hasTable(db, 'temp', 'before_nodes')) {
    throw new Error('The target working database has no raw node facts: index it with captureRawFacts');
  }
  const fields = columns(db, 'nodes').filter(field => field !== 'updated_at');
  const projection = fields.join(', ');
  const prefixed = fields.map(field => `b.${field}`).join(', ');
  const refsOf = (schema: 'base' | 'main') => db.prepare(`SELECT id, ${REFERENCE_FIELDS} FROM ${schema}.raw_unresolved_refs
    INDEXED BY raw_unresolved_refs_file WHERE file_path = ? ORDER BY id`);
  const bundles = (schema: 'base' | 'main', rawNodes: SqliteStatement) => {
    const refs = refsOf(schema);
    const file = db.prepare(`SELECT 1 FROM ${schema}.files WHERE path = ?`);
    const seen = new Map<string, ExtractionBundle>();
    return (path: string): ExtractionBundle => {
      let bundle = seen.get(path);
      if (!bundle) {
        seen.set(path, bundle = {
          exists: file.get(path) !== undefined, nodes: rawNodes.all({ file: path }), refs: refs.all(path),
        });
      }
      return bundle;
    };
  };
  const side = (schema: 'base' | 'main', rawNodes: SqliteStatement): SqlSelectionSide => ({
    nodes: (select, filter) => `SELECT ${select} FROM ${schema}.nodes WHERE ${filter}`,
    files: filter => `SELECT 1 FROM ${schema}.files WHERE ${filter} LIMIT 1`,
    classRows: `SELECT kind, signature, language FROM ${schema}.nodes
      INDEXED BY idx_nodes_name WHERE name = @name AND kind = 'class' AND signature <> ''`,
    bundle: bundles(schema, rawNodes),
  });
  const before = sqlSelectionView(db, side('base', db.prepare(sealedRawNodesSql('base', projection, prefixed))), fields);
  const after = sqlSelectionView(db, side('main', db.prepare(sealedTarget
    ? sealedRawNodesSql('main', projection, prefixed)
    : `SELECT ${projection} FROM temp.before_nodes WHERE file_path = @file ORDER BY raw_order`)), fields);

  const withdrawn = new Set<ProducerId>();
  const baseRefs = refsOf('base');
  for (const path of changedPaths) for (const ref of baseRefs.iterate(path)) withdrawn.add(ref.id as number);

  const sourcePaths = (schema: 'base' | 'main'): readonly string[] | undefined => {
    if (!hasTable(db, schema, 'project_metadata')) return undefined;
    const row = db.prepare(`SELECT value FROM ${schema}.project_metadata WHERE key = ?`).get(BASE_SOURCE_PATHS);
    return row && decodeSourcePaths(row.value);
  };
  // Without the target's recorded scan order, only a membership change moves a
  // path, and the derivation adds source-order for each added or deleted path.
  const previousOrder = sourcePaths('base');
  const targetOrder = sourcePaths('main');
  const sourceOrderChanged = !!previousOrder && !!targetOrder && movedSourcePaths(previousOrder,
    new Map(targetOrder.map((path, order) => [path, order])), new Set(changedPaths)).size > 0;

  const postExtractChanges: Iterable<{ before?: NodeFacts; after?: NodeFacts }> = {
    *[Symbol.iterator]() {
      const ids = db.prepare(`${sealedPostExtractIds('base')} UNION ${sealedTarget ? sealedPostExtractIds('main') : `
        SELECT n.id FROM main.nodes n WHERE NOT EXISTS (SELECT 1 FROM temp.before_nodes b WHERE b.id = n.id
          AND ${fields.map(field => `b.${field} IS n.${field}`).join(' AND ')})
        UNION SELECT b.id FROM temp.before_nodes b WHERE NOT EXISTS (SELECT 1 FROM main.nodes n WHERE n.id = b.id)`}`);
      const parent = db.prepare(`SELECT ${projection} FROM base.nodes WHERE id = ?`);
      const target = db.prepare(`SELECT ${projection} FROM main.nodes WHERE id = ?`);
      for (const { id } of ids.all()) yield { before: parent.get(id), after: target.get(id) };
    },
  };

  const posted = db.prepare(`SELECT producer FROM base.${DEPENDENCY_POSTINGS} WHERE kind = ? AND key = ?`);
  // A live reader is a raw extraction reference or one a framework appended after
  // extraction (resolution_post_extract_refs, such as a React route's component);
  // an appended reader posts its reads like any other.
  const ownerRow = db.prepare('SELECT 1 FROM base.raw_unresolved_refs WHERE rowid = ?');
  const appendedRow = hasTable(db, 'base', 'resolution_post_extract_refs')
    ? db.prepare('SELECT 1 FROM base.resolution_post_extract_refs WHERE id = ?') : undefined;
  const live = new Map<ProducerId, boolean>();
  const hierarchy = hierarchyFeed(db, 'base');
  const postings: PostingLookup = {
    sealed: true,
    *readers(address) {
      for (const { producer } of posted.iterate(...address)) {
        if (!Number.isSafeInteger(producer) || producer <= 0) continue;
        let alive = live.get(producer);
        if (alive === undefined) {
          live.set(producer, alive = ownerRow.get(producer) !== undefined || appendedRow?.get(producer) !== undefined);
        }
        if (alive) yield producer as ProducerId;
      }
    },
    subtypes: hierarchy.subtypes,
    wiredSubtypes: hierarchy.basalWiring,
    inputRead: inputReadIn(db, ['base']),
    postedKeys: postedKeysIn(db, ['base']),
  };
  return {
    views: { before, after },
    postings,
    change: {
      changedPaths,
      inputPaths: [...new Set([...changedPaths, ...(input.inputPaths ?? [])])],
      changedInputOperations: [...(input.changedInputOperations ?? [])],
      sourceOrderChanged, postExtractChanges, withdrawn, nodeFields: ANSWER_FACT_FIELDS,
      frameworks: { before: recordedResolverFrameworks(db, 'base'), after: [...input.targetFrameworks] },
      targetPythonRoots: input.targetPythonRoots,
      contentClassesOf: input.contentClassesOf,
      readInput: input.readInput,
      goModulePath: input.goModulePath,
    },
  };
}
