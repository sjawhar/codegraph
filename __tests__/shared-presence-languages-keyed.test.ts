/**
 * Tester item 1 at the real interface, as a focused fixture (INFRA-6812 R9
 * repair plan, 1.4 PR c3; stalled-diagnosis.md, the table row "Tester items
 * 1-3 at the real interface"): a project with one file of Java, Kotlin, C++,
 * Ruby or Nix beside ordinary Python. An edit of the Python file alone meets
 * no read of any pass that the other language gates, so ruling 191 item 1
 * keeps the shared sync on the keyed route, and the published graph equals a
 * fresh index of the edited tree. Today a pass is active when any file of its
 * language exists (`activeUnscopedSynthesisPasses`), so the edit refuses with
 * `unproved-synthesis-passes: <passes>`; PR c3 makes activity come from the
 * passes' captured reads. One test per language and one with all five, so
 * each reason is its own entry; the `none` arm is the in-run positive control.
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
import { buildBase } from '../src/shared/build';
import { sharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import * as replay from '../src/shared/replay';
import { openSharedIndex } from '../src/shared/store';
import { expectedRedTableTest, expectedRedTest, type ExpectedRedTable } from './expected-red';

type Files = Record<string, string | null>;

interface Route {
  route?: string;
  reason?: string;
}

const title = (arm: string) => `tester item 1: an ordinary Python edit stays keyed with parity beside ${arm}`;

// Expected-red table (INFRA-6812 R9 repair plan, section 1): each red test of this
// file, the pull request that turns it green, and the failure it shows until then.
// `expectedRedTest` checks the reason on every run; the PR that turns a test green
// deletes its entry. With synthesis activity by lookup (c3, Job c3-act2-green1) the
// Python edit meets no read of the gated passes and stays keyed; beside a Ruby file
// the keyed route then leaves the Ruby parameter-flow record unwritten, where a
// fresh index writes it (the sidekiqEdges refusal hid this before).
const rubyRecordParity = (arm: string) => new RegExp(
  `^not keyed with parity: routes \\[\\{"route":"keyed"\\}\\]; refused no; parity differs: ${arm} overlay: project_metadata parameter_flow_record_ruby reads null; `);
// Beside a Kotlin file the Python edit meets a read of closureCollEdges, which has
// no partitioner yet, so the sync refuses it (Job c3-act2-green2).
const refuses = (passes: string) => new RegExp(
  `^not keyed with parity: routes \\[\\{"route":"fallback","reason":"unproved-synthesis-passes: ${passes}"\\}\\]; refused no; parity equal$`);
const EXPECTED_RED: ExpectedRedTable = {
  [title('a kotlin file')]: { pr: 'c3', reason: refuses('closureCollEdges') },
  [title('a ruby file')]: { pr: 'c3', reason: rubyRecordParity('a ruby file') },
  [title('all five')]: { pr: 'c3', reason: refuses('closureCollEdges') },
};
const test = expectedRedTest(EXPECTED_RED);
expectedRedTableTest(EXPECTED_RED);

const repo = 'github.com/example/c3-presence-languages';
const providerPath = 'changing_provider.py';
const provider = 'def existing_action():\n    return 1\n';
const ordinary: Files = {
  'reader.py': 'import changing_provider\n\ndef read_provider():\n    return changing_provider.new_action()\n',
  [providerPath]: provider,
};
// The only edit: the provider gains the function the reader calls.
const change: Files = { [providerPath]: `${provider}\ndef new_action():\n    return 2\n` };
const LANGUAGES: Record<string, Files> = {
  java: { 'src/Thing.java': 'public class Thing {\n  void run() { helper(); }\n  void helper() {}\n}\n' },
  kotlin: { 'src/Thing.kt': 'class Thing {\n    fun run() { helper() }\n    fun helper() {}\n}\n' },
  cpp: { 'thing.cpp': 'void helper() {}\nvoid run() { helper(); }\n' },
  ruby: { 'lib/thing.rb': 'class Thing\n  def run\n    helper\n  end\n\n  def helper\n  end\nend\n' },
  nix: { 'default.nix': '{ lib, ... }:\n{\n  options.thing.enable = lib.mkEnableOption "thing";\n}\n' },
};
const ALL_FIVE: Files = Object.assign({}, ...Object.values(LANGUAGES));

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

/** The resolved calls edges into the provider, named by file and symbol. */
function providerCalls(db: SqliteDatabase, schema: 'main' | 'temp'): string[] {
  return (db.prepare(`SELECT s.file_path || ':' || s.name || ' -> ' || t.file_path || ':' || t.name AS edge
    FROM ${schema}.edges e JOIN ${schema}.nodes s ON s.id = e.source JOIN ${schema}.nodes t ON t.id = e.target
    WHERE e.kind = 'calls' AND t.file_path = ? ORDER BY 1`).all(providerPath) as Array<{ edge: string }>).map(row => row.edge);
}

/**
 * Build a shared base of the parent, publish, write the Python edit, sync, and
 * compare the published graph with a fresh index of the edited tree. Throws
 * one message with every route the sync took and the parity outcome.
 */
async function expectKeyedParity(arm: string, extra: Files): Promise<void> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-c3-presence-'));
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
    writeFiles(root, { ...ordinary, ...extra });
    git(root, ['add', '--all']);
    git(root, ['commit', '-qm', 'parent']);
    const parentCommit = git(root, ['rev-parse', 'HEAD']);
    const checkout = sharedCheckout(root);
    if (!checkout) throw new Error('UNKNOWN: the shared fixture was not configured');
    const { generation } = await buildBase(repo);
    const initialized = await initShared(checkout);
    if (initialized !== generation) throw new Error(`UNKNOWN: init published ${initialized}, not the base ${generation}`);

    // Fresh index of the edited tree, in its own clone and store.
    const oracleRoot = path.join(directory, 'oracle');
    git(directory, ['clone', '-q', '--no-hardlinks', root, oracleRoot]);
    git(oracleRoot, ['checkout', '-q', parentCommit]);
    writeFiles(oracleRoot, change);
    vi.stubEnv('CODEGRAPH_SHARED_DIR', path.join(directory, 'unused-store'));
    const graph = await CodeGraph.init(oracleRoot, { silent: true });
    try {
      const indexed = await graph.indexAll();
      if (!indexed.success || indexed.filesErrored !== 0) throw new Error(`UNKNOWN: the oracle did not index: ${JSON.stringify(indexed)}`);
    } finally { graph.close(); }
    vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
    const fresh = createDatabase(getDatabasePath(oracleRoot), { readOnly: true }).db;
    try {
      // Preconditions: every file of the arm is indexed (so its language is present), and
      // the edit changes the graph (the reader's call resolves only after it).
      const indexedFiles = (fresh.prepare('SELECT path FROM main.files ORDER BY path').all() as Array<{ path: string }>).map(row => row.path);
      const missing = Object.keys({ ...ordinary, ...extra }).filter(file => !indexedFiles.includes(file));
      if (missing.length) throw new Error(`UNKNOWN: the fresh index has no file ${missing.join(', ')} (files: ${indexedFiles.join(', ')})`);
      const wantedCalls = [`reader.py:read_provider -> ${providerPath}:new_action`];
      const freshCalls = providerCalls(fresh, 'main');
      if (JSON.stringify(freshCalls) !== JSON.stringify(wantedCalls)) {
        throw new Error(`UNKNOWN: the edit does not resolve the reader's call in a fresh index: ${JSON.stringify(freshCalls)}`);
      }

      writeFiles(root, change);
      const routes: Route[] = [];
      const replayOverlay = replay.replayOverlay;
      const observed = vi.spyOn(replay, 'replayOverlay').mockImplementation(async options => {
        const result = await replayOverlay({ ...options, measureReplayWork: true });
        const work = result.replayWork as typeof result.replayWork & { dependencyExecution?: Route };
        console.log(`C3_PRESENCE_EXECUTION ${JSON.stringify({ arm, execution: work.dependencyExecution ?? null })}`);
        routes.push({ route: work.dependencyExecution?.route, reason: work.dependencyExecution?.reason });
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
      if (refused === undefined) {
        const { connection, status } = openSharedIndex(checkout);
        if (!connection) throw new Error(`UNKNOWN: the published overlay did not open (${status.state}: ${status.refusal ?? ''})`);
        try {
          compareRows(fresh, connection.getDb(), 'temp', `${arm} overlay`, { published: true, zero: ['unresolved_refs'] });
          parity = 'equal';
        } catch (error) {
          parity = `differs: ${error instanceof Error ? error.message : String(error)}`;
        } finally { connection.close(); }
      }
      const keyed = routes.length === 1 && routes[0]!.route === 'keyed' && routes[0]!.reason === undefined;
      if (refused !== undefined || !keyed || parity !== 'equal') {
        throw new Error(`not keyed with parity: routes ${JSON.stringify(routes)}; refused ${refused ?? 'no'}; parity ${parity}`);
      }
    } finally { fresh.close(); }
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test.runIf(process.platform === 'linux').each([
  ['no other file', {}],
  ...Object.entries(LANGUAGES).map(([language, files]) => [`a ${language} file`, files] as const),
  ['all five', ALL_FIVE],
] as const)('tester item 1: an ordinary Python edit stays keyed with parity beside %s', async (arm, files) => {
  await expectKeyedParity(arm, files);
}, 180_000);
