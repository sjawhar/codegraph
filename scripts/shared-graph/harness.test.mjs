import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { fileDifferences, fullScenario, hasObservedManifestFiles } from './fixtures.mjs';
import { expectParses } from './acceptance.mjs';
import * as baseChain from './base-chain.mjs';
import { expectCheckFailure } from './check-failure.mjs';
import * as performanceChecks from './performance.mjs';
import { checkOrigins } from './rows.mjs';

test('its origin oracle detects an absent base parent without correlated scans', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE baseNodes(id TEXT PRIMARY KEY, file_path TEXT);
      CREATE TABLE overlayNodes(id TEXT PRIMARY KEY, file_path TEXT);
      CREATE TABLE main.files(path TEXT PRIMARY KEY);
      CREATE TABLE main.edges(source TEXT,target TEXT);
      CREATE TABLE main.unresolved_refs(from_node_id TEXT,file_path TEXT);
      CREATE TEMP VIEW files AS SELECT * FROM main.files;
      CREATE TEMP VIEW edges AS SELECT * FROM main.edges;
      CREATE TEMP VIEW unresolved_refs AS SELECT * FROM main.unresolved_refs;
      CREATE TEMP VIEW nodes AS SELECT * FROM baseNodes UNION ALL SELECT * FROM overlayNodes;
      INSERT INTO main.files VALUES ('base.ts'), ('overlay.ts');
      INSERT INTO baseNodes VALUES ('a','base.ts');
      INSERT INTO overlayNodes VALUES ('b','overlay.ts');
      INSERT INTO main.edges VALUES ('b','a');
      INSERT INTO main.unresolved_refs VALUES ('b','overlay.ts');
    `);
    const plans = [];
    checkOrigins({ prepare(sql) {
      plans.push(...db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail));
      return db.prepare(sql);
    } }, 'temp', 'origin control');
    db.exec("UPDATE main.edges SET target = 'absent'");
    assert.throws(() => checkOrigins(db, 'temp', 'origin control'), /edges.target has an invisible nodes origin/);
    assert(plans.length > 0);
    assert.deepEqual(plans.filter(line => line.includes('CORRELATED')), []);
  } finally { db.close(); }
});

test('sealed base group census distinguishes missing, empty, and reusable proof', () => {
  const db = new DatabaseSync(':memory:');
  try {
    assert.throws(() => performanceChecks.observeBaseReferenceCapacity(db), /UNKNOWN: sealed raw reference population/);
    db.exec(`CREATE TABLE raw_reference_file_counts (population INTEGER);
      INSERT INTO raw_reference_file_counts VALUES (3), (7);`);
    assert.deepEqual(performanceChecks.observeBaseReferenceCapacity(db), { raw: 10, groups: null, groupReferences: null });
    db.exec('CREATE TABLE reference_group (population INTEGER)');
    assert.deepEqual(performanceChecks.observeBaseReferenceCapacity(db), { raw: 10, groups: 0, groupReferences: 0 });
    db.exec('INSERT INTO reference_group VALUES (2), (3)');
    assert.deepEqual(performanceChecks.observeBaseReferenceCapacity(db), { raw: 10, groups: 2, groupReferences: 5 });
    db.exec('INSERT INTO reference_group VALUES (6)');
    assert.throws(() => performanceChecks.observeBaseReferenceCapacity(db), /sealed group population exceeds raw/);
  } finally { db.close(); }
});
const commandModule = new URL('./command.mjs', import.meta.url).href;

test('diagnostic base progress reaches the job log and ordinary reads retain stderr', () => {
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { run } from ${JSON.stringify(commandModule)};
    const args = ['-e', 'process.stderr.write("live progress\\\\n"); process.stdout.write("finished")'];
    const captured = run(process.execPath, args, {});
    const live = run(process.execPath, args, {}, { liveStderr: true });
    console.log(JSON.stringify([captured.stderr.toString(), live.stderr.toString(), live.stdout.toString()]));
  `], { encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, 'live progress\n');
  assert.deepEqual(JSON.parse(run.stdout), ['live progress\n', '', 'finished']);
});
const harness = fileURLToPath(new URL('../test-shared-graph.mjs', import.meta.url));

test('full acceptance refuses to report success without a private scenario', () => {
  const run = spawnSync(process.execPath, [harness, '--fixture', 'full', '--cli', '/not-opened'], { encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /UNKNOWN: full acceptance requires --scenario/);
});

test('update chain requires fixed samples before opening a bundle or checkout', () => {
  const run = spawnSync(process.execPath, [harness, '--fixture', 'full', '--part', 'update-chain', '--cli', '/not-opened'],
    { encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 2);
  assert.match(run.stderr, /UNKNOWN: update-chain requires --scenario/);
});

test('the file census detects crossing the parse limit with an identical content hash', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE files (path TEXT PRIMARY KEY, content_hash TEXT, size INTEGER);
      INSERT INTO files VALUES ('entry.ts', 'same', 12), ('unchanged.ts', 'also-same', 50);`);
    const prior = [
      { path: 'entry.ts', contentHash: 'same', size: 4_194_305 },
      { path: 'unchanged.ts', contentHash: 'also-same', size: 49 },
    ];
    assert.deepEqual(fileDifferences(prior, db), new Map([['entry.ts', 'M']]));
    db.exec('DELETE FROM files');
    assert.throws(() => fileDifferences(prior, db), { message: /^UNKNOWN: checkout enumerated no indexed files/ });
  } finally {
    db.close();
  }
});

test('the chain oracle distinguishes retained extraction changes from extra parses', () => {
  const app = 'app/page.tsx';
  const helper = 'lib/helper.tsx';
  const changed = 'src/changed.ts';
  const row = (path, contentHash, rawFacts) => ({ path, contentHash, size: 12, rawFacts });
  const before = [
    row(app, 'page', '1'.repeat(64)), row(helper, 'helper', '2'.repeat(64)),
    row('next.config.ts', 'config', '3'.repeat(64)), row(changed, 'before', '4'.repeat(64)),
  ];
  const target = [
    row(app, 'page', '5'.repeat(64)), row(helper, 'helper', '2'.repeat(64)), row(changed, 'after', '6'.repeat(64)),
  ];
  const { expectedParses, retainedExtractionChanges } = baseChain.classifyUpdateParses(before, target, [app, helper, changed]);
  assert.deepEqual(expectedParses, [app, changed]);
  assert.deepEqual(retainedExtractionChanges, [app]);
  expectParses('/fixture', [`/fixture/${app}`, `/fixture/${changed}`], expectedParses, 'fresh extraction control');
  expectCheckFailure(() => expectParses('/fixture', [`/fixture/${changed}`], expectedParses, 'missed scope parse'),
    'PARSED_FILES', { check: 'acceptance.parse-trace' });
  expectCheckFailure(() => expectParses('/fixture', [`/fixture/${app}`, `/fixture/${changed}`, `/fixture/${helper}`], expectedParses, 'extra scope parse'),
    'PARSED_FILES', { check: 'acceptance.parse-trace' });
});

test('an empty manifest requires an independently empty file table', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'codegraph-empty-manifest-'));
  const database = join(scratch, 'codegraph.db');
  const db = new DatabaseSync(database);
  const manifest = { files: [], emptyScope: true };
  try {
    db.exec("CREATE TABLE files (path TEXT PRIMARY KEY); INSERT INTO files VALUES ('entry.ts')");
    assert.equal(hasObservedManifestFiles(manifest, database), false);
    db.exec('DELETE FROM files');
    assert.equal(hasObservedManifestFiles(manifest, database), true);
    assert.equal(hasObservedManifestFiles({ files: [] }, database), false);
    db.exec('DROP TABLE files');
    assert.throws(() => hasObservedManifestFiles(manifest, database), /UNKNOWN: could not verify the empty file table/);
  } finally {
    db.close();
    rmSync(scratch, { recursive: true });
  }
});

const acceptanceInput = 'gs://theorem-codegraph-source/acceptance/t3-fixture-01/';
const acceptanceOutput = 'gs://theorem-codegraph-bases-test/harness/v1/github.com/theorem-labs/agent-infra/repositories/123456789/t3-fixture-01/';
const acceptanceFlags = {
  '--service-account': 'codegraph-bases-acceptance',
  '--repository-id': '123456789',
  '--input': acceptanceInput,
  '--output': acceptanceOutput,
};

function routeArgs(overrides = {}) {
  return Object.entries({ ...acceptanceFlags, ...overrides })
    .filter(([, value]) => value !== undefined).flat();
}

function renderClusterJob(target, mode, flags = []) {
  const renderer = fileURLToPath(new URL('./cluster-job.cjs', import.meta.url));
  const head = '1'.repeat(40);
  const annotation = { 'theorem.dev/head': head };
  const label = { 'theorem.dev/omp-session': '00000000-0000-0000-0000-000000000000' };
  const template = {
    kind: 'Job', metadata: { namespace: 'builds', annotations: annotation, labels: label },
    spec: { template: { metadata: { annotations: {}, labels: {} }, spec: {
      serviceAccountName: 'fixture-builder',
      serviceAccount: 'fixture-builder',
      volumes: [{ name: 'scratch', ephemeral: { volumeClaimTemplate: { spec: { resources: { requests: {} } } } } }],
      containers: [{ name: 'build', command: ['/bin/bash', '-c'] }],
    } } },
  };
  const fixtureBin = mkdtempSync(join(tmpdir(), 'codegraph-renderer-gh-'));
  try {
    writeFileSync(join(fixtureBin, 'gh'), `#!/bin/sh
[ "$#" -eq 6 ] && [ "$1" = api ] && [ "$2" = --hostname ] && [ "$3" = github.com ] &&
  [ "$4" = repos/theorem-labs/agent-infra ] && [ "$5" = --jq ] && [ "$6" = '{id,full_name,private}' ] || exit 1
printf '%s\\n' '{"id":123456789,"full_name":"theorem-labs/agent-infra","private":true}'
`, { mode: 0o700 });
    const rendered = spawnSync(process.execPath, [renderer, target, mode, head, '2'.repeat(64), '10', ...flags], {
      input: JSON.stringify(template),
      encoding: 'utf8',
      env: { ...process.env, PATH: [fixtureBin, process.env.PATH].filter(Boolean).join(delimiter) },
    });
    assert.ifError(rendered.error);
    return rendered;
  } finally { rmSync(fixtureBin, { recursive: true }); }
}

test('Agent Infrastructure archive modes require explicit private routing', () => {
  for (const mode of ['update-chain', 'parity', 'graph', 'measure-first', 'performance']) {
    const rendered = renderClusterJob('agent-infra', mode);
    assert.equal(rendered.status, 1, mode);
    assert.equal(rendered.stdout, '', mode);
  }
});

test('Agent Infrastructure base-update modes reject invalid routes before emitting a Job', () => {
  const cases = [
    ...Object.keys(acceptanceFlags).map(flag => [`missing ${flag}`, { [flag]: undefined }]),
    ['wrong account', { '--service-account': 'fixture-builder' }],
    ['wrong input bucket', { '--input': acceptanceInput.replace('theorem-codegraph-source', 'theorem-build-io') }],
    ['wrong output bucket', { '--output': acceptanceOutput.replace('theorem-codegraph-bases-test', 'theorem-build-io') }],
    ['wrong repository name', { '--output': acceptanceOutput.replace('/agent-infra/', '/other-repo/') }],
    ['wrong repository ID in output', { '--output': acceptanceOutput.replace('/123456789/', '/123456780/') }],
    ['nonnumeric repository ID', { '--repository-id': 'fixture-repo' }],
    ['unsafe repository ID', {
      '--repository-id': '9007199254740992',
      '--output': acceptanceOutput.replace('/123456789/', '/9007199254740992/'),
    }],
    ['different run IDs', { '--output': acceptanceOutput.replace('/t3-fixture-01/', '/t3-fixture-02/') }],
    ['legacy output key', { '--output': 'gs://theorem-codegraph-bases-test/harness/t3-fixture-01/' }],
    ['extra path component', { '--input': `${acceptanceInput}child/` }],
    ['space in run ID', { '--input': acceptanceInput.replace('t3-fixture-01', 't3 fixture-01') }],
    ['shell text in run ID', { '--input': acceptanceInput.replace('t3-fixture-01', "t3-fixture'; echo render-only; #'") }],
    ['whitespace after output', { '--output': `${acceptanceOutput}\n` }],
    ['shell suffix on output', { '--output': `${acceptanceOutput}'; echo render-only; #'` }],
  ];
  for (const mode of ['update-chain', 'parity']) {
    for (const [name, overrides] of cases) {
      const rendered = renderClusterJob('agent-infra', mode, routeArgs(overrides));
      assert.equal(rendered.status, 1, `${mode}: ${name}`);
      assert.equal(rendered.stdout, '', `${mode}: ${name}`);
    }
    const duplicate = renderClusterJob('agent-infra', mode, ['--service-account', 'fixture-builder', ...routeArgs()]);
    assert.equal(duplicate.status, 1, `${mode}: duplicate flag`);
    assert.equal(duplicate.stdout, '', `${mode}: duplicate flag`);
  }
});

test('cluster jobs stage the inputs used by each base-update check', () => {
  for (const mode of ['update-controls', 'update-chain', 'parity']) {
    const privateFixture = mode !== 'update-controls';
    const rendered = renderClusterJob('agent-infra', mode, privateFixture ? routeArgs() : []);
    assert.equal(rendered.status, 0, rendered.stderr);
    const job = JSON.parse(rendered.stdout);
    assert.equal(job.metadata.namespace, 'builds');
    const pod = job.spec.template.spec;
    const [script] = pod.containers[0].args;
    if (privateFixture) {
      assert.equal(pod.serviceAccountName, 'codegraph-bases-acceptance');
      assert.equal(pod.serviceAccount, undefined);
      assert(script.includes(`gcloud storage cp '${acceptanceInput}'"$archive" .`));
      assert(script.includes(`'${acceptanceInput}agent-infra.scenario.json'`));
      for (const file of ['run.log', 'observations.tgz', ...(mode === 'parity' ? ['phase-snapshots.tgz'] : [])]) {
        assert(script.includes(`'${acceptanceOutput}${file}'`), `missing protected result key for ${file}`);
      }
      assert.doesNotMatch(script, /gs:\/\/theorem-build-io\//);
    }
    assert.equal(script.includes('--repository-id 123456789 '), privateFixture);
    assert.match(script, new RegExp(`--part ${mode}(?=\\s)`));
    const repo = script.match(/--repo '([^']+)'/)?.[1];
    const stock = script.match(/--stock-cli \.\/([^/]+)\//)?.[1];
    const historical = script.match(/--legacy-cli \.\/([^/]+)\//)?.[1];
    const [line] = script.split('\n').filter(line => line.startsWith('archives='));
    const staged = new Set([...line.matchAll(/'([^']+)'/g)].map(match => match[1]));
    assert.equal(Boolean(repo), mode !== 'update-controls');
    assert.equal(Boolean(stock), mode === 'parity');
    assert.equal(Boolean(historical), mode === 'parity');
    assert.equal(script.includes(' --scenario ./scenario.json'), Boolean(repo));
    assert.equal(script.includes(' --fixture full '), Boolean(repo));
    const release = script.match(/--cli \.\/([^/]+)\//)?.[1];
    assert(release && staged.has(`${release}.tar.gz`), 'job must stage the archive of the CLI it runs');
    for (const input of [repo, stock, historical].filter(Boolean)) {
      assert(staged.has(`${input}.tgz`), `job uses ${input} without staging its archive`);
    }
    assert.equal([...staged].filter(file => file.endsWith('.git.tgz')).length, repo ? 1 : 0);
    const syntax = spawnSync('bash', ['-n'], { input: script, encoding: 'utf8' });
    assert.ifError(syntax.error);
    assert.equal(syntax.status, 0, syntax.stderr);
  }
});

test('synthetic and Legion jobs keep shared routing without staging Agent Infrastructure inputs', () => {
  for (const [target, mode] of [
    ['agent-infra', 'lease-probe'],
    ['agent-infra', 'update-smoke'],
    ['agent-infra', 'update-controls'],
    ['legion', 'update-chain'],
    ['legion', 'parity'],
  ]) {
    const rendered = renderClusterJob(target, mode);
    assert.equal(rendered.status, 0, rendered.stderr);
    const pod = JSON.parse(rendered.stdout).spec.template.spec;
    assert.equal(pod.serviceAccountName, 'fixture-builder');
    const [script] = pod.containers[0].args;
    assert(script.includes(`gcloud storage cp 'gs://theorem-build-io/in/infra/6812-t3-11111111/'"$archive" .`));
    assert(script.includes(`'gs://theorem-build-io/out/infra/6812-t3-11111111/${target}-${mode}/run.log'`));
    assert.doesNotMatch(script, /agent-infra\.(?:git|scenario\.json)|gs:\/\/theorem-codegraph-/);
    if (target === 'legion') {
      assert.match(script, /legion\.git\.tgz/);
    } else {
      assert.match(script, /^archives=\('codegraph-linux-x64.tar.gz' 'harness.tgz'\)$/m);
      assert.doesNotMatch(script, /--fixture full|--repo |--scenario /);
    }
  }
});

test('performance mode refuses to substitute the candidate binary for stock', () => {
  const run = spawnSync(process.execPath, [harness, '--performance', '--cli', '/not-opened'], { encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /UNKNOWN: performance requires --stock-cli/);
});

test('a witnessed timing has to observe nonzero reuse on the measured sync', () => {
  const phase = { phase: 'reference-replay', reused: 8, invalidated: 1, resolved: 3 };
  assert.throws(() => performanceChecks.assertObservedReuse([], 'one-file'), /UNKNOWN: one-file reference replay counters/);
  assert.throws(() => performanceChecks.assertObservedReuse([{ ...phase, reused: 0 }], 'one-file'),
    /one-file: no reference outcomes were reused/);
  assert.deepEqual(performanceChecks.assertObservedReuse([phase], 'one-file'), { reused: 8, invalidated: 1, resolved: 3 });
});

test('group reference outcomes count once against the later first-pass population', () => {
  const phase = { phase: 'reference-replay', reused: 2, invalidated: 1, resolved: 3,
    rawReferencePopulation: 99, referenceBatchPopulation: 100, groupReferencesAdmitted: 95 };
  assert.deepEqual(performanceChecks.assertObservedReuse([phase], 'one-file'), {
    reused: 2, invalidated: 1, resolved: 3, rawReferencePopulation: 99, referenceBatchPopulation: 100,
    groupReferencesAdmitted: 95, reuseFraction: 0.97,
  });
  assert.throws(() => performanceChecks.assertObservedReuse([{ ...phase, referenceBatchPopulation: 99 }], 'one-file'),
    /UNKNOWN: one-file reference replay population does not balance/);
  assert.throws(() => performanceChecks.assertObservedReuse([{ ...phase, groupReferencesAdmitted: undefined }], 'one-file'),
    /UNKNOWN: one-file group reference counters/);
});

test('generation filtering is restricted to c-r9 acceptance and accepts only named generations', () => {
  for (const [args, expected] of [
    [['--sync-generation', 'newest'], /--sync-generation requires --performance without --measure-first/],
    [['--performance', '--stock-cli', '/not-opened', '--measure-first', '--sync-generation', 'old-pinned'],
      /--sync-generation requires --performance without --measure-first/],
    [['--performance', '--stock-cli', '/not-opened', '--sync-generation', 'unknown'],
      /--sync-generation must be newest or old-pinned/],
  ]) {
    const run = spawnSync(process.execPath, [harness, '--cli', '/not-opened', ...args], { encoding: 'utf8' });
    assert.ifError(run.error);
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stderr, expected);
  }
});

test('stock storage sampling does not spin after the WAL shrinks', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'stock-wal-test-'));
  const state = join(scratch, '.codegraph');
  const wal = join(state, 'codegraph.db-wal');
  const trace = join(scratch, 'profile.jsonl');
  const profile = fileURLToPath(new URL('./stock-profile.cjs', import.meta.url));
  try {
    mkdirSync(state);
    writeFileSync(join(state, 'codegraph.db'), '');
    writeFileSync(wal, Buffer.alloc(4096));
    const run = spawnSync(process.execPath, ['--require', profile, '-e', `
      require('node:fs').truncateSync(process.argv[1], 0);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120);
    `, wal], { cwd: scratch, env: { ...process.env, CODEGRAPH_DIR: '.codegraph', CODEGRAPH_TRACE_SHARED_PHASES: trace }, encoding: 'utf8' });
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    const total = readFileSync(trace, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
      .find(row => row.phase === 'stock-total');
    assert.equal(total?.peakWalBytes, 4096, 'the sampler must see the WAL before truncation');
    assert(total.storageSamples > 1, 'the sampler must run again after truncation');
    assert(total.storageSamples <= Math.ceil(total.wallMs / 5) + 2, `sampled ${total.storageSamples} times in ${total.wallMs} ms`);
  } finally {
    rmSync(scratch, { recursive: true });
  }
});

test('rejects a PR whose transplanted files already match the pinned base', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'codegraph-pr-preflight-'));
  const git = (...args) => execFileSync('git', ['-C', scratch,
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8' }).trimEnd();
  try {
    git('init', '-q');
    const commit = (path, contents) => {
      writeFileSync(join(scratch, path), contents);
      git('add', '--', path);
      git('commit', '-qm', path);
      return git('rev-parse', 'HEAD');
    };
    const from = commit('seed.ts', 'export const seed = 0;\n');
    const pullRequests = [];
    let parent = from;
    for (let number = 1; number <= 5; number++) {
      const merge = commit(`file${number}.ts`, `export const value = ${number};\n`);
      pullRequests.push({ number, parent, merge });
      parent = merge;
    }
    const scenario = { pullRequests, highFanIn: 'seed.ts',
      samples: ['changed', 'caller', 'third-file', 'unchanged'].map(role => ({ role, symbol: 'seed', file: 'seed.ts' })) };
    assert.equal(fullScenario(scenario, git, from), scenario);
    assert.throws(() => fullScenario(scenario, git, pullRequests[0].merge),
      /UNKNOWN: pull request 1 has no file content changes at the pinned base/);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

test('sealed full sync requires the exact release archive identity before opening it', () => {
  const args = [harness, '--fixture', 'full', '--performance', '--cli', '/not-opened',
    '--stock-cli', '/not-opened-stock', '--repo', '/not-opened-repo',
    '--from', '1'.repeat(40), '--to', '2'.repeat(40), '--sealed-store', '/not-opened-store'];
  const missing = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.ifError(missing.error);
  assert.equal(missing.status, 2, missing.stderr);
  assert.match(missing.stderr, /UNKNOWN: full sealed store requires --sealed-release-sha/);
});

test('refuses an old sealed generation without a verified newest generation to compare', () => {
  const run = spawnSync(process.execPath, [harness, '--fixture', 'full', '--performance',
    '--sync-generation', 'old-pinned', '--cli', '/not-opened', '--stock-cli', '/not-opened-stock',
    '--repo', '/not-opened-repo', '--from', '1'.repeat(40), '--to', '2'.repeat(40),
    '--sealed-old-store', '/not-opened-old', '--sealed-release-sha', '3'.repeat(64)], { encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /UNKNOWN: old sealed generation requires a verified newest generation/);
});
