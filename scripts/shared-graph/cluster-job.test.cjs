const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { after, before, test } = require('node:test');

const generator = process.env.CLUSTER_JOB_GENERATOR ?? join(__dirname, 'cluster-job.cjs');
const head = 'abcdef01'.repeat(5);
const template = {
  kind: 'Job',
  metadata: {
    namespace: 'builds',
    annotations: { 'theorem.dev/head': head },
    labels: { 'theorem.dev/omp-session': '12345678-0000-0000-0000-000000000000' },
  },
  spec: { template: {
    metadata: { labels: {}, annotations: {} },
    spec: {
      serviceAccountName: 'builds-template',
      serviceAccount: 'builds-template',
      containers: [{ name: 'build', command: ['/bin/bash', '-c'] }],
      volumes: [{ name: 'scratch', ephemeral: { volumeClaimTemplate: { spec: {
        resources: { requests: { storage: '1Gi' } },
      } } } }],
    },
  } },
};
const repository = { id: 123456789, full_name: 'theorem-labs/agent-infra', private: true };
const input = 'gs://theorem-codegraph-source/acceptance/run-1/';
const output = 'gs://theorem-codegraph-bases-test/harness/v1/github.com/theorem-labs/agent-infra/repositories/123456789/run-1/';
const account = 'codegraph-bases-acceptance';
const route = ['--service-account', account, '--input', input, '--output', output];

let fakeBin;
before(() => {
  fakeBin = mkdtempSync(join(tmpdir(), 'codegraph-cluster-job-'));
  writeFileSync(join(fakeBin, 'gh'), `#!/bin/sh
[ "$#" -eq 6 ] && [ "$1" = api ] && [ "$2" = --hostname ] && [ "$3" = github.com ] &&
  [ "$4" = repos/theorem-labs/agent-infra ] && [ "$5" = --jq ] && [ "$6" = '{id,full_name,private}' ] &&
  [ -n "$FIXTURE_REPOSITORY" ] || exit 1
printf '%s\\n' "$FIXTURE_REPOSITORY"
`, { mode: 0o700 });
  for (const tool of ['find', 'gzip', 'tar', 'tee']) {
    symlinkSync(`/bin/${tool}`, join(fakeBin, tool));
  }
  writeFileSync(join(fakeBin, 'gcloud'), `#!/bin/sh
[ "$#" -eq 4 ] && [ "$1" = storage ] && [ "$2" = cp ] || exit 91
case "$3" in
  ./results/run.log)
    printf '%s\\n' "$4" > log-object
    /bin/cp "$3" uploaded.log
    ;;
  -)
    printf '%s\\n' "$4" >> archive-objects
    /bin/cat > /dev/null
    ;;
  *) exit 92 ;;
esac
`, { mode: 0o700 });
});
after(() => rmSync(fakeBin, { recursive: true, force: true }));

function generate(target, mode, args = [], metadata = repository) {
  const result = spawnSync(process.execPath, [generator, target, mode, head, 'a'.repeat(64), '16', ...args], {
    input: JSON.stringify(template),
    encoding: 'utf8',
    env: { PATH: fakeBin, FIXTURE_REPOSITORY: metadata ? JSON.stringify(metadata) : '' },
  });
  assert.ifError(result.error);
  return result;
}

function reject(mode, args, message, metadata = repository) {
  const result = generate('agent-infra', mode, args, metadata);
  assert.equal(result.status, 1, 'unsafe route was accepted');
  assert.equal(result.stdout, '', 'a refused route must emit no Job');
  assert.match(result.stderr, message);
}

function manifest(target, mode, args, metadata) {
  const result = generate(target, mode, args, metadata);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout).spec.template.spec;
}

function artifactUrls(pod) {
  return pod.containers[0].args[0].match(/gs:\/\/[^']+/g);
}

for (const mode of ['graph', 'performance', 'measure-first']) {
  test(`${mode} refuses absent and shared-bucket private routes`, () => {
    reject(mode, [], /requires.*--service-account/);
    for (const index of [0, 2, 4]) {
      reject(mode, [...route.slice(0, index), ...route.slice(index + 2)], /requires.*--service-account/);
    }
    reject(mode, [...route.slice(0, 3), 'gs://theorem-build-io/in/infra/run-1/', ...route.slice(4)], /--input/);
    reject(mode, [...route.slice(0, 5), 'gs://theorem-build-io/out/infra/run-1/'], /--output/);
  });

  test(`${mode} writes the private key contract`, () => {
    const privatePod = manifest('agent-infra', mode, route, repository);
    assert.equal(privatePod.serviceAccountName, account);
    assert.equal(privatePod.serviceAccount, undefined);
    assert.deepEqual(artifactUrls(privatePod), [
      input,
      ...(mode === 'graph' ? [`${input}agent-infra.scenario.json`] : []),
      ...(mode === 'performance' ? [`${input}agent-infra.edits-v1.json`, `${input}agent-infra.old-edits-v1.json`] : []),
      `${output}run.log`, `${output}observations.tgz`,
      ...(mode === 'graph' ? [`${output}phase-snapshots.tgz`] : []),
    ]);
  });

  test(`${mode} keeps Legion on the template account and public paths`, () => {
    const publicPod = manifest('legion', mode, [], null);
    assert.equal(publicPod.serviceAccountName, template.spec.template.spec.serviceAccountName);
    assert.equal(publicPod.serviceAccount, template.spec.template.spec.serviceAccount);
    const publicOutput = `gs://theorem-build-io/out/infra/6812-t2b-abcdef01/legion-${mode}`;
    assert.deepEqual(artifactUrls(publicPod), [
      'gs://theorem-build-io/in/infra/6812-t2b-abcdef01/',
      ...(mode === 'graph' ? ['gs://theorem-build-io/in/infra/6812-t2b-abcdef01/legion.scenario.json'] : []),
      `${publicOutput}/run.log`, `${publicOutput}/observations.tgz`,
      ...(mode === 'graph' ? [`${publicOutput}/phase-snapshots.tgz`] : []),
    ]);
  });
}

test('Legion refuses private route flags', () => {
  const result = generate('legion', 'graph', route, null);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /only for agent-infra/);
});

test('private route requires the exact account, run, and repository-scoped output prefix', () => {
  for (const wrongOutput of [
    output.replace('123456789', '987654321'),
    'gs://theorem-codegraph-bases-test/harness/run-1/',
    output.replace('run-1', 'run-2'),
    output.slice(0, -1),
  ]) {
    reject('graph', [...route.slice(0, 5), wrongOutput], /--output/);
  }
  reject('graph', ['--service-account', 'builds-template', ...route.slice(2)], /--service-account/);
  reject('graph', [...route, '--output', output], /requires.*--service-account/);
  for (const wrongRun of ['../run-1', 'run-1*', "run-1'$(false)", 'run-1\n']) {
    reject('graph', [...route.slice(0, 3), input.replace('run-1', wrongRun), ...route.slice(4)], /--input/);
  }
});

test('private route refuses an unavailable or mismatched GitHub identity', () => {
  reject('graph', route, /GitHub/, null);
  reject('graph', route, /GitHub/, { ...repository, full_name: 'another-owner/agent-infra' });
  reject('graph', route, /GitHub/, { ...repository, private: false });
  reject('graph', route, /GitHub/, { ...repository, id: '123456789' });
});

for (const [target, args, prefix] of [
  ['agent-infra', route, output],
  ['legion', [], 'gs://theorem-build-io/out/infra/6812-t2b-abcdef01/legion-graph/'],
]) {
  test(`harness stream confinement for ${target}`, t => {
    const work = mkdtempSync(join(tmpdir(), 'codegraph-harness-streams-'));
    t.after(() => rmSync(work, { recursive: true, force: true }));
    mkdirSync(join(work, 'results'));
    mkdirSync(join(work, 'codegraph-linux-x64'));
    writeFileSync(join(work, 'codegraph-linux-x64', 'node'), `#!/bin/sh
printf '%s\\n' 'synthetic harness stdout'
printf '%s\\n' 'synthetic harness stderr' >&2
exit 73
`, { mode: 0o700 });

    const build = manifest(target, 'graph', args, repository).containers[0];
    const script = build.args[0];
    const harness = script.indexOf('\nstatus=0\n');
    assert.notEqual(harness, -1, 'missing harness and receipt commands in generated job');
    // Run the emitted harness and receipts with local fixtures in place of the archive setup.
    const command = script.slice(0, script.indexOf('\n') + 1)
      + script.slice(harness + 1).replaceAll('/scratch/results', './results');
    const result = spawnSync(build.command[0], [...build.command.slice(1), command], {
      cwd: work, env: { PATH: fakeBin }, encoding: 'utf8',
    });
    assert.ifError(result.error);
    assert.equal(result.status, 73, result.stderr);
    const log = 'synthetic harness stdout\nsynthetic harness stderr\n';
    assert.equal(readFileSync(join(work, 'uploaded.log'), 'utf8'), log);
    assert.equal(readFileSync(join(work, 'log-object'), 'utf8'), `${prefix}run.log\n`);
    assert.equal(readFileSync(join(work, 'archive-objects'), 'utf8'),
      `${prefix}observations.tgz\n${prefix}phase-snapshots.tgz\n`);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout, `${target === 'legion' ? log : ''}Harness exit: 73\n`);
  });
}
