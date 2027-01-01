/**
 * INFRA-6812 R9 PR c2: a shared checkout synced through several edits, each
 * compared with a fresh standalone index of the same tree. Each step records
 * what the keyed patch saw: its route, the producers its selection chose,
 * the content-class members it staged (ruling 199), the whole scans it made
 * by origin, and the project_metadata keys named by the case, beside the
 * fresh index's values.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, vi } from 'vitest';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { QueryBuilder } from '../src/db/queries';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { CONTENT_CLASSES } from '../src/resolution/content-classes';
import type { StagedPythonRoots } from '../src/resolution/types';
import { buildBase } from '../src/shared/build';
import { sharedCheckout } from '../src/shared/config';
import type { StagedContentClasses } from '../src/shared/content-class-stage';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { generationDirectory, openSharedIndex } from '../src/shared/store';
import { readBaseDependencies, type BaseReference, type GraphRows, type Route } from './shared-memo-fixture';

const repo = 'github.com/example/keyed-steps';

export interface StepsCase {
  /** Files committed in the parent. */
  before: Record<string, string>;
  /** Files written after the commit and never committed (an ignore rule may hide them). */
  untracked?: Record<string, string>;
  /** Each step's change to the working tree, synced in order; null deletes a file. */
  steps: Array<Record<string, string | null>>;
  /** A null stages its delete (`git rm`); without this it leaves Git's index and removes the file only. */
  stageDeletes?: boolean;
}

export interface StepsOptions {
  /** Change the sealed base database before the checkout first opens it. */
  editBase?: (db: SqliteDatabase) => void;
  /** project_metadata keys read from the published index and from each fresh index. */
  metadataKeys?: readonly string[];
  /** Change the Python root set a keyed patch staged on its resolver (a control's fault). */
  editStagedRoots?: (staged: StagedPythonRoots) => void;
  /** Read more from the published index and from each fresh index: its database and the tree it indexed. */
  inspect?: (db: SqliteDatabase, root: string) => unknown;
}

/** A whole scan the sync made, by the first known reader on its stack. */
export type ScanOrigin = 'manual-mocks' | 'declaration-files' | 'python-module-index' | 'other';
const ORIGINS: ReadonlyArray<readonly [ScanOrigin, RegExp]> = [
  ['manual-mocks', /\.manualMockNames \(/],
  ['declaration-files', /\bscanDeclarationFiles \(|\.declarationFiles \(|\bfingerprintAmbientInputs \(/],
  ['python-module-index', /\bbuildPythonModuleIndex \(/],
];

export interface StepRun {
  routes: Route[];
  /** Each keyed patch's selected producers. */
  producers: number[][];
  /** Per replay, whether its selection touched ('python-root-set',''). */
  rootSet: boolean[];
  /** Python root sets a keyed patch staged on its resolver (setReplayPythonRoots), absent before the roots row. */
  stagedRoots: number;
  /** Each staged member map a keyed patch handed the resolver, by class. */
  classes: Array<Record<string, string[]>>;
  /** Whole file-list scans (getAllFilePaths, getAllFiles) the sync made, by origin, with stacks. */
  scans: Record<ScanOrigin, string[]>;
  /** Whole-project Python root fingerprints the sync took (a list that is undefined or not empty). */
  pythonFingerprints: number;
  synced: GraphRows;
  target: GraphRows;
  published: Record<string, string | null>;
  fresh: Record<string, string | null>;
  /** What `inspect` read from the published index and from the fresh index, when the case asked. */
  inspected?: { published: unknown; fresh: unknown };
}

export interface StepsRun {
  references: BaseReference[];
  parent: GraphRows;
  parentMetadata: Record<string, string | null>;
  steps: StepRun[];
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function writeFiles(root: string, files: Record<string, string | null>, stageDeletes = false): void {
  for (const [file, text] of Object.entries(files)) {
    const target = path.join(root, file);
    if (text === null) {
      // -f: an earlier step may have edited the file, and no step commits.
      if (stageDeletes) git(root, ['rm', '-q', '-f', '--', file]);
      else fs.rmSync(target);
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
}

const EDGES = `SELECT s.file_path || ':' || coalesce(s.name, '') AS source, e.kind,
  t.file_path || ':' || coalesce(t.name, '') AS target, e.line, e.col, e.provenance, e.metadata
  FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
  WHERE e.kind <> 'contains' ORDER BY 1, 2, 3, 4, 5, 6, 7`;
const REFS = `SELECT file_path, line, col, reference_name, reference_kind, status
  FROM unresolved_refs ORDER BY 1, 2, 3, 4, 5, 6`;

function readRows(db: SqliteDatabase): GraphRows {
  const rows = (sql: string) => db.prepare(sql).all().map(row => JSON.stringify(Object.values(row)));
  return { edges: rows(EDGES), refs: rows(REFS) };
}

function readMetadata(db: SqliteDatabase, keys: readonly string[]): Record<string, string | null> {
  const read = db.prepare('SELECT value FROM project_metadata WHERE key = ?');
  return Object.fromEntries(keys.map(key => [key, (read.get(key) as { value: string } | undefined)?.value ?? null]));
}

/** Run the steps; every directory made is removed before it returns. */
export async function runSteps(spec: StepsCase, options: StepsOptions = {}): Promise<StepsRun> {
  const keys = options.metadataKeys ?? [];
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-keyed-steps-'));
  const scorer = vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  try {
    const root = path.join(directory, 'checkout');
    const store = path.join(directory, 'store');
    const config = path.join(directory, 'config');
    fs.mkdirSync(root);
    fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
    vi.stubEnv('XDG_CONFIG_HOME', config);
    vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
    vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
    fs.writeFileSync(path.join(config, 'codegraph', 'shared.json'), JSON.stringify({
      store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }],
    }));
    git(root, ['init', '-q', '--initial-branch=main']);
    git(root, ['config', 'core.autocrlf', 'false']);
    git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
    writeFiles(root, spec.before);
    git(root, ['add', '--all']);
    git(root, ['commit', '-qm', 'parent']);
    const parentCommit = git(root, ['rev-parse', 'HEAD']);
    writeFiles(root, spec.untracked ?? {});
    const checkout = sharedCheckout(root);
    if (!checkout) throw new Error('The shared fixture was not configured');
    const { generation } = await buildBase(repo);
    const database = path.join(generationDirectory(path.join(store, ...repo.split('/')), generation), 'codegraph.db');
    let references: BaseReference[];
    {
      if (options.editBase) {
        fs.chmodSync(database, 0o600);
        const db = createDatabase(database).db;
        try { options.editBase(db); } finally { db.close(); }
        fs.chmodSync(database, 0o400);
      }
      const db = createDatabase(database, { readOnly: true }).db;
      try { references = readBaseDependencies(db).references; } finally { db.close(); }
    }
    expect(await initShared(checkout)).toBe(generation);

    const fresh = async (label: string, changes: Array<Record<string, string | null>>) => {
      const oracleRoot = path.join(directory, `oracle-${label}`);
      git(directory, ['clone', '-q', '--no-hardlinks', root, oracleRoot]);
      git(oracleRoot, ['checkout', '-q', parentCommit]);
      writeFiles(oracleRoot, spec.untracked ?? {});
      for (const change of changes) writeFiles(oracleRoot, change, spec.stageDeletes);
      vi.stubEnv('CODEGRAPH_SHARED_DIR', path.join(directory, `unused-store-${label}`));
      try {
        const graph = await CodeGraph.init(oracleRoot);
        try {
          expect(await graph.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
        } finally { graph.close(); }
        const db = createDatabase(getDatabasePath(oracleRoot), { readOnly: true }).db;
        try {
          return { rows: readRows(db), metadata: readMetadata(db, keys), inspected: options.inspect?.(db, oracleRoot) };
        } finally { db.close(); }
      } finally { vi.stubEnv('CODEGRAPH_SHARED_DIR', store); }
    };

    const steps: StepRun[] = [];
    for (const [index, change] of spec.steps.entries()) {
      writeFiles(root, change, spec.stageDeletes);
      const run = { routes: [] as Route[], producers: [] as number[][], rootSet: [] as boolean[],
        stagedRoots: 0, classes: [] as Array<Record<string, string[]>>,
        scans: { 'manual-mocks': [], 'declaration-files': [], 'python-module-index': [], other: [] } as Record<ScanOrigin, string[]>,
        pythonFingerprints: 0 };
      const replayOverlay = replay.replayOverlay;
      const spies = [
        vi.spyOn(replay, 'replayOverlay').mockImplementation(async replayOptions => {
          const result = await replayOverlay({ ...replayOptions, measureReplayWork: true });
          const work = result.replayWork as typeof result.replayWork & { dependencyExecution?: Route };
          run.routes.push({ route: work.dependencyExecution?.route, reason: work.dependencyExecution?.reason });
          run.producers.push([...(result.replayWork.dependencySelection?.producers ?? [])]);
          run.rootSet.push(result.replayWork.dependencySelection?.changedLookups.some(([kind]) => kind === 'python-root-set') ?? false);
          return result;
        }),
      ];
      const resolver = ReferenceResolver.prototype as ReferenceResolver & { setReplayPythonRoots?: (...args: never[]) => void };
      const stageRoots = resolver.setReplayPythonRoots;
      if (stageRoots) {
        spies.push(vi.spyOn(resolver as Required<typeof resolver>, 'setReplayPythonRoots').mockImplementation(function (
          this: ReferenceResolver, ...args: never[]
        ) {
          run.stagedRoots++;
          const staged = stageRoots.apply(this, args);
          options.editStagedRoots?.((this as unknown as { replayPythonRoots: StagedPythonRoots }).replayPythonRoots);
          return staged;
        }));
      }
      // The stage answers one class on request and keeps the answer (ece98b97). The touched files are
      // all staged before the patch hands it over, so asking for each registry class here gives the
      // lists the resolver gets later.
      const stage = ReferenceResolver.prototype.setReplayContentClasses;
      spies.push(vi.spyOn(ReferenceResolver.prototype, 'setReplayContentClasses').mockImplementation(function (
        this: ReferenceResolver, classes: StagedContentClasses,
      ) {
        const staged: Record<string, string[]> = {};
        for (const { id } of CONTENT_CLASSES) {
          const members = classes.members(id);
          if (members) staged[id] = [...members];
        }
        run.classes.push(staged);
        return stage.call(this, classes);
      }));
      for (const name of ['getAllFilePaths', 'getAllFiles'] as const) {
        const original = QueryBuilder.prototype[name] as (this: QueryBuilder, ...args: unknown[]) => unknown;
        spies.push(vi.spyOn(QueryBuilder.prototype, name).mockImplementation(function (this: QueryBuilder, ...args: unknown[]) {
          const limit = Error.stackTraceLimit;
          Error.stackTraceLimit = 24;
          const stack = (new Error().stack ?? '').split('\n').slice(2).map(line => line.trim()).join(' < ');
          Error.stackTraceLimit = limit;
          const origin = ORIGINS.find(([, frame]) => frame.test(stack))?.[0] ?? 'other';
          run.scans[origin].push(`${name} < ${stack}`);
          return original.apply(this, args);
        } as never));
      }
      const fingerprint = ReferenceResolver.prototype.getPythonRootFingerprint;
      spies.push(vi.spyOn(ReferenceResolver.prototype, 'getPythonRootFingerprint').mockImplementation(function (
        this: ReferenceResolver, ...args: Parameters<ReferenceResolver['getPythonRootFingerprint']>
      ) {
        const [discovered] = args;
        if (!discovered || discovered.length > 0) run.pythonFingerprints++;
        return fingerprint.apply(this, args);
      }));
      try {
        expect(await syncShared(checkout)).toBe(generation);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
      const { connection, status } = openSharedIndex(checkout);
      if (!connection) throw new Error(`The published overlay did not open (${status.state}: ${status.refusal ?? ''})`);
      let synced: GraphRows;
      let published: Record<string, string | null>;
      let inspected: unknown;
      try {
        synced = readRows(connection.getDb());
        published = readMetadata(connection.getDb(), keys);
        inspected = options.inspect?.(connection.getDb(), root);
      } finally { connection.close(); }
      const target = await fresh(`step-${index}`, spec.steps.slice(0, index + 1));
      steps.push({ ...run, synced, target: target.rows, published, fresh: target.metadata,
        ...(options.inspect ? { inspected: { published: inspected, fresh: target.inspected } } : {}) });
    }
    const parent = await fresh('parent', []);
    return { references, parent: parent.rows, parentMetadata: parent.metadata, steps };
  } finally {
    scorer.mockRestore();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** The step took the keyed patch, and its published graph equals a fresh index of the same tree. */
export function expectKeyedParity(step: StepRun, label: string): void {
  const evidence = `${label}: ${JSON.stringify(step.routes)}`;
  expect(step.routes.length, `replay runs ${evidence}`).toBeGreaterThan(0);
  for (const route of step.routes) expect(route, `routes ${evidence}`).toEqual({ route: 'keyed', reason: undefined });
  expect(step.synced.edges, `${label}: published edges against a fresh index`).toEqual(step.target.edges);
  expect(step.synced.refs, `${label}: published references against a fresh index`).toEqual(step.target.refs);
}
