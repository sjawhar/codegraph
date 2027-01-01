/**
 * H1 (INFRA-6812 R9 repair plan, section 3, step 2, table row `extends`; PR c3):
 * a synthesis partition that reads a class's superclass chain
 * (`getSuperclassNodes`, recorded by `SynthesisReads` as `('extends', id)` and
 * `('node', parent)`) must re-run when an edit in another file changes only
 * what a superclass extends. The EventEmitter pass (`emitterEdges`) pairs an
 * `emit` on `this` of one class with an `on` on `this` of a class related to it
 * by `extends` (`ancestorsOf`, `event-emitter-synthesizer.ts`). `Leaf` (c.ts)
 * extends `Mid` (b.ts), which extends `Base` (a.ts), so `Base.fire`'s
 * `emit('ping')` reaches `Leaf.onPing`, and the base's `emitterEdges` partition
 * `ping` reads `('extends', Mid)`.
 *
 * Two edits of b.ts alone, each removing `Base` from `Leaf`'s ancestors, so a
 * fresh index has no emitter edge; the shared sync must stay keyed and publish
 * a graph equal to a fresh index of the edited tree:
 * - the H1 test rebinds the name the extends clause names (`import { Plain as
 *   Base } from './plain'`). `Mid`'s node row stays the same (checked), so only
 *   `('extends', Mid)` changes, and no code puts an `extends` address into the
 *   touched lookups (repair plan section 3): the partition keeps its stale edge.
 * - the control removes the clause itself (`export class Mid {}`). That also
 *   changes `Mid`'s node row, so `('node', Mid)` selects the partition; it is
 *   keyed with parity at 5dc91581 and shows the check can pass.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { vi } from 'vitest';
import { compareRows } from '../scripts/shared-graph/rows.mjs';
import CodeGraph, { getDatabasePath } from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { createDatabase, type SqliteDatabase } from '../src/db/sqlite-adapter';
import { EMITTER_BOUNDARY, EMITTER_PASS } from '../src/resolution/event-emitter-synthesizer';
import { buildBase } from '../src/shared/build';
import { sharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import type { SynthesisWork } from '../src/shared/replay-facts';
import { seekDerivedReadsByPartition } from '../src/shared/resolution-dependencies';
import { generationDirectory, openSharedIndex } from '../src/shared/store';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';

const H1 = 'H1: an edit of only the binding a superclass extends re-runs the emitter partition that reads it (keyed, parity with a fresh index)';
const H1_CLAUSE = 'H1 control: an edit of the superclass extends clause itself re-runs the emitter partition (keyed, parity with a fresh index)';

// Expected-red table (INFRA-6812 R9 repair plan, section 1): each red test of this
// file, the pull request that turns it green, and the failure it shows until then.
// `expectedRedTest` checks the reason on every run; the PR that turns a test green
// deletes its entry.
// H1 turned green in c3 (changed extends/implements edges touch ('extends', id) and ('supertype', id)).
const EXPECTED_RED: ExpectedRedTable = {};
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

type Files = Record<string, string | null>;

interface Route {
  route?: string;
  reason?: string;
}

const repo = 'github.com/example/c3-h1-extends';
const EVENT = 'ping';
const before: Files = {
  'a.ts': "import { EventEmitter } from 'events';\nexport class Base extends EventEmitter {\n  fire() { this.emit('ping'); }\n}\n",
  'b.ts': "import { Base } from './a';\nexport class Mid extends Base {}\n",
  'c.ts': "import { Mid } from './b';\nexport class Leaf extends Mid {\n  constructor() { super(); this.on('ping', this.onPing); }\n  onPing() { return 1; }\n}\n",
  'plain.ts': 'export class Plain {}\n',
};
const rebinding: Files = { 'b.ts': "import { Plain as Base } from './plain';\nexport class Mid extends Base {}\n" };
const clauseRemoval: Files = { 'b.ts': "import { Base } from './a';\nexport class Mid {}\n" };

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function writeFiles(root: string, files: Files): void {
  for (const [file, text] of Object.entries(files)) {
    const target = path.join(root, file);
    if (text === null) {
      fs.rmSync(target);
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
}

/** The EventEmitter pass's edges, named by file and symbol. */
function emitterEdges(db: SqliteDatabase, schema: 'main' | 'temp'): string[] {
  return (db.prepare(`SELECT s.file_path || ':' || s.name || ' -> ' || t.file_path || ':' || t.name || ' (' ||
      coalesce(json_extract(e.metadata, '$.event'), '') || ')' AS edge
    FROM ${schema}.edges e JOIN ${schema}.nodes s ON s.id = e.source JOIN ${schema}.nodes t ON t.id = e.target
    WHERE json_extract(e.metadata, '$.synthesizedBy') = 'event-emitter' ORDER BY 1`).all() as Array<{ edge: string }>)
    .map(row => row.edge);
}

/** Mid's node row (without `updated_at`) and the targets of its extends edges in a fresh index. */
function midFacts(db: SqliteDatabase): { row: string; extendsTargets: string[] } {
  const rows = db.prepare("SELECT * FROM main.nodes WHERE name = 'Mid' AND kind = 'class' AND file_path = 'b.ts'").all() as Array<Record<string, unknown>>;
  if (rows.length !== 1) throw new Error(`UNKNOWN: the fresh index has ${rows.length} class nodes Mid in b.ts`);
  const { updated_at: _updated, ...row } = rows[0]!;
  const extendsTargets = (db.prepare(`SELECT t.file_path || ':' || t.name AS target FROM main.edges e
    JOIN main.nodes t ON t.id = e.target WHERE e.kind = 'extends' AND e.source = ? ORDER BY 1`).all(rows[0]!.id) as Array<{ target: string }>)
    .map(edge => edge.target);
  return { row: JSON.stringify(row), extendsTargets };
}

/**
 * Base and overlay of `before`, the b.ts edit, one shared sync, and a fresh
 * index of the parent and of the edited tree. Throws one message with every
 * route the sync took, the parity outcome and the published emitter edges.
 */
async function expectKeyedParity(label: string, change: Files, midRowUnchanged: boolean): Promise<void> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-c3-h1-'));
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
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
    writeFiles(root, before);
    git(root, ['add', '--all']);
    git(root, ['commit', '-qm', 'parent']);
    const parentCommit = git(root, ['rev-parse', 'HEAD']);
    const checkout = sharedCheckout(root);
    if (!checkout) throw new Error('UNKNOWN: the shared fixture was not configured');
    const { generation } = await buildBase(repo);
    const initialized = await initShared(checkout);
    if (initialized !== generation) throw new Error(`UNKNOWN: init published ${initialized}, not the base ${generation}`);

    // Precondition: the base's emitter partition for the event reads Mid's superclass chain.
    const baseDb = createDatabase(path.join(generationDirectory(checkout.repoDir, generation), 'codegraph.db'), { readOnly: true }).db;
    try {
      const mid = baseDb.prepare("SELECT id FROM main.nodes WHERE name = 'Mid' AND kind = 'class' AND file_path = 'b.ts'").all() as Array<{ id: string }>;
      if (mid.length !== 1) throw new Error(`UNKNOWN: the base has ${mid.length} class nodes Mid in b.ts`);
      const partition = [...seekDerivedReadsByPartition(baseDb, 'main', EMITTER_BOUNDARY, EMITTER_PASS, EVENT)];
      if (!partition.some(read => read.lookupKind === 'extends' && read.lookupKey === mid[0]!.id)) {
        throw new Error(`UNKNOWN: the base's ${EMITTER_PASS} partition ${EVENT} reads no ('extends', Mid): ${JSON.stringify(partition)}`);
      }
    } finally { baseDb.close(); }

    // Fresh oracles of the parent and of the edited tree, each in its own clone and store.
    const oracle = async (which: 'parent' | 'target'): Promise<string> => {
      const oracleRoot = path.join(directory, `oracle-${which}`);
      git(directory, ['clone', '-q', '--no-hardlinks', root, oracleRoot]);
      git(oracleRoot, ['checkout', '-q', parentCommit]);
      if (which === 'target') writeFiles(oracleRoot, change);
      vi.stubEnv('CODEGRAPH_SHARED_DIR', path.join(directory, `unused-store-${which}`));
      const graph = await CodeGraph.init(oracleRoot, { silent: true });
      try {
        const indexed = await graph.indexAll();
        if (!indexed.success || indexed.filesErrored !== 0) throw new Error(`UNKNOWN: the ${which} oracle did not index: ${JSON.stringify(indexed)}`);
      } finally { graph.close(); }
      return getDatabasePath(oracleRoot);
    };
    const parentPath = await oracle('parent');
    const targetPath = await oracle('target');
    vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
    const parent = createDatabase(parentPath, { readOnly: true }).db;
    const target = createDatabase(targetPath, { readOnly: true }).db;
    try {
      // Preconditions: the edit changes the pass's output and Mid's extends edge in a
      // fresh index; for the H1 test, Mid's own node row stays the same.
      const parentEdges = emitterEdges(parent, 'main');
      const targetEdges = emitterEdges(target, 'main');
      if (JSON.stringify(parentEdges) !== JSON.stringify([`a.ts:fire -> c.ts:onPing (${EVENT})`]) || targetEdges.length !== 0) {
        throw new Error(`UNKNOWN: the fixture does not change the emitter output: parent ${JSON.stringify(parentEdges)}, target ${JSON.stringify(targetEdges)}`);
      }
      const parentMid = midFacts(parent);
      const targetMid = midFacts(target);
      if (JSON.stringify(parentMid.extendsTargets) !== JSON.stringify(['a.ts:Base']) ||
          JSON.stringify(targetMid.extendsTargets) === JSON.stringify(parentMid.extendsTargets)) {
        throw new Error(`UNKNOWN: the edit does not change Mid's extends edge: parent ${JSON.stringify(parentMid.extendsTargets)}, ` +
          `target ${JSON.stringify(targetMid.extendsTargets)}`);
      }
      if ((parentMid.row === targetMid.row) !== midRowUnchanged) {
        throw new Error(`UNKNOWN: Mid's node row ${midRowUnchanged ? 'changes' : 'stays the same'}: parent ${parentMid.row}, target ${targetMid.row}`);
      }

      writeFiles(root, change);
      const routes: Route[] = [];
      const synthesisWork: (SynthesisWork | undefined)[] = [];
      const replayOverlay = replay.replayOverlay;
      const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
        const result = await replayOverlay({ ...options, measureReplayWork: true });
        const work = result.replayWork as typeof result.replayWork & { dependencyExecution?: Route };
        console.log(`C3_H1_EXECUTION ${JSON.stringify({ label, execution: work.dependencyExecution ?? null })}`);
        routes.push({ route: work.dependencyExecution?.route, reason: work.dependencyExecution?.reason });
        synthesisWork.push(result.replayWork.synthesis);
        return result;
      });
      let refused: string | undefined;
      try {
        const published = await syncShared(checkout);
        if (published !== generation) refused = `published ${published}, not the base ${generation}`;
      } catch (error) {
        refused = error instanceof Error ? error.message : String(error);
      } finally { observed.mockRestore(); }

      let parity = 'not compared';
      let publishedEdges: string[] = [];
      if (refused === undefined) {
        const { connection, status } = openSharedIndex(checkout);
        if (!connection) throw new Error(`UNKNOWN: the published overlay did not open (${status.state}: ${status.refusal ?? ''})`);
        try {
          publishedEdges = emitterEdges(connection.getDb(), 'temp');
          compareRows(target, connection.getDb(), 'temp', `${label} overlay`, { published: true, zero: ['unresolved_refs'] });
          parity = 'equal';
        } catch (error) {
          parity = `differs: ${error instanceof Error ? error.message : String(error)}`;
        } finally { connection.close(); }
      }
      const keyed = routes.length === 1 && routes[0]!.route === 'keyed' && routes[0]!.reason === undefined;
      if (refused !== undefined || !keyed || parity !== 'equal') {
        throw new Error(`${label} not keyed with parity: routes ${JSON.stringify(routes)}; refused ${refused ?? 'no'}; ` +
          `parity ${parity}; published emitter edges ${JSON.stringify(publishedEdges)}`);
      }
      // Counters (design section 4): the emitter re-ran the channel the edit met, in one call.
      const emitterWork = synthesisWork[0]?.passes[EMITTER_PASS];
      if (!emitterWork?.active || emitterWork.evaluatorCalls !== 1 || !emitterWork.partitionsEvaluated.includes(EVENT) ||
          JSON.stringify(emitterWork.partitionsSelected) !== JSON.stringify(emitterWork.partitionsEvaluated)) {
        throw new Error(`${label} emitter work: ${JSON.stringify(emitterWork ?? null)}`);
      }
    } finally {
      target.close();
      parent.close();
    }
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test.runIf(process.platform === 'linux')(H1, async () => {
  await expectKeyedParity('H1', rebinding, true);
}, 180_000);

test.runIf(process.platform === 'linux')(H1_CLAUSE, async () => {
  await expectKeyedParity('H1 control', clauseRemoval, false);
}, 180_000);
