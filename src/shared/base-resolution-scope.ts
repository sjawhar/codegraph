import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { InputWitness } from '../resolution/input-reader';
import { BaseInvariantError } from './base-invariants';
import {
  parentBaseSelectionSource, selectChangedReaders, type ChangeSet, type ProducerId,
} from './dependency-selection';
import { classifyInheritedInputChanges } from './replay-dependency-selection';
import { DEPENDENCY_POSTINGS, INPUT_OPERATION_POSTING_KIND } from './resolution-dependencies';
import { inputOperationKey } from './witnesses';

/**
 * What a scoped `base update` resolved and why (plan t3s Build (3)). Each list is
 * sorted. `expectedFiles` is the union of the three sets of Build (1), less
 * removed paths and paths with no reference of their own; `resolvedFiles` is the
 * distinct paths the resolver entered.
 */
export interface BaseResolutionScope {
  /** The update's differences: added, changed, deleted and changed tracked non-source paths. */
  filesChanged: string[];
  /** Each changed resolution input and the files it put in scope. */
  resolutionInputs: { path: string; files: string[] }[];
  expectedFiles: string[];
  resolvedFiles: string[];
  /** The target's in-scope (indexed) files. */
  inScopeFileCount: number;
  /** The target's files that hold a reference: the most files resolution can visit. */
  referenceFileCount: number;
  /** Set only when the update resolves every file that holds a reference (Spec, Builder Jobs, update step 4). */
  wholeProjectReason?: 'expected-scope-covers-project' | 'resolution-input-forces-project';
  /** The changed inputs whose governed set the engine cannot narrow. */
  forcingInputs?: string[];
}

/**
 * One engine read of a resolution input. `owned`: the read belongs to the
 * reference being resolved, so a change selects that reference alone. Not
 * owned: an unowned read (`unownedInputReads`, producer 0) or a framework
 * detection read; a change to it forces the project.
 */
export interface ResolutionInputRead {
  readonly at: string;
  readonly owned: boolean;
}

/**
 * Resolution inputs named by path: what decides where a reference resolves, as
 * t3's scope inputs decide which paths the index holds. Each names the engine
 * code that reads it during resolution and how a change reaches the shared
 * selection (repair plan section 6, kind table):
 * - every changed tracked path the update gives the selector is an
 *   `inputPaths` entry, which touches its `source` and `path-exists` keys and
 *   the file-type kinds named in `kinds`;
 * - every read through the resolver's input reader is a witnessed input
 *   operation. A changed operation with an owned reader touches its
 *   `input-operation` key; an unowned or detection read forces the project.
 * This list names inputs by path. The update also counts as a resolution
 * input any changed path the parent resolution read (a witnessed operation or
 * a `source` or `path-exists` posting names it), such as a TypeScript
 * `extends` target of any name (src/resolution/path-aliases.ts:160
 * resolveExtendsTarget). Forcing comes only from the witnessed reads.
 */
export const RESOLUTION_INPUTS: readonly {
  readonly input: string;
  readonly path: RegExp;
  readonly reads: readonly ResolutionInputRead[];
  readonly kinds: readonly string[];
}[] = [
  { input: 'TypeScript and JavaScript path aliases (`baseUrl`, `paths`, `extends`)',
    path: /(?:^|\/)(?:tsconfig|jsconfig)(?:\.[^/]*)?\.jsonc?$/i,
    reads: [{ at: 'src/resolution/path-aliases.ts:289 loadProjectAliases, :297 config names', owned: true }],
    kinds: ['source', 'path-exists', 'alias-config'] },
  { input: 'package entry points, exports and local package names',
    path: /(?:^|\/)package\.json$/,
    reads: [
      { at: 'src/resolution/index.ts:5973 manifestScope', owned: true },
      { at: 'src/resolution/ambient-modules.ts:759 packageManifest', owned: true },
      { at: 'src/resolution/index.ts:5957 projectPackageNames (local package names)', owned: false },
    ],
    kinds: ['source', 'path-exists', 'workspace-set', 'declared-package', 'alias-config'] },
  { input: 'workspace maps (npm and pnpm workspaces, OpenHarmony packages)',
    path: /(?:^|\/)(?:pnpm-workspace\.yaml|oh-package(?:-lock)?\.json5)$/,
    reads: [{ at: 'src/resolution/workspace-packages.ts:129 loadWorkspacePackages, :334 OHPM_MANIFEST, :872 pnpm-workspace.yaml', owned: true }],
    kinds: ['source', 'path-exists'] },
  { input: 'Deno import maps', path: /(?:^|\/)deno\.jsonc?$/,
    reads: [{ at: 'src/resolution/index.ts:5977, :6004', owned: true }], kinds: ['source', 'path-exists', 'alias-config'] },
  { input: 'Go module path', path: /(?:^|\/)go\.mod$/,
    reads: [{ at: 'src/resolution/index.ts:1112 nearestGoModule', owned: false }], kinds: ['go-module-layout'] },
  { input: 'Cargo crates and workspace members', path: /(?:^|\/)Cargo\.toml$/,
    reads: [{ at: 'src/resolution/index.ts:4409 readCargoCrates', owned: true }], kinds: ['source', 'path-exists'] },
  { input: 'C and C++ compile databases', path: /(?:^|\/)(?:compile_commands\.json|compile_flags\.txt)$/,
    reads: [{ at: 'src/resolution/import-resolver.ts:2183 CPP_COMPILE_DB_FILES, :2206 readCompileDbIncludeDirs', owned: true }],
    kinds: ['source', 'path-exists'] },
  { input: 'C feature-variant build files', path: /(?:^|\/)(?:Makefile(?:\.am|\.in)?|makefile|GNUmakefile|CMakeLists\.txt|meson\.build|meson_options\.txt|configure\.(?:ac|in)|config\.h\.in|BUILD(?:\.bazel)?|SConstruct|SConscript)$/,
    reads: [{ at: 'src/resolution/c-feature-variants.ts:73 BUILD_FILES, :282', owned: true }], kinds: ['source'] },
  { input: 'Python import roots and tool configuration', path: /(?:^|\/)(?:pyproject\.toml|setup\.cfg|setup\.py|(?:based)?pyrightconfig\.json|\.?pytest\.(?:ini|toml)|tox\.ini|__init__\.py)$/,
    reads: [{ at: 'src/resolution/import-resolver.ts:776 getPythonModuleLayout, :1043 PYTHON_TOOL_CONFIGS', owned: true }],
    kinds: ['source', 'path-exists', 'python-root-set'] },
  { input: 'Dart package names and path dependencies', path: /(?:^|\/)pubspec(?:_overrides)?\.yaml$/,
    reads: [{ at: 'src/resolution/dart-libraries.ts:419 packageOfDir, :500 path dependencies', owned: true }], kinds: ['source', 'path-exists'] },
  { input: 'C# and VB.NET project files (root namespace, global usings)', path: /\.(?:csproj|vbproj|props)$/i,
    reads: [{ at: 'src/resolution/index.ts:381 CSHARP_PROJECT_LISTING, src/resolution/vbnet-receivers.ts:629', owned: true }],
    kinds: ['source', 'path-exists'] },
  { input: 'PHP web root (`codegraph.json` `webRoot`)', path: /^codegraph\.json$/,
    reads: [{ at: 'src/resolution/import-resolver.ts:2424, src/resolution/index.ts:4450 (project configuration)', owned: false }],
    kinds: ['alias-config'] },
  { input: 'Angular and Nx workspace roots (which app a template\'s routes belong to)', path: /(?:^|\/)(?:angular|nx)\.json$/,
    reads: [{ at: 'src/resolution/frameworks/angular-router.ts:823', owned: true }], kinds: ['source', 'path-exists', 'alias-config'] },
  { input: 'framework detection manifests', path: /(?:^|\/)(?:pom\.xml|build\.gradle(?:\.kts)?|build\.sbt|Gemfile|composer\.json|Package\.swift|requirements(?:-dev)?\.txt|Pipfile|manage\.py|[^/]+\.info\.yml|conf\/application\.conf)$/,
    reads: [{ at: 'src/resolution/frameworks/java.ts:26, ruby.ts:43, python.ts:21 :189 :243, swift.ts:177, play.ts:37 :41, drupal.ts:718 (detect)', owned: false }],
    kinds: [] },
];

export function isResolutionInput(file: string): boolean {
  return RESOLUTION_INPUTS.some(input => input.path.test(file));
}

export interface BaseResolutionChange {
  /** The update's Git differences (Build (3)'s files changed). */
  filesChanged: readonly string[];
  /** Source paths whose extraction bundle is added, changed or deleted, including reparsed retained files. */
  changedPaths: readonly string[];
  /** Every changed tracked path, source or not; the selector gets each of them. */
  inputPaths: readonly string[];
  /** Retained files whose post-extract references differ from the parent's. */
  postExtractChanged: ReadonlySet<string>;
  /** The parent's witnessed resolver inputs. */
  inheritedInputs: readonly InputWitness[];
  /**
   * The target's resolving frameworks: getDetectedFrameworks of the resolver that detected over
   * the target. The parent's come from its own project_metadata (parentBaseSelectionSource).
   */
  targetFrameworks: readonly string[];
  root: string;
}

const sorted = (files: Iterable<string>) => [...new Set(files)].sort();

/**
 * The changed scope of a base update, from the shared selection (ruling 190
 * item 6): the readers come from selectChangedReaders over
 * parentBaseSelectionSource, never from a derivation of this module's own.
 * The target working database is `main`, after extraction and post-extract,
 * with the sealed parent attached as `base`.
 */
export function selectBaseResolutionScope(db: SqliteDatabase, change: BaseResolutionChange): BaseResolutionScope {
  // One pass over the pending references: the files that hold one.
  const referenceFiles = new Set(db.prepare('SELECT DISTINCT file_path AS path FROM main.unresolved_refs')
    .all().map(row => String(row.path)));
  const inScopeFileCount = Number(db.prepare('SELECT count(*) AS count FROM main.files').get()?.count ?? 0);
  const appended = db.prepare("SELECT 1 FROM base.sqlite_schema WHERE type = 'table' AND name = 'resolution_post_extract_refs'").get()
    ? db.prepare('SELECT file_path FROM base.resolution_post_extract_refs WHERE id = ?') : undefined;
  const raw = db.prepare('SELECT file_path FROM base.raw_unresolved_refs WHERE rowid = ?');
  const producerFile = (producer: ProducerId) => raw.get(producer) ?? appended?.get(producer);

  const inherited = classifyInheritedInputChanges(change.root, change.inheritedInputs);
  const operationPath = new Map(change.inheritedInputs.map(({ op }) => [inputOperationKey(op), relativeInput(change.root, op.path)]));
  // A changed operation that no single reader owns cannot be narrowed (the
  // keyed sync refuses the same operations: unowned-input-operation-reader).
  const posted = db.prepare(`SELECT producer FROM base.${DEPENDENCY_POSTINGS} WHERE kind = ? AND key = ?`);
  const owned: string[] = [];
  const ownedByPath = new Map<string, string[]>();
  const forcing = new Set<string>();
  for (const operation of inherited.changedOperations) {
    const producers = posted.all(INPUT_OPERATION_POSTING_KIND, operation).map(row => Number(row.producer));
    const file = operationPath.get(operation)!;
    if (producers.length === 0 || producers.some(producer => !Number.isSafeInteger(producer) || producer <= 0)) {
      forcing.add(file);
    } else {
      owned.push(operation);
      ownedByPath.set(file, [...ownedByPath.get(file) ?? [], operation]);
    }
  }
  for (const operation of inherited.changedDetectionOperations) forcing.add(operationPath.get(operation)!);
  // Forcing comes from those witnessed reads alone: a changed path the parent
  // resolution never read governs no reader (review of 9a6282cd, Medium 6).

  // The changed resolution inputs (review of 9a6282cd, Medium 7): a changed
  // path the parent resolution read (a witnessed operation names it, as the
  // `kind` read of a TypeScript `extends` target does, or a `source` or
  // `path-exists` posting probes it), a path the inventory names, the path of
  // each changed operation a reader owns (a source or a directory listing
  // too: review of 35023b9a, Medium), and each forcing input. A changed
  // source no operation reads is a changed bundle, not an input, unless the
  // inventory names it.
  const sources = new Set(change.changedPaths);
  const witnessed = new Set(operationPath.values());
  const probed = db.prepare(`SELECT 1 FROM base.${DEPENDENCY_POSTINGS} WHERE kind IN ('source', 'path-exists') AND key = ? LIMIT 1`);
  const inputs = new Set(change.inputPaths.filter(file => isResolutionInput(file) ||
    (!sources.has(file) && (witnessed.has(file) || probed.get(file) !== undefined))));
  // The selector sees every changed tracked path. A read the snapshot's file
  // digest covers leaves no witness (src/resolution/input-reader.ts report), so
  // a path no witness or posting names can still be one a resolver read, and
  // only the selector's path keys reach its readers (review of 35023b9a).
  const tracked = new Set(change.inputPaths);
  for (const file of [...ownedByPath.keys(), ...forcing]) inputs.add(file);

  // One selection source for the union and every per-input row (review of
  // 9a6282cd, Medium 5): its views, postings and node delta are built once.
  const source = parentBaseSelectionSource(db, {
    changedPaths: change.changedPaths, inputPaths: change.inputPaths, changedInputOperations: owned,
    targetFrameworks: change.targetFrameworks,
  });
  // A reader is a raw reference or one a framework appended after extraction:
  // R9's parent base source keeps both live (ruling 190 item 6), and an
  // appended reader's file comes from base.resolution_post_extract_refs.
  const select = (selected: ChangeSet): Set<string> => {
    const result = selectChangedReaders(source.views, source.postings, selected);
    if (result.route === 'refused') {
      throw new BaseInvariantError('dependency_selection', `Base update cannot select changed readers: ${result.refusal.message}`,
        { cause: result.refusal });
    }
    const files = new Set<string>();
    for (const producer of result.producers) {
      const row = producerFile(producer);
      if (!row) throw new BaseInvariantError('raw_facts', `Parent reader ${producer} has no reference row`);
      files.add(String(row.file_path));
    }
    return files;
  };
  // One input's own change: its bundle if it is a changed source, its path and
  // its owned operations, with no other path's post-extract nodes or source
  // order (review of 9a6282cd, Medium 4: those are the other changes' readers).
  // A changed framework set is the union's alone too: the target's set is read
  // once for the whole tree, so no one input's row owns its `framework-set` readers.
  const inputChange = (file: string): ChangeSet => {
    const changed = sources.has(file);
    const readable = changed && source.postings.sealed && !source.postings.refusal;
    return {
      ...source.change,
      changedPaths: changed ? [file] : [],
      inputPaths: tracked.has(file) ? [file] : [],
      changedInputOperations: ownedByPath.get(file) ?? [],
      sourceOrderChanged: false,
      postExtractChanges: [],
      frameworks: { before: source.change.frameworks.after, after: source.change.frameworks.after },
      withdrawn: new Set(readable ? source.views.before.bundle(file).refs.map(ref => ref.id as ProducerId) : []),
    };
  };
  const inScope = (files: Iterable<string>) => sorted([...files].filter(file => referenceFiles.has(file)));

  const everyReader = sorted(referenceFiles);
  const expected = forcing.size ? everyReader
    : inScope([...change.changedPaths, ...change.postExtractChanged, ...select(source.change)]);
  // Each changed resolution input with the files it alone puts in scope; one
  // the update cannot narrow puts every file that holds a reference there.
  const resolutionInputs = new Map<string, string[]>();
  for (const file of sorted(inputs)) {
    const readers = forcing.has(file) ? everyReader : inScope(select(inputChange(file)));
    resolutionInputs.set(file, readers.filter(reader => reader !== file));
  }
  const scope: BaseResolutionScope = {
    filesChanged: sorted(change.filesChanged),
    resolutionInputs: [...resolutionInputs].map(([path, files]) => ({ path, files })),
    expectedFiles: expected, resolvedFiles: [], inScopeFileCount, referenceFileCount: referenceFiles.size,
  };
  if (forcing.size && expected.length > 0) {
    scope.wholeProjectReason = 'resolution-input-forces-project';
    scope.forcingInputs = sorted(forcing);
  } else if (referenceFiles.size > 0 && expected.length === referenceFiles.size) {
    // Resolution visits only files that hold a reference (review of 9a6282cd, Medium 10).
    scope.wholeProjectReason = 'expected-scope-covers-project';
  }
  return scope;
}

function relativeInput(root: string, file: string): string {
  const normalized = file.replace(/\\/g, '/');
  const prefix = root.replace(/\\/g, '/').replace(/\/$/, '') + '/';
  return normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized.replace(/^\.\//, '');
}
