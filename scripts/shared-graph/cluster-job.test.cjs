const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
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
// Ruling 212: public source holds no Agent Infrastructure commit. The generator reads the pair
// from the JSON file that CODEGRAPH_PRIVATE_PINS names; this file's pair is generated.
const privateRepository = 'github.com/theorem-labs/agent-infra';
const privateFrom = randomBytes(20).toString('hex');
const privateTo = randomBytes(20).toString('hex');
let privatePins;

let fakeBin;
before(() => {
  fakeBin = mkdtempSync(join(tmpdir(), 'codegraph-cluster-job-'));
  writeFileSync(join(fakeBin, 'gh'), `#!/bin/sh
[ "$#" -eq 6 ] && [ "$1" = api ] && [ "$2" = --hostname ] && [ "$3" = github.com ] &&
  [ "$4" = repos/theorem-labs/agent-infra ] && [ "$5" = --jq ] && [ "$6" = '{id,full_name,private}' ] &&
  [ -n "$FIXTURE_REPOSITORY" ] || exit 1
printf '%s\\n' "$FIXTURE_REPOSITORY"
`, { mode: 0o700 });
  for (const tool of ['date', 'find', 'gzip', 'tar', 'tee']) {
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
    tar -tzf - >> archive-members
    ;;
  *) exit 92 ;;
esac
`, { mode: 0o700 });
  privatePins = join(fakeBin, 'private-pins.json');
  writeFileSync(privatePins, JSON.stringify({ [privateRepository]: { from: privateFrom, to: privateTo } }), { mode: 0o600 });
});
after(() => rmSync(fakeBin, { recursive: true, force: true }));

// pins: the file CODEGRAPH_PRIVATE_PINS names; null leaves the variable unset.
function generate(target, mode, args = [], metadata = repository, pins = privatePins) {
  const result = spawnSync(process.execPath, [generator, target, mode, head, 'a'.repeat(64), '16', ...args], {
    input: JSON.stringify(template),
    encoding: 'utf8',
    env: { PATH: fakeBin, FIXTURE_REPOSITORY: metadata ? JSON.stringify(metadata) : '',
      ...(pins === null ? {} : { CODEGRAPH_PRIVATE_PINS: pins }) },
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

function manifest(target, mode, args, metadata, pins = privatePins) {
  const result = generate(target, mode, args, metadata, pins);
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

test('an Agent Infrastructure Job takes its pair from CODEGRAPH_PRIVATE_PINS', () => {
  for (const mode of ['graph', 'performance', 'measure-first']) {
    const script = manifest('agent-infra', mode, route, repository).containers[0].args[0];
    const froms = [...script.matchAll(/--from '([^']*)'/g)].map(match => match[1]);
    const tos = [...script.matchAll(/--to '([^']*)'/g)].map(match => match[1]);
    assert(froms.length > 0 && tos.length > 0, `${mode}: no fixture pair in the Job`);
    assert(froms.every(from => from === privateFrom) && tos.every(to => to === privateTo), `${mode}: the Job does not take the private pair`);
    assert(script.includes(`--fixture full --repo 'agent-infra.git' --from '${privateFrom}' --to '${privateTo}'`), mode);
    assert(script.includes(`'agent-infra' '${privateFrom}' '${privateTo}'`), `${mode}: the Job's first line names another pair`);
  }
});

test('without its private pins an Agent Infrastructure Job is UNKNOWN and Legion is unchanged', () => {
  const refused = (pins, message) => {
    const result = generate('agent-infra', 'graph', route, repository, pins);
    assert.equal(result.status, 1, 'an Agent Infrastructure Job was emitted without its private pins');
    assert.equal(result.stdout, '');
    assert.match(result.stderr, message);
    return result.stderr;
  };
  refused(null, /UNKNOWN: agent-infra pins are a private input; set CODEGRAPH_PRIVATE_PINS/);
  const dir = mkdtempSync(join(tmpdir(), 'codegraph-cluster-job-pins-'));
  try {
    const file = (name, content) => {
      writeFileSync(join(dir, name), content, { mode: 0o600 });
      return join(dir, name);
    };
    refused(join(dir, 'missing.json'), /UNKNOWN: CODEGRAPH_PRIVATE_PINS does not name a readable JSON file/);
    refused(file('other.json', JSON.stringify({ 'github.com/cybermonklabs/legion': { from: privateFrom, to: privateTo } })),
      /UNKNOWN: the file CODEGRAPH_PRIVATE_PINS names holds no 40-hex "from" and "to" for github\.com\/theorem-labs\/agent-infra/);
    const short = privateFrom.slice(0, 39);
    const stderr = refused(file('short.json', JSON.stringify({ [privateRepository]: { from: short, to: privateTo } })), /UNKNOWN: the file/);
    assert(!stderr.includes(short.slice(0, 8)) && !stderr.includes(privateTo.slice(0, 8)), 'the refusal repeats a value');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const script = manifest('legion', 'graph', [], null, null).containers[0].args[0];
  assert(script.includes("--fixture full --repo 'legion.git' --from '629b2dfbb7c3309774e30eceecefb4d4df1e81eb' --to '854c264ee3aa8477c7c4077acd9e76796c06094d'"),
    'Legion keeps its public pair without CODEGRAPH_PRIVATE_PINS');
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

// Per-check Jobs (ruling 166; ruling 184 item 5): one Job per check, public
// Legion only until the private route is live.
const perCheckModes = ['c-r2', 'allocation', 'read-timing', 'seal', 'c-r3'];
const publicInput = 'gs://theorem-build-io/in/infra/6812-t2b-abcdef01/';
// The portable strace the native c-r3 run used: Debian trixie strace 6.13+ds-1
// with its libraries, pinned by object generation, size and SHA-256.
const tracerUri = 'gs://theorem-build-io/in/infra/6812-t2b-c-r3-tracer-1401b6544da5/strace-debian-amd64.tar.gz#1798626334067253';
const tracerSha256 = '6e2422c3a57ef5e6db7f5746b474715f75c9d603296c2ff92c29cbf4a7bb0dda';

function harnessCommands(script) {
  return script.split('\n').filter(line => line.includes('scripts/test-shared-graph.mjs'))
    .map(line => line.slice(line.indexOf('scripts/test-shared-graph.mjs')));
}

for (const mode of perCheckModes) {
  test(`${mode} runs its check alone in one Legion Job with a deadline on the Job and its pod`, () => {
    const result = generate('legion', mode, [], null);
    assert.equal(result.status, 0, result.stderr);
    const job = JSON.parse(result.stdout);
    const pod = job.spec.template.spec;
    assert.equal(pod.serviceAccountName, template.spec.template.spec.serviceAccountName);
    assert.equal(job.metadata.generateName, `infra-6812-t2b-legion-${mode}-`);
    assert(Number.isSafeInteger(job.spec.activeDeadlineSeconds) && job.spec.activeDeadlineSeconds > 0);
    assert.equal(pod.activeDeadlineSeconds, job.spec.activeDeadlineSeconds);
    const script = pod.containers[0].args[0];
    const commands = harnessCommands(script);
    const parts = commands.map(command => /--part (\S+)/.exec(command)?.[1]);
    assert.deepEqual(parts, mode === 'c-r3' ? ['seal', 'init'] : [mode]);
    for (const command of commands) {
      assert.match(command, /--fixture full --repo 'legion\.git' --from '629b2dfbb7c3309774e30eceecefb4d4df1e81eb'/);
    }
    const fromOnly = mode === 'seal' || mode === 'c-r3';
    for (const command of commands) assert.equal(command.includes('--to '), !fromOnly, command);
    assert.equal(commands.some(command => command.includes('--stock-cli')), mode === 'c-r2');
    assert.equal(commands.every(command => command.includes('--scenario ./scenario.json')), !fromOnly);
    if (mode === 'c-r3') {
      assert.match(commands[0], /--seal-output \/scratch\/work\/sealed-store --sealed-release-sha a{64}/);
      assert.match(commands[1], /--sealed-store \/scratch\/work\/sealed-store --sealed-release-sha a{64} --strace \/scratch\/work\/tracer\/bin\/strace --init-deadline "\$\(\( c_r3_end - \$\(date \+%s\) \)\)"(?:\s|;|$)/);
      assert.doesNotMatch(script, /cgroup/);
    }
    assert.equal(script.includes('strace-debian-amd64.tar.gz'), mode === 'c-r3', 'only the c-r3 Job installs the mapping tracer');
    const output = `gs://theorem-build-io/out/infra/6812-t2b-abcdef01/legion-${mode}`;
    assert.deepEqual(artifactUrls(pod), [
      publicInput,
      ...(mode === 'c-r3' ? [tracerUri] : []),
      ...(fromOnly ? [] : [`${publicInput}legion.scenario.json`]),
      `${output}/run.log`, `${output}/observations.tgz`,
      ...(mode === 'c-r2' ? [`${output}/phase-snapshots.tgz`] : []),
    ]);
    const archives = /archives=\(([^)]*)\)/.exec(script)[1];
    assert.equal(archives.includes('stock-1.6.7.tgz'), mode === 'c-r2');
    assert(!archives.includes('stock-1.6.4.tgz'));
  });

  test(`${mode} refuses Agent Infrastructure until the private route is live`, () => {
    const result = generate('agent-infra', mode, route, repository);
    assert.equal(result.status, 1, 'a private per-check Job was emitted');
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /per-check modes run the public Legion target only/);
  });
}

test('the per-check Jobs keep each check on its own measured deadline', () => {
  const deadlines = Object.fromEntries(perCheckModes.map(mode => [mode,
    JSON.parse(generate('legion', mode, [], null).stdout).spec.activeDeadlineSeconds]));
  // c-r1 ran 15,647 s and c-r6 8,966 s at bae8a709; each deadline must exceed its measured run.
  assert(deadlines.allocation > 15_647, JSON.stringify(deadlines));
  assert(deadlines['read-timing'] > 8_966, JSON.stringify(deadlines));
  // c-r3 builds a cold base (6,553 s in Job b70530d1) and then measures its inits;
  // the sealed init took 2,964 s unmetered and more than 1,800 s metered. The
  // init part gets the time left until the Job's deadline less a margin for
  // pod start, setup and the upload, so it must keep three times that init.
  const script = JSON.parse(generate('legion', 'c-r3', [], null).stdout).spec.template.spec.containers[0].args[0];
  const budget = Number(/c_r3_end=\$\(\( \$\(date \+%s\) \+ (\d+) \)\)/.exec(script)?.[1]);
  assert(budget <= deadlines['c-r3'] - 1_800, `c-r3 budget ${budget} of ${deadlines['c-r3']} s`);
  assert(budget - 6_553 >= 3 * 2_964, `c-r3 budget ${budget} of ${deadlines['c-r3']} s`);
  for (const mode of ['graph', 'performance', 'measure-first']) {
    assert.equal(JSON.parse(generate('legion', mode, [], null).stdout).spec.activeDeadlineSeconds, undefined,
      `${mode} keeps the template's deadline`);
  }
});

for (const mode of perCheckModes) {
  test(`harness stream confinement for the ${mode} Job`, t => {
    const work = mkdtempSync(join(tmpdir(), 'codegraph-percheck-streams-'));
    t.after(() => rmSync(work, { recursive: true, force: true }));
    mkdirSync(join(work, 'results'));
    mkdirSync(join(work, 'codegraph-linux-x64'));
    writeFileSync(join(work, 'codegraph-linux-x64', 'node'), `#!/bin/sh
case "$*" in
  *'--part seal'*) printf '%s\\n' 'seal stdout'; printf '%s\\n' 'seal stderr' >&2; exit "\${SEAL_EXIT:-0}" ;;
  *'--part init'*'--init-deadline '[1-9]*) ;;
  *'--part init'*) printf '%s\\n' "no positive --init-deadline: $*" >&2; exit 64 ;;
esac
/bin/mkdir -p ./results/codegraph-shared-x/c-r3-meter && printf 'trace\\n' > ./results/codegraph-shared-x/c-r3-meter/sealed-unchanged.strace
printf '%s\\n' 'part stdout'
printf '%s\\n' 'part stderr' >&2
exit 73
`, { mode: 0o700 });
    const build = manifest('legion', mode, [], null).containers[0];
    const script = build.args[0];
    const harness = script.indexOf('\nstatus=0\n');
    assert.notEqual(harness, -1, 'missing harness and receipt commands in generated job');
    const command = script.slice(0, script.indexOf('\n') + 1)
      + script.slice(harness + 1).replaceAll('/scratch/results', './results');
    const prefix = `gs://theorem-build-io/out/infra/6812-t2b-abcdef01/legion-${mode}/`;
    const archives = `${prefix}observations.tgz\n${mode === 'c-r2' ? `${prefix}phase-snapshots.tgz\n` : ''}`;
    const run = (env = {}) => {
      for (const file of ['uploaded.log', 'log-object', 'archive-objects', 'archive-members']) rmSync(join(work, file), { force: true });
      const result = spawnSync(build.command[0], [...build.command.slice(1), command], {
        cwd: work, env: { PATH: fakeBin, ...env }, encoding: 'utf8',
      });
      assert.ifError(result.error);
      return result;
    };
    const seal = mode === 'seal';
    const result = run();
    const log = mode === 'c-r3' ? 'seal stdout\nseal stderr\npart stdout\npart stderr\n'
      : seal ? 'seal stdout\nseal stderr\n' : 'part stdout\npart stderr\n';
    assert.equal(result.status, seal ? 0 : 73, result.stderr);
    assert.equal(readFileSync(join(work, 'uploaded.log'), 'utf8'), log);
    assert.equal(readFileSync(join(work, 'log-object'), 'utf8'), `${prefix}run.log\n`);
    assert.equal(readFileSync(join(work, 'archive-objects'), 'utf8'), archives);
    assert.equal(result.stdout, `${log}Harness exit: ${seal ? 0 : 73}\n`);
    // The meter's syscall traces explain its UNKNOWN results: they leave with the observations.
    assert.equal(readFileSync(join(work, 'archive-members'), 'utf8').split('\n').includes('./results/codegraph-shared-x/c-r3-meter/sealed-unchanged.strace'),
      !seal, readFileSync(join(work, 'archive-members'), 'utf8'));
    if (mode === 'c-r3') {
      // A failed seal leaves no verified store: init must not run on it.
      const failed = run({ SEAL_EXIT: '5' });
      assert.equal(failed.status, 5, failed.stderr);
      assert.equal(readFileSync(join(work, 'uploaded.log'), 'utf8'), 'seal stdout\nseal stderr\n');
    }
  });
}

test('the c-r3 Job installs only the pinned strace archive, before any harness command', t => {
  const script = manifest('legion', 'c-r3', [], null).containers[0].args[0];
  const start = script.indexOf('# c-r3 mapping tracer');
  const end = script.indexOf('\nstatus=0\n');
  assert(start > 0 && start < end, 'the tracer must be installed before the harness runs');
  const block = script.slice(start, end + 1);
  assert(block.includes(`gcloud storage cp '${tracerUri}' ./strace-debian-amd64.tar.gz`), block);
  assert(block.includes(`printf '%s  %s\\n' '${tracerSha256}' strace-debian-amd64.tar.gz | sha256sum -c -`), block);
  const work = mkdtempSync(join(tmpdir(), 'codegraph-c-r3-tracer-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const bin = join(work, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gcloud'), `#!/bin/sh
[ "$#" -eq 4 ] && [ "$1" = storage ] && [ "$2" = cp ] || exit 91
exec /bin/cp "$TRACER_FIXTURE" "$4"
`, { mode: 0o700 });
  const install = (fixture) => {
    const dir = mkdtempSync(join(work, 'job-'));
    const result = spawnSync('/bin/bash', ['-c', `set -euo pipefail\n${block}`], {
      cwd: dir, env: { PATH: `${bin}:${process.env.PATH}`, TRACER_FIXTURE: fixture }, encoding: 'utf8',
    });
    assert.ifError(result.error);
    return { ...result, dir };
  };
  // A tampered archive stops the Job before it extracts anything.
  const tampered = join(work, 'tampered.tar.gz');
  spawnSync('tar', ['-czf', tampered, '-C', work, 'bin']);
  const refused = install(tampered);
  assert.notEqual(refused.status, 0, refused.stdout);
  assert.match(refused.stderr, /FAILED|did NOT match/);
  assert(!existsSync(join(refused.dir, 'tracer')), 'a tampered tracer was extracted');
  const pinned = process.env.C_R3_TRACER_ARCHIVE;
  if (!pinned) {
    t.diagnostic('C_R3_TRACER_ARCHIVE is not set: the pinned archive itself was not installed in this run');
    return;
  }
  const installed = install(pinned);
  assert.equal(installed.status, 0, installed.stderr);
  assert.match(installed.stdout, /strace -- version 6\.13/);
});

// The observation archive takes the harness's observation files, not the private
// scratch the run keeps beside them ("Private scratch retained at ..."): the
// target's checkout, its source clone, the stores with their bases and manifests.
// For Agent Infrastructure that scratch is plaintext private source (rulings 102, 145).
// Each observation name below is one that a harness writer puts in the run's scratch:
const observations = [
  'run.log', // cluster-job.cjs tees the harness output here
  'codegraph-shared-x/shared.parse', // run.mjs index(): `${label}.parse` parser trace
  'codegraph-shared-x/sealed-thirty.parse', // acceptance.mjs checkInitWithSealedBase, through index()
  'codegraph-shared-x/c-r2-stages.json', // stages.mjs stageLedger: `${part}-stages.json`
  'codegraph-shared-x/parity-differences.json', // run.mjs
  'codegraph-shared-x/unchanged-control.json', // acceptance.mjs parse control result
  'codegraph-shared-x/unchanged-control.stderr', // acceptance.mjs
  'codegraph-shared-x/stock-diagnostic.stdout', // run.mjs stock A->B sync
  'codegraph-shared-x/seal-base-build.stderr', // run.mjs buildBase captureTrace
  'codegraph-shared-x/shared-newest.phases.jsonl', // performance.mjs `${label}.phases.jsonl`
  'codegraph-shared-x/shared-newest.io', // performance.mjs `${label}.io`
  'codegraph-shared-x/r6-timing.trials.jsonl', // test-shared-graph.mjs timeReads
  'codegraph-shared-x/r6-timing.result.json', // test-shared-graph.mjs timeReads
  'codegraph-shared-x/c-r3-meter/sealed-unchanged.strace', // write-meter.mjs `${label}.strace`
  'codegraph-shared-x/c-r3-meter/sealed-unchanged.process-io.json', // write-meter.mjs receipt
  'codegraph-shared-x/c-r3-meter/instrument.stdout', // write-meter.mjs qualification
];
// Repository content the same scratch holds, in the places run.mjs and the
// fixture put it: the checkout, the source clone, a store's base and source.
const privateFiles = [
  'codegraph-shared-x/checkout/package.json',
  'codegraph-shared-x/checkout/config/settings.jsonl',
  'codegraph-shared-x/checkout/.codegraph-shared/overlay.json',
  'codegraph-shared-x/source/tsconfig.json',
  'codegraph-shared-x/store-newest/a/source/data.jsonl',
  'codegraph-shared-x/store-newest/github.com/theorem-labs/agent-infra/bases/0000/manifest.json',
  'codegraph-shared-x/public-controls/src/fixture.json',
  'codegraph-shared-x/home-builder/.config/codegraph/shared.json',
];

for (const [target, args] of [['agent-infra', route], ['legion', []]]) {
  test(`the ${target} observation archive keeps observations and no private scratch`, t => {
    const work = mkdtempSync(join(tmpdir(), 'codegraph-observations-'));
    t.after(() => rmSync(work, { recursive: true, force: true }));
    mkdirSync(join(work, 'codegraph-linux-x64'));
    writeFileSync(join(work, 'codegraph-linux-x64', 'node'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    for (const file of [...observations, ...privateFiles]) {
      mkdirSync(join(work, 'results', file, '..'), { recursive: true });
      writeFileSync(join(work, 'results', file), `${file}\n`);
    }
    const build = manifest(target, 'performance', args, repository).containers[0];
    const script = build.args[0];
    const harness = script.indexOf('\nstatus=0\n');
    assert.notEqual(harness, -1, 'missing harness and receipt commands in generated job');
    const command = script.slice(0, script.indexOf('\n') + 1)
      + script.slice(harness + 1).replaceAll('/scratch/results', './results');
    const result = spawnSync(build.command[0], [...build.command.slice(1), command], {
      cwd: work, env: { PATH: fakeBin }, encoding: 'utf8',
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(work, 'archive-objects'), 'utf8').trim().split('\n').length, 1, 'one observation archive');
    const members = readFileSync(join(work, 'archive-members'), 'utf8').split('\n').filter(Boolean)
      .map(member => member.replace(/^\.\/results\//, ''));
    const leaked = privateFiles.filter(file => members.includes(file));
    assert.deepEqual(leaked, [], `private scratch in the observation archive: ${leaked.join(', ')}`);
    const lost = observations.filter(file => file !== 'run.log' && !members.includes(file));
    assert.deepEqual(lost, [], `observation files missing from the archive: ${lost.join(', ')}`);
  });
}

// The cases Job (ruling 136 (a) and (e)): run.mjs --part cases on the case list
// staged as `${target}.cases.json`, with paired stock, on public Legion only until
// the private route carries the case list.
const casesOutput = 'gs://theorem-build-io/out/infra/6812-t2b-abcdef01/legion-cases';

test('cases runs the staged case list in one Legion Job with paired stock and a deadline on the Job and its pod', () => {
  const result = generate('legion', 'cases', [], null);
  assert.equal(result.status, 0, result.stderr);
  const job = JSON.parse(result.stdout);
  const pod = job.spec.template.spec;
  assert.equal(job.metadata.generateName, 'infra-6812-t2b-legion-cases-');
  assert.equal(pod.serviceAccountName, template.spec.template.spec.serviceAccountName);
  // Longest Legion runs measured at 1deeeba5 (jobs-report.md sections 2 and 4): a
  // base build 8,232.4 s; a shared init from a fresh base 29.4 s; shared syncs up
  // to 2,123.0 s and stock syncs up to 239.6 s; a fresh init 351.2 s. One case runs
  // a base build, a shared init, a stock init (taken as a base build), 5 timed
  // pairs, 2 companion syncs and a fresh init: 8,232.4 * 2 + 29.4 + 5 * (2,123.0
  // + 239.6) + 2 * 2,123.0 + 351.2 = 32,904.4 s before copies and comparisons.
  assert(job.spec.activeDeadlineSeconds > 32_904.4, String(job.spec.activeDeadlineSeconds));
  assert.equal(pod.activeDeadlineSeconds, job.spec.activeDeadlineSeconds);
  const script = pod.containers[0].args[0];
  const commands = harnessCommands(script);
  assert.equal(commands.length, 1, script);
  const [command] = commands;
  assert.match(command, /--part cases(?:\s|$)/);
  assert.match(command, /--repo 'legion\.git'(?:\s|$)/);
  assert.match(command, /--cases \.\/cases\.json(?:\s|$)/);
  assert.match(command, /--stock-cli \.\/stock-1\.6\.7\/bin\/codegraph(?:\s|$)/);
  for (const option of ['--fixture', '--from', '--to', '--scenario', '--performance', '--edit-sample']) {
    assert(!command.includes(option), `${option} does not apply to cases: ${command}`);
  }
  const archives = /archives=\(([^)]*)\)/.exec(script)[1];
  assert(archives.includes('stock-1.6.7.tgz'), archives);
  assert(!archives.includes('stock-1.6.4.tgz'), archives);
  // The case list is the one input beside the archives, copied before the harness runs.
  const copy = `gcloud storage cp '${publicInput}legion.cases.json' ./cases.json`;
  assert(script.includes(copy), script);
  assert(script.indexOf(copy) < script.indexOf('\nstatus=0\n'), 'the case list must be in place before the harness runs');
  assert.deepEqual(artifactUrls(pod), [
    publicInput, `${publicInput}legion.cases.json`, `${casesOutput}/run.log`, `${casesOutput}/observations.tgz`,
  ]);
});

test('cases refuses Agent Infrastructure until the private route carries its case list', () => {
  const result = generate('agent-infra', 'cases', route, repository);
  assert.equal(result.status, 1, 'a private cases Job was emitted');
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /public Legion target only/);
});

// What a collector of the cases Job reads: `cases.json` at the top of the part's
// scratch and each case record that summary names in `cases[].file`. The part
// keeps each case's checkout, store, seeds, phase snapshots, traces and command
// streams in `case-<n>/`, which must stay out of the archive.
test('the cases observation archive keeps the summary and every case record it names, and no case folder', t => {
  const work = mkdtempSync(join(tmpdir(), 'codegraph-cases-observations-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  mkdirSync(join(work, 'results'));
  mkdirSync(join(work, 'codegraph-linux-x64'));
  writeFileSync(join(work, 'codegraph-linux-x64', 'node'), `#!/bin/sh
case "$*" in *'--part cases'*) ;; *) exit 64 ;; esac
dir=./results/codegraph-shared-x
/bin/mkdir -p "$dir/case-1/checkout/src" "$dir/case-1/cli" "$dir/case-1/shared-phases" "$dir/case-1/store/a/bases/0" "$dir/case-2"
printf '%s\\n' '{"state":"FAIL","cases":[{"index":1,"file":"case-1.json"},{"index":2,"file":"case-2.json"}]}' > "$dir/cases.json"
for n in 1 2; do printf '{"index":%s}\\n' "$n" > "$dir/case-$n.json"; done
for file in checkout/src/private.ts checkout/package.json cli/0-fresh.stdout cli/0-shared.stderr shared-phases/0-raw.db \\
  store/a/bases/0/manifest.json replay-work.jsonl phases.jsonl traced-sync.stderr base-build.stderr; do
  printf 'private\\n' > "$dir/case-1/$file"
done
printf 'private\\n' > "$dir/case-2/traced-sync.stderr"
printf '%s\\n' 'Cases verdict: FAIL'
exit 1
`, { mode: 0o700 });
  const build = manifest('legion', 'cases', [], null).containers[0];
  const script = build.args[0];
  const harness = script.indexOf('\nstatus=0\n');
  assert.notEqual(harness, -1, 'missing harness and receipt commands in generated job');
  const command = script.slice(0, script.indexOf('\n') + 1)
    + script.slice(harness + 1).replaceAll('/scratch/results', './results');
  const result = spawnSync(build.command[0], [...build.command.slice(1), command], {
    cwd: work, env: { PATH: fakeBin }, encoding: 'utf8',
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(readFileSync(join(work, 'uploaded.log'), 'utf8'), 'Cases verdict: FAIL\n');
  assert.equal(readFileSync(join(work, 'log-object'), 'utf8'), `${casesOutput}/run.log\n`);
  assert.equal(readFileSync(join(work, 'archive-objects'), 'utf8'), `${casesOutput}/observations.tgz\n`);
  const members = readFileSync(join(work, 'archive-members'), 'utf8').split('\n').filter(Boolean)
    .map(member => member.replace(/^\.\/results\/codegraph-shared-x\//, ''));
  const summary = JSON.parse(readFileSync(join(work, 'results', 'codegraph-shared-x', 'cases.json'), 'utf8'));
  const read = ['cases.json', ...summary.cases.map(({ file }) => file)];
  assert.equal(read.length, 3);
  const lost = read.filter(file => !members.includes(file));
  assert.deepEqual(lost, [], `files a collector reads are missing from the archive: ${lost.join(', ')}`);
  const leaked = members.filter(member => /^case-\d+\//.test(member));
  assert.deepEqual(leaked, [], `case folders in the observation archive: ${leaked.join(', ')}`);
});
