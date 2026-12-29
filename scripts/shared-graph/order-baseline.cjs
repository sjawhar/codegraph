#!/usr/bin/env node
// Task 3 order baseline: index the fixture of __tests__/shared-standalone-order.test.ts and
// __tests__/cli-query-json-fork-patch.test.ts with a built package (lib/dist + its node) and
// print the four answers per arm. With a package that has shared mode and the native scorer,
// it also runs the shared arm, including the text searches a source build cannot rank.
//
//   <package>/node order-baseline.cjs <package>/lib/dist <empty work dir>
'use strict';
const { spawnSync, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const [dist, work] = process.argv.slice(2).map((p) => path.resolve(p));
if (!dist || !work) {
  console.error('usage: order-baseline.cjs <lib/dist> <empty work dir>');
  process.exit(2);
}
if (!process.env.ORDER_BASELINE_CHILD) {
  const { WASM_RUNTIME_FLAGS, NODE_RUNTIME_FLAGS } = require(path.join(dist, 'extraction', 'wasm-runtime-flags.js'));
  fs.mkdirSync(path.join(work, 'home'), { recursive: true });
  const child = spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, ...NODE_RUNTIME_FLAGS, __filename, dist, work], {
    stdio: 'inherit',
    env: {
      ...process.env, ORDER_BASELINE_CHILD: '1', HOME: path.join(work, 'home'), XDG_CONFIG_HOME: path.join(work, 'home', '.config'),
      CODEGRAPH_DIR: '.codegraph', CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_NO_UPDATE_CHECK: '1',
      CODEGRAPH_WASM_RELAUNCHED: '1', NODE_NO_WARNINGS: '1',
    },
  });
  process.exit(child.status ?? 1);
}

// ---- the fixture, as the tests write it ----
const NAME = 'sharedTarget';
const settings = (owner, tag) => [
  `export const ${owner} = {`,
  "  cachePolicy: 'lru',",
  ...Array.from({ length: 6 }, (_, i) => `  ${tag}Setting${'abcdef'[i]}: 'value-${i}-${'x'.repeat(12)}',`),
  '};',
  '',
].join('\n');
const fn = (name) => `export function ${name}(): number { return 1; }\n`;
const baseFiles = {
  'z/settings.ts': settings('ZONE_SETTINGS', 'zone'),
  ...Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`defs/late-${String(i).padStart(2, '0')}.ts`, fn(NAME)])),
  'vocab/base.ts': ['qiAlpha', 'qjBeta', 'qkAlpha', 'qlBeta', 'qmAlpha', 'qnBeta', 'qoAlpha', 'qpBeta',
    'alphabetical', 'pqOmega', 'omegaland', 'omegacorp'].map(fn).join(''),
};
const changeFiles = {
  'm/settings.ts': settings('MAIN_SETTINGS', 'main'),
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`defs/early-${String(i).padStart(2, '0')}.ts`, fn(NAME)])),
  'vocab/change.ts': ['qaAlpha', 'qbBeta', 'qcAlpha', 'qdBeta', 'qeAlpha', 'qfBeta', 'qgAlpha', 'qhBeta',
    'betamax', 'abOmega', 'omegabyte'].map(fn).join(''),
};
const write = (root, files) => {
  for (const [file, source] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), source);
  }
};

const lib = require(path.join(dist, 'index.js'));
const CodeGraph = lib.CodeGraph ?? lib.default;
const { DatabaseConnection, getDatabasePath } = lib;
const { QueryBuilder } = require(path.join(dist, 'db', 'queries.js'));
const launcher = path.resolve(dist, '..', '..', 'bin', 'codegraph');

function answers(queries, text) {
  const files = (results) => results.map(({ node }) => node.filePath);
  const out = {
    members2: queries.findObjectMembers('cachePolicy', { limit: 2 }).map(({ node, score }) => [node.filePath, score]),
    members1: files(queries.findObjectMembers('cachePolicy', { limit: 1 })),
    holdingTwo1: files(queries.findObjectMembersHoldingTwo(['cache', 'policy'], { limit: 1 })),
    exact20: files(queries.findNodesByExactName([NAME], { limit: 20 })),
    fullPage: queries.getExploreMissDiagnostics('alpha beta').candidates,
    partialPage: queries.getExploreMissDiagnostics('omega').candidates,
  };
  if (text) out.search20 = files(queries.searchNodes(NAME, { limit: 20 }));
  return out;
}

function cliQuery(root, args, env = {}) {
  const run = spawnSync(launcher, ['query', ...args, '--json', '-p', root], { encoding: 'utf8', env: { ...process.env, ...env } });
  if (run.status !== 0) throw new Error(`query ${args.join(' ')} in ${root} exited ${run.status}: ${run.stderr}`);
  return run.stdout;
}

(async () => {
  const freshRoot = path.join(work, 'fresh');
  write(freshRoot, { ...baseFiles, ...changeFiles });
  (await CodeGraph.init(freshRoot, { index: true })).close();
  const syncedRoot = path.join(work, 'synced');
  write(syncedRoot, baseFiles);
  const syncing = await CodeGraph.init(syncedRoot, { index: true });
  write(syncedRoot, changeFiles);
  await syncing.sync();
  syncing.close();

  const report = { dist, arms: {}, cli: {} };
  const open = {};
  for (const [name, root] of [['fresh standalone', freshRoot], ['synced standalone', syncedRoot]]) {
    const connection = DatabaseConnection.open(getDatabasePath(root), { readOnly: true });
    open[name] = connection;
    report.arms[name] = answers(new QueryBuilder(connection.getDb()), true);
  }
  // Insertion order, which upstream returns on a tie.
  report.syncedInsertion = {
    owners: open['synced standalone'].getDb().prepare('SELECT nodes.file_path AS f FROM object_members JOIN nodes ON nodes.id = object_members.owner ORDER BY object_members.id').all().map((r) => r.f),
    omegaText: open['synced standalone'].getDb().prepare("SELECT nodes.name AS n FROM nodes_fts JOIN nodes ON nodes.rowid = nodes_fts.rowid WHERE nodes_fts MATCH 'name : (\"omega\"*)' ORDER BY nodes_fts.rowid").all().map((r) => r.n),
  };
  for (const connection of Object.values(open)) connection.close();

  // The CLI on two standalone indexes of the same tree, built apart.
  for (const args of [[NAME, '-l', '3'], ['kind:function', '-l', '3']]) {
    const fresh = cliQuery(freshRoot, args);
    const synced = cliQuery(syncedRoot, args);
    report.cli[args[0]] = {
      sameBytes: fresh === synced,
      printsUpdatedAt: JSON.parse(fresh).some(({ node }) => 'updatedAt' in node),
      fresh: JSON.parse(fresh).map(({ node }) => node.filePath),
      synced: JSON.parse(synced).map(({ node }) => node.filePath),
    };
  }

  const shared = fs.existsSync(path.join(dist, 'shared', 'build.js')) && fs.existsSync(path.join(dist, 'db', 'codegraph-fts-scorer.so'));
  if (shared) {
    const { buildBase } = require(path.join(dist, 'shared', 'build.js'));
    const { git, sharedCheckout } = require(path.join(dist, 'shared', 'config.js'));
    const { initShared, syncShared } = require(path.join(dist, 'shared', 'init.js'));
    const { openSharedIndex } = require(path.join(dist, 'shared', 'store.js'));
    const repo = 'github.com/example/fork-read-order';
    const root = path.join(work, 'checkout');
    const config = path.join(work, 'config');
    const store = path.join(config, 'codegraph', 'a'.repeat(64));
    fs.mkdirSync(root);
    fs.mkdirSync(path.join(config, 'codegraph'), { recursive: true });
    const sharedConfig = path.join(config, 'codegraph', 'shared.json');
    fs.writeFileSync(sharedConfig, JSON.stringify({ store, repositories: [{ repo, sourceClone: root, defaultBranch: 'main' }] }));
    const sharedEnv = { XDG_CONFIG_HOME: config, CODEGRAPH_SHARED_CONFIG: sharedConfig, CODEGRAPH_SHARED_DIR: store };
    Object.assign(process.env, sharedEnv);
    git(root, ['init', '-q', '--initial-branch=main']);
    git(root, ['config', 'core.autocrlf', 'false']);
    git(root, ['remote', 'add', 'origin', `https://${repo}.git`]);
    write(root, baseFiles);
    git(root, ['add', '.']);
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture']);
    const checkout = sharedCheckout(root);
    const { generation } = await buildBase(repo);
    if ((await initShared(checkout)) !== generation) throw new Error('init published another generation');
    write(root, changeFiles);
    if ((await syncShared(checkout)) !== generation) throw new Error('sync published another generation');
    const opened = openSharedIndex(checkout);
    if (!opened.connection) throw new Error(`shared open: ${opened.status.state} ${opened.status.refusal ?? ''}`);
    report.sharedStatus = { state: opened.status.state, differences: opened.status.differences };
    report.arms['shared overlay'] = answers(new QueryBuilder(opened.connection.getDb(), true), true);
    report.sharedShards = opened.connection.getDb().prepare('SELECT (SELECT count(*) FROM base.nodes WHERE name = ?) AS base, (SELECT count(*) FROM main.nodes WHERE name = ?) AS main').get(NAME, NAME);
    opened.connection.close();
    for (const args of [[NAME, '-l', '3'], ['kind:function', '-l', '3']]) {
      const fresh = cliQuery(freshRoot, args);
      const sharedOut = cliQuery(root, args, sharedEnv);
      report.cli[`shared ${args[0]}`] = {
        sameBytesAsFresh: fresh === sharedOut,
        printsUpdatedAt: JSON.parse(sharedOut).some(({ node }) => 'updatedAt' in node),
        shared: JSON.parse(sharedOut).map(({ node }) => node.filePath),
      };
    }
  } else {
    report.sharedArm = 'UNKNOWN: this package has no shared mode or no native scorer';
  }
  console.log(JSON.stringify(report, null, 1));
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
