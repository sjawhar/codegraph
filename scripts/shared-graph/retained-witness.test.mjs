import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { run } from './command.mjs';
import { openLegacyIndex } from './legacy-index.mjs';

const init = ['init', '--yes', '--local-only'];
const require = createRequire(import.meta.url);

test('sync refreshes an ignored TypeScript alias installed after two keyed syncs', t => {
  assert(process.env.CODEGRAPH_TEST_CLI, 'provide a CodeGraph release executable');
  const cli = realpathSync(process.env.CODEGRAPH_TEST_CLI);
  const { DatabaseConnection } = require(join(dirname(dirname(cli)), 'lib', 'dist', 'db', 'index.js'));
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'codegraph-retained-witness-')));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const checkout = join(scratch, 'checkout');
  const store = join(scratch, 'store');
  const sharedConfig = join(scratch, 'shared');
  const config = join(sharedConfig, 'codegraph', 'shared.json');
  const repo = 'example.invalid/codegraph/retained-witness';
  mkdirSync(checkout);
  mkdirSync(dirname(config), { recursive: true });
  writeFileSync(config, JSON.stringify({ store, repositories: [{ repo, defaultBranch: 'main', sourceClone: checkout }] }));
  const env = { PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch, XDG_CONFIG_HOME: join(scratch, 'isolated'),
    CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_DAEMON: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file', CI: '1', NO_COLOR: '1' };
  const fresh = { cwd: checkout, env: { ...env, CODEGRAPH_DIR: '.codegraph-fresh' } };
  const shared = { cwd: checkout, env: { ...env, XDG_CONFIG_HOME: sharedConfig, CODEGRAPH_SHARED_CONFIG: config,
    CODEGRAPH_SHARED_DIR: store, CODEGRAPH_DIR: '.codegraph-shared' } };
  const git = (...args) => run('git', ['-c', 'core.hooksPath=/dev/null', ...args], fresh).stdout.toString().trim();
  const write = (file, source) => {
    const path = join(checkout, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, source);
  };
  const aliases = (baseUrl, token) => JSON.stringify({ compilerOptions: { baseUrl, paths: { '@fixture/token': [token] } } });
  const mark = (name, revision) => write('src/marker.ts', `import { ${name} } from './marker-provider';\nexport function fixtureMarker() { return ${name}(); }\n// ${revision}\n`);

  git('init', '-q', '--initial-branch=main');
  git('remote', 'add', 'origin', `https://${repo}.git`);
  write('.gitignore', '.codegraph-*/\nnode_modules/\n');
  write('tsconfig.json', JSON.stringify({ extends: ['./old-config.json', './node_modules/fixture-config/aliases.json'] }));
  write('old-config.json', aliases('.', 'src/token.ts'));
  write('src/token.ts', 'export function parseFixtureToken(token: string) { return token; }\n');
  write('src/alias-token.ts', 'export function parseFixtureToken(token: string) { return token.toUpperCase(); }\n');
  write('src/installed-import.ts', "import { parseFixtureToken } from '@fixture/token';\nexport function callFixtureToken() { return parseFixtureToken('test'); }\n");
  write('src/marker-provider.ts', 'export function pickOne() { return 1; }\nexport function pickTwo() { return 2; }\n');
  mark('pickOne', 1);
  git('add', '--all');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Retained alias witness');
  git('update-ref', 'refs/remotes/origin/main', git('rev-parse', 'HEAD'));
  run(cli, ['base', 'build', '--repo', repo], shared);
  const repoDir = join(store, repo);
  const generation = readFileSync(join(repoDir, 'newest'), 'utf8').trim();
  const base = join(repoDir, 'bases', generation, 'codegraph.db');
  run(cli, init, shared);

  const targets = db => db.prepare(`SELECT target.file_path AS path FROM edges JOIN nodes source ON source.id = edges.source
    JOIN nodes target ON target.id = edges.target WHERE edges.kind = 'calls' AND source.name = 'callFixtureToken' ORDER BY target.id`)
    .all().map(row => row.path);
  const sharedTargets = differences => {
    const status = JSON.parse(run(cli, ['status', '--json'], shared).stdout);
    assert.equal(status.mode, 'shared');
    assert.equal(status.state, 'ready');
    assert.equal(status.generation, generation);
    assert.equal(status.differences, differences);
    const [file, ...extra] = readdirSync(status.indexPath).filter(name => /^overlay-.*\.db$/.test(name));
    assert(file && extra.length === 0, 'Expected one published overlay');
    const connection = DatabaseConnection.openShared(join(status.indexPath, file), base);
    try { return targets(connection.getDb()); } finally { connection.close(); }
  };
  assert.deepEqual(sharedTargets(0), ['src/token.ts']);
  for (const [name, revision] of [['pickTwo', 2], ['pickOne', 3]]) {
    mark(name, revision);
    const trace = join(scratch, `warm-${revision}.jsonl`);
    run(cli, ['sync'], { ...shared, env: { ...shared.env, CODEGRAPH_TRACE_SHARED_PHASES: trace } });
    const records = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert(records.some(phase => phase.phase === 'reference-replay' && phase.dependencyProducerVisits > 0),
      `Warm sync ${revision} did not execute keyed replay`);
    assert.deepEqual(sharedTargets(1), ['src/token.ts']);
  }

  write('node_modules/fixture-config/aliases.json', aliases('../..', 'src/alias-token.ts'));
  mark('pickTwo', 4);
  assert.equal(git('status', '--porcelain=v1', '--untracked-files=all'), 'M src/marker.ts');
  run(cli, ['sync'], shared);
  run(cli, init, fresh);
  const oracle = openLegacyIndex(DatabaseConnection, join(checkout, fresh.env.CODEGRAPH_DIR, 'codegraph.db'));
  try {
    const expected = targets(oracle);
    assert.deepEqual(expected, ['src/alias-token.ts'], 'Fresh must observe the installed alias');
    assert.deepEqual(sharedTargets(1), expected, 'Established shared graph retained the old alias target');
  } finally { oracle.close(); }
});
