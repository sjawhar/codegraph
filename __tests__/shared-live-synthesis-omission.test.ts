import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, test, vi } from 'vitest';
import { expectCheckFailure } from '../scripts/shared-graph/check-failure.mjs';
import { compareRows } from '../scripts/shared-graph/rows.mjs';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { OBJECT_REGISTRY_BOUNDARY, OBJECT_REGISTRY_PASS } from '../src/resolution/object-registry-synthesizer';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout, type SharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as derived from '../src/shared/replay-derived-dependencies';
import * as replay from '../src/shared/replay';
import type { DerivedRead } from '../src/shared/resolution-dependencies';
import { openSharedIndex } from '../src/shared/store';

const repo = 'github.com/example/live-synthesis-omission';
const reader = 'registry.ts';
const sibling = 'sibling.ts';
const provider = 'handler.ts';
const fallback = 'fallback.ts';
const candidate = 'LateHandler';
const registry = (name: string) => `const handlers = { late: LateHandler, other: OtherHandler };
export function ${name}(key: string) {
  return handlers[key]();
}
`;
const sources = {
  [reader]: registry('dispatch'),
  [sibling]: registry('dispatchSibling'),
  [fallback]: 'export class LateHandler { run() { return 1; } }\n',
  [provider]: 'export function helper() { return 1; }\nexport function relay() { return helper(); }\n',
};
const editedProvider = `${sources[provider]}export function LateHandler() { return 2; }\n`;
const phases = ['0-raw.db', '1-post-extract.db', '2-resolve-and-link.db', '3-final.db'];

function registryEdges(db: SqliteDatabase, schema: 'main' | 'temp') {
  return db.prepare(`SELECT s.file_path AS reader, s.name AS caller, t.file_path AS targetFile, t.name AS callee,
      t.kind AS targetKind, e.line, e.provenance, json_extract(e.metadata, '$.via') AS candidate,
      json_extract(e.metadata, '$.registeredAt') AS registeredAt
    FROM ${schema}.edges e JOIN ${schema}.nodes s ON s.id = e.source JOIN ${schema}.nodes t ON t.id = e.target
    WHERE e.kind = 'calls' AND json_extract(e.metadata, '$.synthesizedBy') = 'object-registry'
    ORDER BY s.file_path`).all();
}

function expectedEdge(file: typeof reader | typeof sibling, targetFile: typeof fallback | typeof provider) {
  return {
    reader: file, caller: file === reader ? 'dispatch' : 'dispatchSibling', targetFile,
    callee: targetFile === fallback ? 'run' : candidate, targetKind: targetFile === fallback ? 'method' : 'function',
    line: 3, provenance: 'heuristic', candidate, registeredAt: `${file}:1`,
  };
}

function checkGraph(expected: SqliteDatabase, actual: SqliteDatabase, schema: 'main' | 'temp', label: string,
  synthesisVisible: boolean, readerOmitted: boolean): void {
  const wanted = synthesisVisible ? [expectedEdge(reader, provider), expectedEdge(sibling, provider)] : [];
  expect(registryEdges(expected, 'main'), `${label} fresh targets`).toEqual(wanted);
  expect(registryEdges(actual, schema), `${label} shared targets`).toEqual(synthesisVisible && readerOmitted
    ? [expectedEdge(reader, fallback), expectedEdge(sibling, provider)] : wanted);

  const compare = () => compareRows(expected, actual, schema, label, { published: true, zero: ['unresolved_refs'] });
  if (synthesisVisible && readerOmitted) {
    expect(expectCheckFailure(compare, 'ROW_MISMATCH', { check: 'rows.payload' }).detail).toEqual({ table: 'edges' });
  } else {
    compare();
  }
}

function openPublished(checkout: SharedCheckout, generation: string) {
  const { connection, status } = openSharedIndex(checkout);
  if (!connection) throw new Error(`Cannot reopen ${checkout.root}: ${status.state} ${status.refusal ?? ''}`);
  expect(status).toMatchObject({ state: 'ready', generation });
  return connection;
}

test.runIf(process.platform === 'linux')('detects one missing retained synthesis reader in keyed sync and after reopening', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-live-synthesis-'));
  const restored = path.join(directory, 'restored');
  const omitted = path.join(directory, 'omitted');
  const oracle = path.join(directory, 'fresh');
  const freshPhases = path.join(directory, 'fresh-phases');
  const config = path.join(directory, 'config');
  const store = path.join(directory, 'store');
  const write = (root: string, file: string, source: string) => fs.writeFileSync(path.join(root, file), source);
  const initializeSources = (root: string) => {
    fs.mkdirSync(root);
    for (const [file, source] of Object.entries(sources)) write(root, file, source);
  };
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  try {
    initializeSources(restored);
    fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
    write(path.join(config, 'codegraph'), 'shared.json', JSON.stringify({
      store, repositories: [{ repo, sourceClone: restored, defaultBranch: 'main' }],
    }));
    git(restored, ['init', '-q', '--initial-branch=main']);
    git(restored, ['config', 'core.autocrlf', 'false']);
    git(restored, ['remote', 'add', 'origin', `https://${repo}.git`]);
    git(restored, ['add', '.']);
    git(restored, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
    git(restored, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    git(restored, ['clone', '-q', '--no-hardlinks', restored, omitted]);
    git(omitted, ['config', 'core.autocrlf', 'false']);
    git(omitted, ['remote', 'set-url', 'origin', `https://${repo}.git`]);
    const control = sharedCheckout(omitted);
    const healthy = sharedCheckout(restored);
    if (!control || !healthy) throw new Error('The test checkouts are missing shared configuration');
    const { generation } = await buildBase(repo);
    for (const checkout of [control, healthy]) {
      expect(await initShared(checkout)).toBe(generation);
      const before = openPublished(checkout, generation);
      try {
        expect(registryEdges(before.getDb(), 'temp')).toEqual([expectedEdge(reader, fallback), expectedEdge(sibling, fallback)]);
      } finally { before.close(); }
    }

    // The oracle is a fresh index of the same checkout state: the same commit and the same edit.
    git(restored, ['clone', '-q', '--no-hardlinks', restored, oracle]);
    write(oracle, provider, editedProvider);
    fs.mkdirSync(freshPhases);
    vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', freshPhases);
    const fresh = await CodeGraph.init(oracle, { silent: true });
    try {
      expect(await fresh.indexAll()).toMatchObject({ success: true, filesErrored: 0 });
    } finally {
      fresh.close();
      vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', undefined);
    }
    expect(fs.readdirSync(freshPhases).sort()).toEqual(phases);

    const observed = vi.spyOn(replay, 'replayOverlay');
    const lookup = [OBJECT_REGISTRY_BOUNDARY, OBJECT_REGISTRY_PASS, 'name', candidate] as const;
    const skipped: DerivedRead[] = [];
    const kept: DerivedRead[] = [];
    const originalReads = derived.priorDerivedReads;
    // Deleting a posting invalidates the sealed receipt. Inject the omission
    // after the real keyed lookup so the test exercises settlement and publication.
    const omitReader = vi.spyOn(derived, 'priorDerivedReads').mockImplementation((...args) => {
      const reads = originalReads(...args);
      return {
        ...reads,
        *byLookup(...key) {
          for (const row of reads.byLookup(...key)) {
            if (key.every((part, i) => part === lookup[i])) {
              if (row.partition === reader) {
                skipped.push(row);
                continue;
              }
              kept.push(row);
            }
            yield row;
          }
        },
      };
    });

    for (const [checkout, readerOmitted] of [[control, true], [healthy, false]] as const) {
      const arm = readerOmitted ? 'omitted' : 'restored';
      const armPhases = fs.mkdtempSync(path.join(directory, `${arm}-phases-`));
      write(checkout.root, provider, editedProvider);
      const verifySources = () => {
        expect(git(checkout.root, ['diff', '--name-only', '-z'])).toBe(`${provider}\0`);
        for (const [file, source] of Object.entries(sources)) {
          expect(fs.readFileSync(path.join(checkout.root, file), 'utf8'), `${arm} ${file}`)
            .toBe(file === provider ? editedProvider : source);
        }
      };
      verifySources();
      observed.mockClear();
      vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', armPhases);
      try {
        expect(await syncShared(checkout)).toBe(generation);
      } finally {
        vi.stubEnv('CODEGRAPH_SHARED_PHASE_SNAPSHOTS', undefined);
        if (readerOmitted) omitReader.mockRestore();
      }
      verifySources();
      expect(observed).toHaveBeenCalledTimes(1);
      expect(observed.mock.calls[0]?.[0]).toMatchObject({ added: [], changed: [provider], deleted: [] });
      const result: replay.OverlayReplay = await observed.mock.results[0]!.value;
      expect(result.changedPaths).toEqual([provider]);
      expect(result.replayWork.dependencyExecution).toMatchObject({ route: 'keyed', donorBytes: 0 });
      expect(result.replayWork.dependencyExecution?.exactAttempts).toBeGreaterThan(0);
      expect(result.publication?.kind).toBe('patched');
      const posting = { boundary: lookup[0], pass: lookup[1], lookupKind: lookup[2], lookupKey: lookup[3], empty: false };
      expect(skipped).toEqual([{ ...posting, partition: reader }]);
      expect(kept).toEqual([{ ...posting, partition: sibling }]);

      expect(fs.readdirSync(armPhases).sort()).toEqual(phases);
      for (const [index, phase] of phases.entries()) {
        const expected = createDatabase(path.join(freshPhases, phase), { readOnly: true }).db;
        const actual = createDatabase(path.join(armPhases, phase), { readOnly: true }).db;
        try { checkGraph(expected, actual, 'main', `${arm} ${phase}`, index >= 2, readerOmitted); }
        finally { actual.close(); expected.close(); }
      }
      const expected = createDatabase(getDatabasePath(oracle), { readOnly: true }).db;
      const actual = openPublished(checkout, generation);
      try { checkGraph(expected, actual.getDb(), 'temp', `${arm} reopened`, true, readerOmitted); }
      finally { actual.close(); expected.close(); }
    }
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 60_000);
