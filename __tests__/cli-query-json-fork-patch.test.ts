/**
 * This fork's `codegraph query --json` leaves out each symbol's index write
 * time, in standalone and shared checkouts alike: two indexes of the same tree,
 * built apart, print the same bytes, though the rows they store hold different
 * write times.
 *
 * A source build has no native scorer, which a shared checkout's text search
 * ranks with. The CLI is preloaded without it and asked a filter-only query,
 * which does not rank by text; the release package runs text queries.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import CodeGraph from '../src';
import * as ftsScorer from '../src/db/fts-scorer';
import { buildBase } from '../src/shared/build';
import { git, sharedCheckout } from '../src/shared/config';
import { initShared, syncShared } from '../src/shared/init';
import { openSharedIndex } from '../src/shared/store';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
const SCORER = path.resolve(__dirname, '../dist/db/fts-scorer.js');
const repo = 'github.com/example/query-json-fork-patch';
const QUERY = 'kind:function';
const baseFiles = { 'b/auth.ts': 'export function parseToken(t: string) { return t.trim(); }\n' };
const changeFiles = {
  'a/auth.ts': 'export function parseToken(t: string) { return t.trim(); }\nexport function parseTokenExpiry(t: string) { return Date.parse(t); }\n',
};
const directories: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function write(root: string, files: Record<string, string>): void {
  for (const [file, source] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), source);
  }
}

it('prints the same JSON with no write time from standalone and shared indexes', async () => {
  vi.spyOn(ftsScorer, 'loadFtsScorer').mockImplementation(db => db.enableLoadExtension(false));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-query-json-fork-'));
  directories.push(directory);
  const emptyConfig = path.join(directory, 'no-config');
  fs.mkdirSync(emptyConfig);
  vi.stubEnv('CODEGRAPH_DIR', '.codegraph');

  const standaloneRoot = path.join(directory, 'standalone');
  write(standaloneRoot, { ...baseFiles, ...changeFiles });
  const standalone = await CodeGraph.init(standaloneRoot, { index: true });
  // The library still carries the write time the CLI leaves out.
  const library = standalone.searchNodes(QUERY, { limit: 10 });
  standalone.close();
  expect(library).toHaveLength(3);
  const libraryTimes = new Map(library.map(({ node }) => [node.id, node.updatedAt]));
  for (const time of libraryTimes.values()) expect(time).toBeTypeOf('number');

  const root = path.join(directory, 'checkout');
  const config = path.join(directory, 'config');
  const store = path.join(config, 'codegraph', 'a'.repeat(64));
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
  const sharedConfig = path.join(config, 'codegraph', 'shared.json');
  fs.writeFileSync(sharedConfig, JSON.stringify({ store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }] }));
  vi.stubEnv('XDG_CONFIG_HOME', config);
  vi.stubEnv('CODEGRAPH_SHARED_CONFIG', sharedConfig);
  vi.stubEnv('CODEGRAPH_SHARED_DIR', store);
  git(root, ['init', '-q', '--initial-branch=main']);
  git(root, ['config', 'core.autocrlf', 'false']);
  git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
  write(root, baseFiles);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
  const checkout = sharedCheckout(root);
  if (!checkout) throw new Error('The shared fixture was not configured');
  const { generation } = await buildBase(repo);
  expect(await initShared(checkout)).toBe(generation);
  write(root, changeFiles);
  expect(await syncShared(checkout)).toBe(generation);
  const opened = openSharedIndex(checkout);
  if (!opened.connection) throw new Error(`The shared fixture did not open (${opened.status.state}: ${opened.status.refusal ?? ''})`);
  const sharedTimes = opened.connection.getDb().prepare("SELECT id, updated_at AS time FROM nodes WHERE kind = 'function' ORDER BY id")
    .all() as Array<{ id: string; time: number }>;
  opened.connection.close();
  // Same symbols, written at other times: printing the time would break the parity below.
  expect(sharedTimes.map(row => row.id)).toEqual([...libraryTimes.keys()].sort());
  expect(sharedTimes.some(row => row.time !== libraryTimes.get(row.id))).toBe(true);

  const preload = path.join(directory, 'no-native-scorer.cjs');
  fs.writeFileSync(preload, `require(${JSON.stringify(SCORER)}).loadFtsScorer = (db) => db.enableLoadExtension(false);\n`);
  const common: NodeJS.ProcessEnv = {
    ...process.env, CODEGRAPH_DIR: '.codegraph', CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_WASM_RELAUNCHED: '1',
    CODEGRAPH_TELEMETRY: '0', NO_COLOR: '1',
  };
  const standaloneEnv: NodeJS.ProcessEnv = { ...common, XDG_CONFIG_HOME: emptyConfig };
  delete standaloneEnv.CODEGRAPH_SHARED_CONFIG;
  delete standaloneEnv.CODEGRAPH_SHARED_DIR;
  const sharedEnv: NodeJS.ProcessEnv = {
    ...common, XDG_CONFIG_HOME: config, CODEGRAPH_SHARED_CONFIG: sharedConfig, CODEGRAPH_SHARED_DIR: store,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require=${preload}`].filter(Boolean).join(' '),
  };
  const query = (projectRoot: string, env: NodeJS.ProcessEnv) =>
    spawnSync(process.execPath, [BIN, 'query', QUERY, '--json', '-l', '20', '-p', projectRoot], { encoding: 'utf8', timeout: 45_000, env });

  const printedStandalone = query(standaloneRoot, standaloneEnv);
  expect(printedStandalone.status, printedStandalone.stderr).toBe(0);
  const printed = JSON.parse(printedStandalone.stdout) as Array<{ node: Record<string, unknown> }>;
  expect(printed.map(({ node }) => `${String(node.filePath)}:${String(node.name)}`))
    .toEqual(['a/auth.ts:parseToken', 'b/auth.ts:parseToken', 'a/auth.ts:parseTokenExpiry']);
  for (const { node } of printed) expect(Object.keys(node)).not.toContain('updatedAt');

  const printedShared = query(root, sharedEnv);
  expect(printedShared.status, printedShared.stderr).toBe(0);
  expect(printedShared.stdout).toBe(printedStandalone.stdout);
}, 120_000);
