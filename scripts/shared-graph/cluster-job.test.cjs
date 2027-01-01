const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { createHash, randomBytes, randomUUID, X509Certificate } = require('node:crypto');
const {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { after, before, describe, test } = require('node:test');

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
// The harness prefix of the key contract (plan, Shared contracts > Object names and schemas).
const contractExampleKey = 'harness/v1/github.com/theorem-labs/agent-infra/repositories/123456789/run-1/';
const output = `gs://theorem-codegraph-bases-test/${contractExampleKey}`;
const account = 'codegraph-bases-acceptance';
const keys = mkdtempSync(join(tmpdir(), 'codegraph-cluster-job-keys-'));
const collectorKey = join(keys, 'collector.key');
const collectorCert = join(keys, 'collector.pem');
const route = ['--service-account', account, '--input', input, '--output', output, '--collector-cert', collectorCert];
const rehearsalFrom = '426559e24e288768a811ee8c1916aac41a19028b';
const rehearsalInput = 'gs://theorem-build-io/in/infra/rehearsal-1/';
const rehearsalOutput = 'gs://theorem-build-io/out/infra/rehearsal-1/';
const rehearsal = ['--rehearsal', '--input', rehearsalInput, '--output', rehearsalOutput,
  '--collector-cert', collectorCert, '--rehearsal-from', rehearsalFrom];
// Lead decision D8 (2027-01-01): the rehearsal passes its canary commit through the same private pins path as
// agent-infra, in a pins file keyed by its repository with "from" = "to" = --rehearsal-from, and the only origin it
// admits is https://github.com/sjawhar/codegraph.git.
const rehearsalRepository = 'github.com/sjawhar/codegraph';
const rehearsalOrigin = 'https://github.com/sjawhar/codegraph.git';
// Near misses the harness would normalize to the same repository key, which D8 does not admit.
const nearMissOrigins = { 'no-dot-git': 'https://github.com/sjawhar/codegraph', ssh: 'git@github.com:sjawhar/codegraph.git' };
const rehearsalPinsJson = `${JSON.stringify({ [rehearsalRepository]: { from: rehearsalFrom, to: rehearsalFrom } }, null, 2)}\n`;
// id-smime-ct-authEnvelopedData, as the contract gives its DER bytes.
const authEnvelopedOid = Buffer.from('060b2a864886f70d0109100117', 'hex');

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
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:3072', '-noenc', '-days', '2',
    '-subj', '/CN=collector-run-1', '-keyout', collectorKey, '-out', collectorCert], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
});
after(() => {
  rmSync(fakeBin, { recursive: true, force: true });
  rmSync(keys, { recursive: true, force: true });
});

function generate(target, mode, args = [], metadata = repository, sha = 'a'.repeat(64), job = template) {
  const result = spawnSync(process.execPath, [generator, target, mode, head, sha, '16', ...args], {
    input: JSON.stringify(job),
    encoding: 'utf8',
    env: { PATH: fakeBin, FIXTURE_REPOSITORY: metadata ? JSON.stringify(metadata) : '' },
  });
  assert.ifError(result.error);
  return result;
}

function refuse(target, mode, args, message, metadata = repository) {
  const result = generate(target, mode, args, metadata);
  assert.equal(result.status, 1, 'unsafe route was accepted');
  assert.equal(result.stdout, '', 'a refused route must emit no Job');
  assert.match(result.stderr, message);
}

function reject(mode, args, message, metadata = repository) {
  refuse('agent-infra', mode, args, message, metadata);
}

function emitted(target, mode, args, metadata, sha) {
  const result = generate(target, mode, args, metadata, sha);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function manifest(target, mode, args, metadata) {
  return emitted(target, mode, args, metadata).spec.template.spec;
}

function artifactUrls(pod) {
  return pod.containers[0].args[0].match(/gs:\/\/[^']+/g);
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

// ContentInfo: a DER SEQUENCE whose first element is the AuthEnvelopedData OID.
function authEnveloped(der) {
  if (der.length < 20 || der[0] !== 0x30) return false;
  let offset = 2;
  if (der[1] & 0x80) {
    const count = der[1] & 0x7f;
    if (count < 1 || count > 4) return false;
    offset += count;
  }
  return der.subarray(offset, offset + authEnvelopedOid.length).equals(authEnvelopedOid);
}

test('harnessPrefix builds the contract example key byte for byte', () => {
  const { harnessPrefix } = require(generator);
  assert.equal(harnessPrefix({
    host: 'github.com', owner: 'theorem-labs', name: 'agent-infra', repositoryId: 123456789, run: 'run-1',
  }), contractExampleKey);
});

test('harnessPrefix refuses an ID, run or repository name that is not the contract shape', () => {
  const { harnessPrefix } = require(generator);
  const good = { host: 'github.com', owner: 'theorem-labs', name: 'agent-infra', repositoryId: 123456789, run: 'run-1' };
  for (const repositoryId of ['123456789', 0, -1, 1.5, 2 ** 53, null, undefined]) {
    assert.throws(() => harnessPrefix({ ...good, repositoryId }), undefined, `repositoryId ${repositoryId}`);
  }
  for (const run of ['', 'Run-1', '-run', 'run/1', '../run', 'run-1/', 'run 1', 'a'.repeat(64), undefined]) {
    assert.throws(() => harnessPrefix({ ...good, run }), undefined, `run ${run}`);
  }
  for (const host of ['', 'github', 'github.com/', 'GitHub.com', undefined]) {
    assert.throws(() => harnessPrefix({ ...good, host }), undefined, `host ${host}`);
  }
  for (const field of ['owner', 'name']) {
    for (const value of ['', '.', '..', 'a/b', 'theorem labs', undefined]) {
      assert.throws(() => harnessPrefix({ ...good, [field]: value }), undefined, `${field} ${value}`);
    }
  }
});

test('requiring cluster-job.cjs only exports harnessPrefix: no Job, no stdin read', () => {
  const probe = `const m = require(process.argv[1]);
const rest = require('node:fs').readFileSync(0, 'utf8');
process.stdout.write(JSON.stringify({ exports: Object.keys(m), harnessPrefix: typeof m.harnessPrefix, stdin: rest.length }));`;
  const stdin = JSON.stringify(template);
  const result = spawnSync(process.execPath, ['-e', probe, generator, 'legion', 'graph', head, 'a'.repeat(64), '16'], {
    input: stdin, encoding: 'utf8', env: { PATH: fakeBin },
  });
  assert.equal(result.stderr, '');
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), { exports: ['harnessPrefix'], harnessPrefix: 'function', stdin: stdin.length });
});

// Base Job modes (graph, performance, measure-first) and per-check modes (ruling 166; ruling 184 item 5).
const perCheckModes = ['c-r2', 'allocation', 'read-timing', 'seal', 'c-r3'];
const allModes = ['graph', 'performance', 'measure-first', ...perCheckModes];
// Every mode the generator emits a Legion Job for: the modes above and the harness's cases Job.
const legionModes = [...allModes, 'cases'];

// sha256 of the Job that the harness head fb8b64dabf6eef93318f6afb912777fa0e2c2de2 (the harness merged into the
// private route) emits for Legion with `generate('legion', mode, [], null)` on `template`: the Legion path must not change.
const legionJobDigestsAtBase = {
  graph: 'e6931adb8c409d99078fcb85e1f8910fdde208089508dd8c81cf1dcf7a3d115f',
  performance: '9661fbf09b379d60081f7c954265c0cab92898573120f10c5bdbf59fd871b4dc',
  'measure-first': '454a713c30829c182b6ca3fb255f4209ac6aea34ac02d928d99d9a479e468255',
  'c-r2': '8913504b51fc3660855983dc6285dab7271ea353570caf54e486906e834770aa',
  allocation: '46046a854532c788666066f8b0513070c9afdd2855b4a06eb54135aebfaf47f0',
  'read-timing': '1b52663f16f4ff1bb0ef84a48d7e138e02ce11426ea15a71a104eb28c63e8304',
  seal: 'e8e71535e40423e601ce4b2f454a5972185a943074b19d16cbebda9efd255e91',
  'c-r3': '1c9345431044842021299a275a75ea8d86557899437d07f8f248c64ee649e830',
  cases: '9a5f54d387cf79ffd50ad7dde0c02f3dd43fcb4cebb82fb2e824e272dd034f00',
};

test('every Legion Job is byte-identical to the one the base generator emits', () => {
  const digests = Object.fromEntries(legionModes.map(mode => {
    const result = generate('legion', mode, [], null);
    assert.equal(result.status, 0, result.stderr);
    return [mode, sha256(result.stdout)];
  }));
  assert.deepEqual(digests, legionJobDigestsAtBase);
});

for (const mode of ['graph', 'performance', 'measure-first']) {
  test(`${mode} refuses absent and shared-bucket private routes`, () => {
    reject(mode, [], /requires.*--service-account/);
    for (const index of [0, 2, 4, 6]) {
      reject(mode, [...route.slice(0, index), ...route.slice(index + 2)], /requires.*--service-account/);
    }
    reject(mode, [...route.slice(0, 3), 'gs://theorem-build-io/in/infra/run-1/', ...route.slice(4)], /--input/);
    reject(mode, [...route.slice(0, 5), 'gs://theorem-build-io/out/infra/run-1/', ...route.slice(6)], /--output/);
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

// abd4a77e's test, adapted to the envelope (61123928): the Job holds no pair. The pod exports
// CODEGRAPH_PRIVATE_PINS to its decrypted pins file, and every command takes the pair from route_from and route_to.
test('an Agent Infrastructure Job takes its pair from CODEGRAPH_PRIVATE_PINS', () => {
  for (const mode of ['graph', 'performance', 'measure-first']) {
    const script = manifest('agent-infra', mode, route, repository).containers[0].args[0];
    const froms = [...script.matchAll(/--from (\S+)/g)].map(match => match[1]);
    const tos = [...script.matchAll(/--to (\S+)/g)].map(match => match[1]);
    assert(froms.length > 0 && tos.length > 0, `${mode}: no fixture pair in the Job`);
    assert(froms.every(from => from === '"$route_from"') && tos.every(to => to === '"$route_to"'),
      `${mode}: the Job does not take the pins file's pair`);
    assert(script.includes(`--fixture full --repo 'agent-infra.git' --from "$route_from" --to "$route_to"`), mode);
    const exported = [...script.matchAll(/^ *export CODEGRAPH_PRIVATE_PINS=(.*)$/gm)].map(match => match[1]);
    assert.deepEqual(exported, ["'/scratch/private/inputs/agent-infra.pins.json'"], `${mode}: CODEGRAPH_PRIVATE_PINS`);
    assert(script.indexOf('export CODEGRAPH_PRIVATE_PINS=') < script.indexOf('scripts/test-shared-graph.mjs'),
      `${mode}: CODEGRAPH_PRIVATE_PINS is set after the harness command`);
    assert(script.includes(`'agent-infra' 'agent-infra.pins.json'`), `${mode}: the Job's first line names another pair`);
  }
});

test('private route requires the exact account, run, and repository-scoped output prefix', () => {
  for (const wrongOutput of [
    output.replace('123456789', '987654321'),
    'gs://theorem-codegraph-bases-test/harness/run-1/',
    'gs://theorem-codegraph-bases-test/harness/v1/github.com/theorem-labs/agent-infra/run-1/',
    output.replace('run-1', 'run-2'),
    output.slice(0, -1),
    output.replace('theorem-codegraph-bases-test', 'theorem-build-io'),
  ]) {
    reject('graph', [...route.slice(0, 5), wrongOutput, ...route.slice(6)], /--output/);
  }
  reject('graph', ['--service-account', 'builds-template', ...route.slice(2)], /--service-account/);
  reject('graph', [...route, '--output', output], /requires.*--service-account/);
  for (const wrongRun of ['../run-1', 'run-1*', "run-1'$(false)", 'run-1\n', 'r'.repeat(64)]) {
    reject('graph', [...route.slice(0, 3), input.replace('run-1', wrongRun), ...route.slice(4)], /--input/);
  }
});

test('private route refuses an unavailable or mismatched GitHub identity', () => {
  reject('graph', route, /GitHub/, null);
  reject('graph', route, /GitHub/, { ...repository, full_name: 'another-owner/agent-infra' });
  reject('graph', route, /GitHub/, { ...repository, private: false });
  reject('graph', route, /GitHub/, { ...repository, id: '123456789' });
});

test('private route refuses a collector file that is a key or not one certificate', t => {
  const dir = mkdtempSync(join(tmpdir(), 'codegraph-collector-files-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pem = readFileSync(collectorCert, 'utf8');
  // Control: the collector's own certificate is accepted, so each refusal below is about the file's content.
  assert.equal(generate('agent-infra', 'graph', route).status, 0);
  const key = readFileSync(collectorKey, 'utf8');
  const cases = {
    'key-only.pem': key,
    'cert-and-key.pem': pem + key,
    'key-and-cert.pem': key + pem,
    'rsa-key.pem': pem + key.replaceAll('PRIVATE KEY', 'RSA PRIVATE KEY'),
  };
  const notCertificates = {
    'two-certs.pem': pem + pem,
    'not-pem.txt': 'collector certificate\n',
    'request.pem': pem.replaceAll('CERTIFICATE', 'CERTIFICATE REQUEST'),
    'empty.pem': '',
    'garbled.pem': pem.replace(/\n[A-Za-z0-9+/]{20}/, '\n!!!!!!!!!!!!!!!!!!!!'),
  };
  for (const [name, content] of Object.entries(cases)) {
    writeFileSync(join(dir, name), content);
    reject('graph', [...route.slice(0, 7), join(dir, name)], /--collector-cert holds a private key/);
  }
  for (const [name, content] of Object.entries(notCertificates)) {
    writeFileSync(join(dir, name), content);
    reject('graph', [...route.slice(0, 7), join(dir, name)], /--collector-cert must hold exactly one PEM certificate/);
  }
  reject('graph', [...route.slice(0, 7), join(dir, 'absent.pem')], /--collector-cert must/);
});

test('private route refuses the rehearsal flags and the leak control with no Job emitted', () => {
  reject('graph', [...route, '--control', 'leak-stdout'], /leak-stdout.*rehearsal/);
  reject('c-r3', [...route, '--control', 'leak-stdout'], /leak-stdout.*rehearsal/);
  reject('graph', [...route, '--rehearsal'], /rehearsal/);
  reject('graph', [...route, '--rehearsal-from', rehearsalFrom], /rehearsal/);
});

// The portable strace the native c-r3 run used: Debian trixie strace 6.13+ds-1
// with its libraries, pinned by object generation, size and SHA-256.
const tracerUri = 'gs://theorem-build-io/in/infra/6812-t2b-c-r3-tracer-1401b6544da5/strace-debian-amd64.tar.gz#1798626334067253';
const tracerSha256 = '6e2422c3a57ef5e6db7f5746b474715f75c9d603296c2ff92c29cbf4a7bb0dda';

test('private route refuses a template that already sets the route environment', () => {
  const job = structuredClone(template);
  job.spec.template.spec.containers[0].env = [{ name: 'POD_UID', value: '00000000-0000-0000-0000-000000000000' }];
  const result = generate('agent-infra', 'graph', route, repository, 'a'.repeat(64), job);
  assert.equal(result.status, 1, 'a template POD_UID was accepted');
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /POD_UID/);
});

function harnessCommands(script) {
  return script.split('\n').filter(line => line.includes('scripts/test-shared-graph.mjs'))
    .map(line => line.slice(line.indexOf('scripts/test-shared-graph.mjs')));
}

// Harness invocations with line continuations joined (the graph and performance commands span lines).
function joinedHarnessCommands(script) {
  return script.replace(/\\\n\s*/g, ' ').split('scripts/test-shared-graph.mjs').slice(1);
}

// The envelope script names only the two route prefixes (to check the pod environment against them), and every
// gcloud storage copy in it lands in the pod's private scratch: nothing is copied out of the pod in plaintext.
function assertRouteScriptStorage(script, routeInput, routeOutput) {
  assert.deepEqual([...script.matchAll(/'(gs:\/\/[^'\s]*)'/g)].map(match => match[1]), [routeInput, routeOutput]);
  const copies = script.split('\n').filter(line => /\bgcloud storage cp\b/.test(line));
  assert(copies.length > 0);
  for (const copy of copies) assert.match(copy, /\s\/scratch\/private\/\S+$/, copy);
  assert.doesNotMatch(script, /gcloud storage (cat|rsync|mv)/);
}

function assertRouteEnvironment(build, routeInput, routeOutput, run) {
  assert.deepEqual([...build.env].sort((a, b) => a.name.localeCompare(b.name)), [
    { name: 'COLLECTOR_CERT_PEM', value: readFileSync(collectorCert, 'utf8') },
    { name: 'POD_NAME', valueFrom: { fieldRef: { fieldPath: 'metadata.name' } } },
    { name: 'POD_UID', valueFrom: { fieldRef: { fieldPath: 'metadata.uid' } } },
    { name: 'ROUTE_INPUT', value: routeInput },
    { name: 'ROUTE_OUTPUT', value: routeOutput },
    { name: 'ROUTE_RUN', value: run },
  ]);
}

for (const mode of allModes) {
  test(`${mode} runs Agent Infrastructure only through the private envelope Job`, () => {
    const job = emitted('agent-infra', mode, route, repository);
    const pod = job.spec.template.spec;
    assert.equal(job.spec.backoffLimit, 0);
    assert.equal(job.metadata.labels['theorem.dev/private-route'], 'private');
    assert.equal(job.spec.template.metadata.labels['theorem.dev/private-route'], 'private');
    assert.equal(pod.serviceAccountName, account);
    assert.equal(pod.serviceAccount, undefined);
    const build = pod.containers[0];
    assertRouteEnvironment(build, input, output, 'run-1');
    const script = build.args[0];
    assertRouteScriptStorage(script, input, output);
    assert.doesNotMatch(script, /\btee\b/, 'ruling 112 finding 1: no tee in private mode');
    assert.doesNotMatch(script, /PRIVATE KEY/);
    const commands = joinedHarnessCommands(script);
    const parts = commands.map(command => /--part (\S+)/.exec(command)?.[1]);
    assert.deepEqual(parts, { performance: [undefined], 'measure-first': [undefined], 'c-r3': ['seal', 'init'] }[mode] ?? [mode]);
    // O1 (ruling 212): the harness takes the fixture pair from the decrypted pins file, so no command names a commit.
    // Boolean checks with fixed messages: a failure must not print the script.
    const fromOnly = mode === 'seal' || mode === 'c-r3';
    for (const command of commands) {
      assert(command.includes(`--fixture full --repo 'agent-infra.git' --from "$route_from"`), `${mode}: --from is not the pins file's`);
      assert.equal(command.includes('--to "$route_to"'), !fromOnly, `${mode}: --to from the pins file`);
    }
    if (perCheckModes.includes(mode)) {
      assert(Number.isSafeInteger(job.spec.activeDeadlineSeconds) && job.spec.activeDeadlineSeconds > 0);
      assert.equal(pod.activeDeadlineSeconds, job.spec.activeDeadlineSeconds);
    }
  });
}

// O1 (ruling 212): generated Agent Infrastructure pins (never a real value), in the shape of the harness's pins
// file (fixtures.mjs privatePins), keyed by the repository and written with whitespace.
const hex = bytes => randomBytes(bytes).toString('hex');
const generatedPins = {
  from: hex(20), to: hex(20),
  manifest: { base: hex(20), historySha256: hex(32), sha256: hex(32), old: { base: hex(20), sha256: hex(32) } },
};
const pinValues = [generatedPins.from, generatedPins.to, generatedPins.manifest.base, generatedPins.manifest.historySha256,
  generatedPins.manifest.sha256, generatedPins.manifest.old.base, generatedPins.manifest.old.sha256];
const pinsJson = `${JSON.stringify({ 'github.com/theorem-labs/agent-infra': generatedPins }, null, 2)}\n`;
const heldPins = text => pinValues.filter(value => text.includes(value)).length;
// A generated Agent Infrastructure case list (never a real case), in the form cases.mjs readCaseList reads: a label,
// and the base and merge commits of each case.
const generatedCases = { version: 1, repo: 'github.com/theorem-labs/agent-infra',
  cases: [{ label: `case-${hex(8)}`, base: hex(20), merge: hex(20) }] };
const caseValues = generatedCases.cases.flatMap(({ label, base, merge }) => [label, base, merge]);
const casesJson = `${JSON.stringify(generatedCases, null, 2)}\n`;
// A generated case list for the codegraph rehearsal's cases Job (public repository; never a real case), same form.
const rehearsalCases = { version: 1, repo: rehearsalRepository,
  cases: [{ label: `case-${hex(8)}`, base: hex(20), merge: hex(20) }] };
const rehearsalCasesJson = `${JSON.stringify(rehearsalCases, null, 2)}\n`;

test('agent-infra Jobs name no fixture commit, from source or from a pins file in the generator environment', t => {
  const dir = mkdtempSync(join(tmpdir(), 'codegraph-generator-pins-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'agent-infra.pins.json');
  writeFileSync(file, pinsJson);
  for (const mode of allModes) {
    const result = spawnSync(process.execPath, [generator, 'agent-infra', mode, head, 'a'.repeat(64), '16', ...route], {
      input: JSON.stringify(template), encoding: 'utf8',
      env: { PATH: fakeBin, FIXTURE_REPOSITORY: JSON.stringify(repository), CODEGRAPH_PRIVATE_PINS: file },
    });
    assert.equal(result.status, 0, result.stderr);
    // Every 40-hex word of the Job is its head (the control: the search finds the head), so it names no fixture commit.
    const commits = result.stdout.match(/(?<![0-9a-f])[0-9a-f]{40}(?![0-9a-f])/g) ?? [];
    assert(commits.includes(head), `${mode}: control: the 40-hex search did not find the head`);
    assert.equal(commits.filter(commit => commit !== head).length, 0, `${mode}: the Job names a commit other than its head`);
    assert.equal(heldPins(result.stdout), 0, `${mode}: the Job holds a value of the pins file`);
    // The pins file is one more encrypted input of every agent-infra Job.
    assert(/^route_files=\([^)]*'agent-infra\.pins\.json'[^)]*\)$/m.test(JSON.parse(result.stdout).spec.template.spec.containers[0].args[0]),
      `${mode}: agent-infra.pins.json is not among the encrypted inputs`);
  }
});

// Review 2 (private c-r2): the harness refuses the historical Agent Infrastructure c-r2 control without --legacy-cli
// (run.mjs: "UNKNOWN: c-r2 requires --legacy-cli ..."). This probe runs the real run.mjs runHarness on the arguments
// the generated Job gives the harness, with the pod's shell expanding them (route_from and route_to from generated
// pins, CODEGRAPH_PRIVATE_PINS set), a fake bundle, a fake fixture whose git answers the scenario checks, and a
// configure step that throws "reached": the harness calls it right after it checks and resolves --legacy-cli.
const legacyProbe = String.raw`
const { runHarness } = await import(process.env.PROBE_RUN);
const { argv, from, scenario } = JSON.parse(process.env.PROBE_INPUT);
// parseArgs takes an eval script's arguments from process.argv after the executable.
process.argv = [process.execPath, ...argv];
const reached = new Error('reached');
const parents = Object.fromEntries(scenario.pullRequests.map(pr => [pr.merge, pr.parent]));
const git = (...args) => {
  const line = args.join(' ');
  let match;
  if ((match = /^rev-parse --verify ([0-9a-f]{40})\^\{commit\}$/.exec(line))) return match[1];
  if ((match = /^rev-parse ([0-9a-f]{40})\^1$/.exec(line)) && parents[match[1]]) return parents[match[1]];
  if (/^diff --no-renames --name-only -z [0-9a-f]{40} [0-9a-f]{40}$/.test(line)) return 'src/a.ts\0';
  if (/^--literal-pathspecs diff --no-renames --no-abbrev --raw -z [0-9a-f]{40} [0-9a-f]{40} -- src\/a\.ts$/.test(line)) {
    return ':100644 100644 ' + '1'.repeat(40) + ' ' + '2'.repeat(40) + ' M\0src/a.ts\0';
  }
  throw new Error('fake git: ' + line);
};
try {
  await runHarness({
    isolatedEnv: () => ({}),
    fixture: (scratch) => ({ checkout: scratch + '/checkout', repo: 'github.com/theorem-labs/agent-infra', source: scratch + '/source', commit: from, git }),
    configure: () => { throw reached; },
  });
  process.stdout.write('\nPROBE_RESULT no error');
} catch (error) {
  process.stdout.write('\nPROBE_RESULT ' + (error === reached ? 'reached' : 'error: ' + error.message));
}
`;

// Runs the harness arguments of the generated agent-infra Job for `mode` through legacyProbe in a pod-like directory.
function probeHarness(t, mode) {
  const dir = mkdtempSync(join(tmpdir(), 'codegraph-legacy-probe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = manifest('agent-infra', mode, route, repository).containers[0].args[0];
  const commands = joinedHarnessCommands(script);
  assert.equal(commands.length, 1, `${mode}: one harness command`);
  const text = commands[0].slice(0, commands[0].indexOf(' > /scratch/results/run.log')).replaceAll('/scratch', join(dir, 'scratch'));
  const pinsFile = join(dir, 'agent-infra.pins.json');
  writeFileSync(pinsFile, pinsJson);
  const expanded = spawnSync('/bin/bash', ['-c', `printf '%s\\0' ${text}`], {
    encoding: 'utf8', env: { PATH: process.env.PATH, route_from: generatedPins.from, route_to: generatedPins.to },
  });
  assert.equal(expanded.status, 0, expanded.stderr);
  const argv = expanded.stdout.split('\0').slice(0, -1);
  // The pod's layout: the candidate with its bundle, the stock CLIs the Job extracts, the scenario and the scratch.
  for (const [file, body, mode = 0o644] of [
    ['codegraph-linux-x64/bin/codegraph', '#!/bin/sh\nexit 97\n', 0o755],
    ['codegraph-linux-x64/lib/dist/db/index.js', 'module.exports = { DatabaseConnection: { openShared() {} } };'],
    ['codegraph-linux-x64/lib/dist/db/queries.js', 'module.exports = { QueryBuilder: class {} };'],
    ['codegraph-linux-x64/lib/dist/shared/config.js', 'module.exports = { normalizeOrigin: x => x };'],
    ['stock-1.6.7/bin/codegraph', '#!/bin/sh\nexit 98\n', 0o755],
    ['stock-1.6.4/bin/codegraph', '#!/bin/sh\nexit 99\n', 0o755],
    ['agent-infra.git/HEAD', 'ref: refs/heads/main\n'],
  ]) {
    mkdirSync(join(dir, file, '..'), { recursive: true });
    writeFileSync(join(dir, file), body, { mode });
  }
  mkdirSync(join(dir, 'scratch', 'results'), { recursive: true });
  const pullRequests = Array.from({ length: 5 }, (_, index) => ({ number: index + 1, merge: hex(20), parent: hex(20) }));
  const scenario = { pullRequests, highFanIn: 'src/a.ts',
    samples: ['changed', 'caller', 'third-file', 'unchanged'].map(role => ({ role, symbol: `s${role}`, file: 'src/a.ts' })) };
  writeFileSync(join(dir, 'scenario.json'), JSON.stringify(scenario));
  const probe = spawnSync(process.execPath, ['--input-type=module', '-e', legacyProbe], {
    cwd: dir, encoding: 'utf8',
    env: { PATH: process.env.PATH, CODEGRAPH_PRIVATE_PINS: pinsFile, PROBE_RUN: pathToFileURL(join(__dirname, 'run.mjs')).href,
      PROBE_INPUT: JSON.stringify({ argv, from: generatedPins.from, scenario }) },
  });
  assert.ifError(probe.error);
  // The harness logs to stdout too; the probe's result is its last line, after PROBE_RESULT.
  const at = probe.stdout.lastIndexOf('\nPROBE_RESULT ');
  return { argv, result: at < 0 ? `no result: ${probe.stdout}` : probe.stdout.slice(at + '\nPROBE_RESULT '.length), stderr: probe.stderr };
}

test('the private c-r2 Job reaches the harness --legacy-cli check and passes it, as the graph Job does', t => {
  // Control: the graph Job already passes --legacy-cli; the same probe reaches the step after the check.
  const graph = probeHarness(t, 'graph');
  assert.equal(graph.result, 'reached', `graph: ${graph.result} ${graph.stderr}`);
  const cR2 = probeHarness(t, 'c-r2');
  assert.equal(cR2.result, 'reached', `c-r2: ${cR2.result}`);
  assert.equal(cR2.argv[cR2.argv.indexOf('--part') + 1], 'c-r2');
});

// Every extracted CLI a command names is an encrypted archive of the Job, and the private c-r2 Job stages the
// historical stock 1.6.4 and passes it with --legacy-cli (review 2).
test('every ./X/bin/codegraph an envelope command names is an archive of the Job; private c-r2 stages stock-1.6.4', () => {
  const jobs = [...allModes.map(mode => ['agent-infra', mode, route]), ['agent-infra', 'cases', route],
    ['codegraph', 'seal', rehearsal]];
  let named = 0;
  for (const [target, mode, args] of jobs) {
    const script = manifest(target, mode, args, repository).containers[0].args[0];
    const archives = /^route_archives=\(([^)]*)\)$/m.exec(script)[1].split(' ').filter(Boolean).map(name => name.replaceAll("'", ''));
    for (const command of joinedHarnessCommands(script)) {
      for (const [, dir] of command.matchAll(/\.\/([A-Za-z0-9._-]+)\/bin\/codegraph/g)) {
        named++;
        assert(archives.includes(`${dir}.tgz`) || archives.includes(`${dir}.tar.gz`), `${target} ${mode}: ./${dir}/bin/codegraph has no archive`);
      }
    }
  }
  assert(named > jobs.length, 'control: the search found the CLIs the commands name');
  const cR2 = manifest('agent-infra', 'c-r2', route, repository).containers[0].args[0];
  assert(/^route_archives=\([^)]*'stock-1\.6\.4\.tgz'[^)]*\)$/m.test(cR2), 'stock-1.6.4.tgz is not among the c-r2 archives');
  assert.match(joinedHarnessCommands(cR2)[0], / --legacy-cli \.\/stock-1\.6\.4\/bin\/codegraph /);
});

test('codegraph rehearsal emits a seal Job on the template account with the envelope', () => {
  const job = emitted('codegraph', 'seal', rehearsal, null);
  const pod = job.spec.template.spec;
  assert.equal(job.spec.backoffLimit, 0);
  assert.equal(job.metadata.labels['theorem.dev/private-route'], 'rehearsal');
  assert.equal(job.spec.template.metadata.labels['theorem.dev/private-route'], 'rehearsal');
  assert.equal(pod.serviceAccountName, template.spec.template.spec.serviceAccountName);
  assert.equal(pod.serviceAccount, template.spec.template.spec.serviceAccount);
  assertRouteEnvironment(pod.containers[0], rehearsalInput, rehearsalOutput, 'rehearsal-1');
  const script = pod.containers[0].args[0];
  assertRouteScriptStorage(script, rehearsalInput, rehearsalOutput);
  assert.doesNotMatch(script, /\btee\b/);
  const commands = joinedHarnessCommands(script);
  assert.equal(commands.length, 1);
  // D8: the seal takes its commit from the decrypted pins file, as the agent-infra Jobs do.
  assert.match(commands[0], /--repo 'codegraph\.git' --from "\$route_from" --part seal/);
  const exported = [...script.matchAll(/^ *export CODEGRAPH_PRIVATE_PINS=(.*)$/gm)].map(match => match[1]);
  assert.deepEqual(exported, ["'/scratch/private/inputs/codegraph.pins.json'"], 'CODEGRAPH_PRIVATE_PINS');
  assert(script.indexOf('export CODEGRAPH_PRIVATE_PINS=') < script.indexOf('scripts/test-shared-graph.mjs'),
    'CODEGRAPH_PRIVATE_PINS is set after the harness command');
  assert(/^route_files=\([^)]*'codegraph\.pins\.json'[^)]*\)$/m.test(script), 'codegraph.pins.json is not among the encrypted inputs');
  // The Job's 40-hex words are its head and the public --rehearsal-from the pod compares the pins file with.
  assert.deepEqual([...new Set(JSON.stringify(job).match(/(?<![0-9a-f])[0-9a-f]{40}(?![0-9a-f])/g))].sort(), [head, rehearsalFrom].sort());
  assert.doesNotMatch(commands[0], /--to /);
  assert.equal(emitted('codegraph', 'seal', [...rehearsal, '--control', 'leak-stdout'], null).spec.backoffLimit, 0);
});

test('codegraph rehearsal refuses other modes, private flags and prefixes outside the run', () => {
  // G4: the rehearsal runs seal and cases only; every other mode is refused.
  for (const mode of ['graph', 'performance', 'measure-first', 'c-r2', 'allocation', 'read-timing', 'c-r3']) {
    refuse('codegraph', mode, rehearsal, /seal/, null);
  }
  refuse('codegraph', 'seal', rehearsal.slice(1), /--rehearsal/, null);
  refuse('codegraph', 'seal', [...rehearsal, '--service-account', account], /--service-account/, null);
  refuse('codegraph', 'seal', [...rehearsal.slice(0, 2), input, ...rehearsal.slice(3)], /--input/, null);
  refuse('codegraph', 'seal', [...rehearsal.slice(0, 4), output, ...rehearsal.slice(5)], /--output/, null);
  refuse('codegraph', 'seal', [...rehearsal.slice(0, 4), rehearsalOutput.replace('rehearsal-1', 'rehearsal-2'),
    ...rehearsal.slice(5)], /--output/, null);
  refuse('codegraph', 'seal', [...rehearsal.slice(0, 4), rehearsalOutput.slice(0, -1), ...rehearsal.slice(5)], /--output/, null);
  refuse('codegraph', 'seal', [...rehearsal.slice(0, 2), rehearsalInput.slice(0, -1), ...rehearsal.slice(3)], /--input/, null);
  refuse('codegraph', 'seal', [...rehearsal.slice(0, 2), rehearsalOutput, ...rehearsal.slice(3)], /--input/, null);
  refuse('codegraph', 'seal', [...rehearsal.slice(0, 8), 'abc123'], /--rehearsal-from/, null);
  refuse('codegraph', 'seal', rehearsal.slice(0, 7), /--rehearsal-from/, null);
  refuse('codegraph', 'seal', [...rehearsal.slice(0, 5), ...rehearsal.slice(7)], /--collector-cert/, null);
  refuse('codegraph', 'seal', [...rehearsal, '--control', 'leak-stderr'], /--control/, null);
  refuse('legion', 'seal', rehearsal, /only for agent-infra/, null);
});

// Legion per-check Jobs keep the public, non-envelope path.
const publicInput = 'gs://theorem-build-io/in/infra/6812-t2b-abcdef01/';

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

test('harness stream confinement for legion', t => {
  const prefix = 'gs://theorem-build-io/out/infra/6812-t2b-abcdef01/legion-graph/';
  const work = mkdtempSync(join(tmpdir(), 'codegraph-harness-streams-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  mkdirSync(join(work, 'results'));
  mkdirSync(join(work, 'codegraph-linux-x64'));
  writeFileSync(join(work, 'codegraph-linux-x64', 'node'), `#!/bin/sh
printf '%s\\n' 'synthetic harness stdout'
printf '%s\\n' 'synthetic harness stderr' >&2
exit 73
`, { mode: 0o700 });

  const build = manifest('legion', 'graph', [], null).containers[0];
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
  assert.equal(result.stdout, `${log}Harness exit: 73\n`);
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

// End to end: the emitted pod script against a storage fake that keeps generations, real openssl, and a
// fake harness that prints the planted canary and a private path on both of its streams. The test is the
// session: it reads INPUT_CERT, stages the encrypted inputs, and collects the encrypted results.

const canary = `T2B-CANARY-${randomBytes(12).toString('hex')}`;
const privatePath = `/srv/agent-infra/private/${randomBytes(6).toString('hex')}/billing_ledger.ts`;
const sinks = {
  private: { bucket: 'theorem-codegraph-bases-test', prefix: contractExampleKey, inBucket: 'theorem-codegraph-source', inPrefix: 'acceptance/run-1/', run: 'run-1' },
  rehearsal: { bucket: 'theorem-build-io', prefix: 'out/infra/rehearsal-1/', inBucket: 'theorem-build-io', inPrefix: 'in/infra/rehearsal-1/', run: 'rehearsal-1' },
};
let podBin;
let fixtures;
let archiveSha;
let tracerFixtureSha;

// The input files the base Job downloaded for each mode (contract, Pod side 4), plus the canary.
function inputNames(target, mode) {
  const names = ['codegraph-linux-x64.tar.gz', 'harness.tgz', `${target}.git.tgz`];
  if (['graph', 'performance', 'measure-first', 'c-r2', 'cases'].includes(mode)) names.push('stock-1.6.7.tgz');
  // Review 2: the historical control (graph and the private c-r2) runs the stock 1.6.4 CLI.
  if (target === 'agent-infra' && ['graph', 'c-r2'].includes(mode)) names.push('stock-1.6.4.tgz');
  if (['graph', 'c-r2', 'allocation', 'read-timing'].includes(mode)) names.push(`${target}.scenario.json`);
  if (target === 'agent-infra' && mode === 'performance') {
    names.push('agent-infra.edits-v1.json', 'agent-infra.old-edits-v1.json');
  }
  // D7: the private c-r3 Job gets the pinned strace archive as one more encrypted input file.
  if (target === 'agent-infra' && mode === 'c-r3') names.push('strace-debian-amd64.tar.gz');
  // The cases Job reads its case list, which names each case's commits, in place of a pins file.
  if (mode === 'cases') names.push(`${target}.cases.json`);
  // O1: every other agent-infra Job takes its fixture pins from one more encrypted input file; D8: so does the rehearsal.
  else if (target === 'agent-infra') names.push('agent-infra.pins.json');
  else if (target === 'codegraph') names.push('codegraph.pins.json');
  return [...names, 'canary.txt'];
}

const storageFake = String.raw`'use strict';
const fs = require('node:fs');
const path = require('node:path');
module.exports = root => {
  const indexFile = path.join(root, 'index.json');
  const load = () => fs.existsSync(indexFile)
    ? JSON.parse(fs.readFileSync(indexFile, 'utf8')) : { next: 1767225600000001, objects: {} };
  const save = index => {
    const temporary = indexFile + '.' + process.pid;
    fs.writeFileSync(temporary, JSON.stringify(index));
    fs.renameSync(temporary, indexFile);
  };
  const denied = operation => (process.env.FAKE_STORAGE_DENY || '').split(',').includes(operation);
  const live = (bucket, name) => {
    const object = load().objects[bucket + '/' + name];
    return object && object.live ? { generation: object.live, file: path.join(root, 'blobs', object.live) } : null;
  };
  const put = (bucket, name, data, ifGenerationMatch) => {
    const index = load();
    const object = index.objects[bucket + '/' + name] ??= { bucket, name, live: null, generations: [] };
    if (ifGenerationMatch !== undefined && String(ifGenerationMatch) !== String(object.live ?? 0)) return { status: 412 };
    const generation = String(index.next++);
    fs.mkdirSync(path.join(root, 'blobs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'blobs', generation), data);
    object.live = generation;
    object.generations.push(generation);
    save(index);
    return { status: 200, generation, size: data.length };
  };
  const parse = url => {
    const match = /^gs:\/\/([a-z0-9._-]+)\/([^#]+)$/.exec(url);
    return match && { bucket: match[1], name: match[2] };
  };
  return { load, live, put, denied, parse, root };
};
`;

const fakeGcloud = String.raw`
const fs = require('node:fs');
const storage = require(process.env.FAKE_STORAGE_MODULE)(process.env.FAKE_STORAGE);
const args = process.argv.slice(2);
// Every call, in order, for tests that ask which reads the pod made.
fs.appendFileSync(storage.root + '/gcloud-calls', JSON.stringify(args) + '\n');
const fail = (code, message) => { process.stderr.write(message + '\n'); process.exit(code); };
if (args.length === 5 && args[0] === 'storage' && args[1] === 'objects' && args[2] === 'describe'
  && args[4] === '--format=json(name,generation,size)') {
  const url = storage.parse(args[3]) || fail(2, 'fake gcloud: bad object URL');
  if (storage.denied('describe')) fail(1, 'ERROR: (gcloud.storage.objects.describe) HTTPError 403: denied');
  const object = storage.live(url.bucket, url.name)
    || fail(1, 'ERROR: (gcloud.storage.objects.describe) ' + args[3] + ' not found: 404.');
  process.stdout.write(JSON.stringify({ generation: object.generation, name: url.name, size: fs.statSync(object.file).size }, null, 2) + '\n');
} else if (args.length === 4 && args[0] === 'storage' && args[1] === 'cp' && args[2].startsWith('gs://')) {
  const hash = args[2].lastIndexOf('#');
  if (hash < 0) fail(96, 'fake gcloud: a download must name its generation');
  const url = storage.parse(args[2].slice(0, hash)) || fail(2, 'fake gcloud: bad object URL');
  if (storage.denied('download')) fail(1, 'ERROR: HTTPError 403: denied');
  const object = storage.live(url.bucket, url.name);
  if (!object || object.generation !== args[2].slice(hash + 1)) fail(1, 'ERROR: ' + args[2] + ' not found: 404.');
  if (args[3].startsWith('gs://')) fail(2, 'fake gcloud: bucket to bucket copy');
  fs.copyFileSync(object.file, args[3]);
  if (storage.denied('truncate')) fs.truncateSync(args[3], fs.statSync(args[3]).size - 1);
} else if (args.length === 4 && args[0] === 'storage' && args[1] === 'cp' && args[3].startsWith('gs://')) {
  const url = storage.parse(args[3]) || fail(2, 'fake gcloud: bad object URL');
  const data = args[2] === '-' ? fs.readFileSync(0) : fs.readFileSync(args[2]);
  if (storage.denied('upload')) fail(1, 'ERROR: HTTPError 403: denied');
  storage.put(url.bucket, url.name, data);
  process.stderr.write('Copying ' + args[2] + ' to ' + args[3] + '\n');
} else if (args.length === 2 && args[0] === 'auth' && args[1] === 'print-access-token') {
  process.stdout.write(fs.readFileSync(storage.root + '/token', 'utf8') + '\n');
} else {
  fail(97, 'fake gcloud: unsupported ' + JSON.stringify(args));
}
`;

const fakeCurl = String.raw`
const fs = require('node:fs');
const storage = require(process.env.FAKE_STORAGE_MODULE)(process.env.FAKE_STORAGE);
const args = process.argv.slice(2);
const fail = (code, message) => { process.stderr.write(message + '\n'); process.exit(code); };
const headers = [];
let method; let body; let out; let format; let url;
for (let index = 0; index < args.length; index++) {
  const arg = args[index];
  if (arg === '-sS') continue;
  if (arg === '-X') method = args[++index];
  else if (arg === '-H') headers.push(args[++index]);
  else if (arg === '--data-binary') body = args[++index];
  else if (arg === '-o') out = args[++index];
  else if (arg === '-w') format = args[++index];
  else if (url === undefined && arg.startsWith('https://')) url = arg;
  else fail(2, 'fake curl: unsupported argument ' + arg);
}
const match = /^https:\/\/storage\.googleapis\.com\/upload\/storage\/v1\/b\/([a-z0-9._-]+)\/o\?(.*)$/.exec(url || '');
if (method !== 'POST' || !match || !body || !body.startsWith('@') || !out || format !== '%{http_code}') {
  fail(2, 'fake curl: unsupported request');
}
const respond = (code, response) => {
  fs.writeFileSync(out, JSON.stringify(response, null, 2) + '\n');
  process.stdout.write(String(code));
  process.exit(0);
};
const token = fs.readFileSync(storage.root + '/token', 'utf8');
if (!headers.includes('Authorization: Bearer ' + token)) respond(401, { error: { code: 401, message: 'no token' } });
if (storage.denied('upload')) respond(403, { error: { code: 403, message: 'denied' } });
const query = new URLSearchParams(match[2]);
if (query.get('uploadType') !== 'media' || !query.get('name')) respond(400, { error: { code: 400 } });
const bucket = match[1];
const name = query.get('name');
// FAKE_CURL_MODE (review 12): a reply lost or unreadable around the commit of the create.
const mode = process.env.FAKE_CURL_MODE || '';
const drop = () => { process.stderr.write('curl: (52) Empty reply from server\n'); process.exit(52); };
if (mode === 'drop-before-commit') drop();
const data = fs.readFileSync(body.slice(1));
// Bytes of the same size that are not the pod's: what a recovery without its sha256 check would accept.
if (mode === 'commit-other-bytes') data[data.length - 1] ^= 1;
const result = storage.put(bucket, name, data,
  query.has('ifGenerationMatch') ? query.get('ifGenerationMatch') : undefined);
if (result.status === 412) respond(412, { error: { code: 412, message: 'At least one of the pre-conditions you specified did not hold.' } });
if (mode === 'commit-then-drop' || mode === 'commit-other-bytes') drop();
if (mode === 'commit-then-503') respond(503, { error: { code: 503, message: 'Service Unavailable' } });
// A 200 whose reply names another object and generation: a pod that trusted it would report the wrong generation.
if (mode === 'commit-then-wrong-reply') respond(200, { name: name + '.other', generation: String(Number(result.generation) + 7), size: String(result.size) });
if (mode === 'commit-then-garbled') {
  fs.writeFileSync(out, '{"kind": "storage#object", "name": ');
  process.stdout.write('200');
  process.exit(0);
}
respond(200, {
  kind: 'storage#object', id: bucket + '/' + name + '/' + result.generation, name, bucket,
  generation: result.generation, metageneration: '1', contentType: 'application/pkcs7-mime',
  size: String(result.size), storageClass: 'STANDARD',
});
`;

// The fake harness checks that extraction happened, writes observations and a phase database, prints the
// canary and a private path on both streams, and leaves a marker that it ran. Into run.log it also prints the pins
// file CODEGRAPH_PRIVATE_PINS names (which must exist) and the --from and --to it got. With --part cases it needs
// the case list at ./cases.json, prints its SHA-256, copies it where cases.mjs writes its case values (cases.json,
// case-1.json and the private case-1/ folder) and prints it on both streams.
const fakeHarness = `#!/bin/sh
[ "$1" = scripts/test-shared-graph.mjs ] && [ -f harness-marker ] || exit 90
shift
scratch= repo= part=performance scenario= edits= old= strace= from= to= cases=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --scratch) scratch=$2; shift ;;
    --repo) repo=$2; shift ;;
    --part) part=$2; shift ;;
    --scenario) scenario=$2; shift ;;
    --from) from=$2; shift ;;
    --to) to=$2; shift ;;
    --edit-sample) edits=$2; shift ;;
    --old-edit-sample) old=$2; shift ;;
    --cli|--stock-cli|--legacy-cli) [ -f "$2" ] || exit 91; shift ;;
    --strace) [ -x "$2" ] || exit 94; strace=$2; shift ;;
    --init-deadline) deadline=$2; shift ;;
    --cases) cases=$2; shift ;;
  esac
  shift
done
[ -f "$repo/HEAD" ] || exit 92
for file in "$scenario" "$edits" "$old"; do [ -z "$file" ] || [ -f "$file" ] || exit 93; done
[ -z "\${CODEGRAPH_PRIVATE_PINS:-}" ] || [ -f "$CODEGRAPH_PRIVATE_PINS" ] || exit 96
printf 'harness pins %s %s %s\\n' "\${CODEGRAPH_PRIVATE_PINS:--}" "\${from:--}" "\${to:--}"
[ -z "\${deadline:-}" ] || printf 'harness init-deadline %s\\n' "$deadline"
: > harness-ran
if [ "$part" = cases ]; then
  [ "$cases" = ./cases.json ] && [ -f ./cases.json ] || exit 97
  sum=$(sha256sum < ./cases.json)
  printf 'harness cases %s %s\\n' "$cases" "\${sum%% *}"
  mkdir -p "$scratch/codegraph-shared-x/case-1/checkout"
  for file in cases.json case-1.json case-1/checkout/case-list.json; do cp ./cases.json "$scratch/codegraph-shared-x/$file"; done
  cat ./cases.json
  cat ./cases.json >&2
fi
mkdir -p "$scratch/a-phases"
printf '{"part":"%s"}\\n' "$part" > "$scratch/observation-$part.json"
printf 'phase database\\n' > "$scratch/a-phases/$part.db"
[ -z "$strace" ] || "$strace" -V > "$scratch/$part.strace"
printf '%s\\n' "$FAKE_CANARY" "$FAKE_PRIVATE_PATH"
printf '%s\\n' "$FAKE_CANARY" "$FAKE_PRIVATE_PATH" >&2
[ "$part" != seal ] || exit "\${FAKE_SEAL_EXIT:-0}"
exit "\${FAKE_HARNESS_EXIT:-0}"
`;

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${command} ${args.join(' ')}: ${result.stderr}`);
  return result.stdout;
}

before(() => {
  podBin = mkdtempSync(join(tmpdir(), 'codegraph-pod-bin-'));
  // Real tools the pod script and the fake harness use; cloud tools are fakes.
  // tee is in the image too: a tee put back must fail on where the output goes, not on a missing command.
  // findmnt is not in the image any more (the harness head dropped it); python3 is, for the c-r3 write meter,
  // and date, for the c-r3 init deadline.
  for (const tool of ['mkdir', 'openssl', 'base64', 'sha256sum', 'tar', 'gzip', 'find', 'od', 'stat', 'mv', 'cp',
    'rm', 'sleep', 'cat', 'tee', 'git', 'flock', 'du', 'python3', 'date']) {
    const path = run('/bin/sh', ['-c', 'command -v "$1"', 'sh', tool], { env: { PATH: process.env.PATH } }).trim();
    assert.match(path, /^\//, `${tool} is not on PATH`);
    symlinkSync(path, join(podBin, tool));
  }
  writeFileSync(join(podBin, 'storage-fake.cjs'), storageFake);
  writeFileSync(join(podBin, 'gcloud'), `#!${process.execPath}\n${fakeGcloud}`, { mode: 0o700 });
  writeFileSync(join(podBin, 'curl'), `#!${process.execPath}\n${fakeCurl}`, { mode: 0o700 });

  fixtures = mkdtempSync(join(tmpdir(), 'codegraph-route-fixtures-'));
  const tree = join(fixtures, 'tree');
  const files = {
    'codegraph-linux-x64/node': fakeHarness,
    'codegraph-linux-x64/bin/codegraph': 'cli\n',
    'harness-marker': 'harness\n',
    'scripts/test-shared-graph.mjs': '// harness\n',
    'agent-infra.git/HEAD': 'ref: refs/heads/main\n',
    'stock-1.6.7/bin/codegraph': 'stock\n',
    'stock-1.6.4/bin/codegraph': 'legacy\n',
    // A stand-in for the pinned Debian strace archive (its layout: bin/strace).
    'tracer/bin/strace': '#!/bin/sh\n[ "$1" = -V ] && echo "strace -- version 6.13" || exit 95\n',
  };
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(tree, name, '..'), { recursive: true });
    writeFileSync(join(tree, name), content, { mode: name.endsWith('/node') || name.endsWith('/strace') ? 0o755 : 0o644 });
  }
  // The rehearsal clone is generated here, never copied from a real clone: an empty bare repository whose origin is
  // the one D8 admits, and one for each near-miss origin (archives codegraph.git.<name>.tgz).
  const gitEnv = { PATH: process.env.PATH, HOME: fixtures, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const bareClone = (root, origin) => {
    run('git', ['init', '--bare', '--quiet', join(root, 'codegraph.git')], { env: gitEnv });
    run('git', ['--git-dir', join(root, 'codegraph.git'), 'config', 'remote.origin.url', origin], { env: gitEnv });
  };
  bareClone(tree, rehearsalOrigin);
  for (const [name, origin] of Object.entries(nearMissOrigins)) {
    const root = join(fixtures, `origin-${name}`);
    bareClone(root, origin);
    run('tar', ['-czf', join(fixtures, `codegraph.git.${name}.tgz`), '-C', root, 'codegraph.git']);
  }
  const archives = {
    'codegraph-linux-x64.tar.gz': ['codegraph-linux-x64'],
    'harness.tgz': ['harness-marker', 'scripts'],
    'agent-infra.git.tgz': ['agent-infra.git'],
    'codegraph.git.tgz': ['codegraph.git'],
    'stock-1.6.7.tgz': ['stock-1.6.7'],
    'stock-1.6.4.tgz': ['stock-1.6.4'],
  };
  for (const [archive, members] of Object.entries(archives)) {
    run('tar', ['-czf', join(fixtures, archive), '-C', tree, ...members]);
  }
  run('tar', ['-czf', join(fixtures, 'strace-debian-amd64.tar.gz'), '-C', join(tree, 'tracer'), 'bin']);
  tracerFixtureSha = sha256(readFileSync(join(fixtures, 'strace-debian-amd64.tar.gz')));
  for (const name of ['agent-infra.scenario.json', 'codegraph.scenario.json']) {
    writeFileSync(join(fixtures, name), '{"pullRequests":[]}\n');
  }
  writeFileSync(join(fixtures, 'agent-infra.edits-v1.json'), '[]\n');
  writeFileSync(join(fixtures, 'agent-infra.old-edits-v1.json'), '[]\n');
  writeFileSync(join(fixtures, 'canary.txt'), `${canary}\n`);
  writeFileSync(join(fixtures, 'agent-infra.pins.json'), pinsJson);
  writeFileSync(join(fixtures, 'codegraph.pins.json'), rehearsalPinsJson);
  writeFileSync(join(fixtures, 'agent-infra.cases.json'), casesJson);
  writeFileSync(join(fixtures, 'codegraph.cases.json'), rehearsalCasesJson);
  archiveSha = sha256(readFileSync(join(fixtures, 'codegraph-linux-x64.tar.gz')));
});
after(() => {
  for (const dir of [podBin, fixtures]) if (dir) rmSync(dir, { recursive: true, force: true });
});

function openStorage(dir) {
  return require(join(podBin, 'storage-fake.cjs'))(dir);
}

// The session's stage step: build inputs.tar, encrypt it to the pod's certificate, upload create-only.
function stageInputs(line, pod, tamper) {
  const match = /^INPUT_CERT (\S+) (\S+) ([A-Za-z0-9+/=]+)$/.exec(line);
  assert(match, `malformed INPUT_CERT line: ${line}`);
  assert.equal(match[1], pod.name);
  assert.equal(match[2], pod.uid);
  const pem = Buffer.from(match[3], 'base64');
  assert.equal(new X509Certificate(pem).subject, `CN=${pod.uid}`);
  const session = join(pod.work, 'session');
  const staged = join(session, 'files');
  mkdirSync(staged, { recursive: true });
  writeFileSync(join(session, 'pod.pem'), pem);
  const names = tamper.names?.(inputNames(pod.target, pod.mode)) ?? inputNames(pod.target, pod.mode);
  for (const name of names) copyFileSync(join(fixtures, name), join(staged, name));
  // content: change a staged file before the manifest lists it (its size and digest stay consistent).
  tamper.content?.(staged);
  const listed = Object.fromEntries(names.map(name => {
    const data = readFileSync(join(staged, name));
    return [name, { size: data.length, sha256: sha256(data) }];
  }));
  writeFileSync(join(staged, 'manifest.json'), JSON.stringify({
    route: 't2b-private-route-v1', run: pod.sink.run, podUid: tamper.podUid ?? pod.uid, files: listed,
  }));
  tamper.files?.(staged, pod);
  run('tar', ['--format=gnu', '-cf', join(session, 'inputs.tar'), '-C', staged, 'manifest.json', ...names,
    ...(tamper.members ?? [])]);
  run('openssl', ['cms', '-encrypt', '-binary', tamper.cipher ?? '-aes-256-gcm', '-outform', 'DER',
    '-in', join(session, 'inputs.tar'), '-out', join(session, 'inputs.p7m'), join(session, 'pod.pem')]);
  const ciphertext = readFileSync(join(session, 'inputs.p7m'));
  if (tamper.flip) ciphertext[ciphertext.length - 100] ^= 0x01;
  const object = `${pod.sink.inPrefix}${pod.uid}/inputs.p7m`;
  const put = openStorage(pod.storage).put(pod.sink.inBucket, object, ciphertext, '0');
  assert.equal(put.status, 200);
  return {
    object, generation: put.generation, sha256: sha256(ciphertext),
    plainSha256: sha256(readFileSync(join(session, 'inputs.tar'))),
  };
}

// tracer 'fixture': the emitted script's pinned tracer sha256 becomes the stand-in archive's digest, so the
// stand-in passes the pod's pinned-digest check; 'pinned' keeps the real pin, which the stand-in fails.
// plant: called with the pod's scratch directory before the pod starts (files the harness would leave there).
async function runPod(t, { target = 'agent-infra', mode, args, sha = archiveSha, tamper = {}, stage = true, env = {}, tracer = 'fixture', plant }) {
  const profile = target === 'agent-infra' ? 'private' : 'rehearsal';
  const job = emitted(target, mode, args ?? (profile === 'private' ? route : rehearsal), repository, sha);
  const build = job.spec.template.spec.containers[0];
  const work = mkdtempSync(join(tmpdir(), 'codegraph-private-route-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const pod = {
    target, mode, work, sink: sinks[profile], storage: join(work, 'storage'),
    name: `infra-6812-t2b-${target}-${mode}-x7k2p`, uid: randomUUID(),
  };
  mkdirSync(join(work, 'scratch'));
  plant?.(join(work, 'scratch'));
  mkdirSync(pod.storage);
  writeFileSync(join(pod.storage, 'token'), `fake-token-${randomBytes(8).toString('hex')}`);
  const podEnv = {};
  for (const entry of build.env) {
    podEnv[entry.name] = entry.valueFrom
      ? { 'metadata.name': pod.name, 'metadata.uid': pod.uid }[entry.valueFrom.fieldRef.fieldPath]
      : entry.value;
  }
  const pinned = build.args[0];
  assert(pinned.includes('/scratch/private/route.log'));
  const script = tracer === 'fixture' ? pinned.replaceAll(tracerSha256, tracerFixtureSha) : pinned;
  const child = spawn(build.command[0], [...build.command.slice(1), script.replaceAll('/scratch', join(work, 'scratch'))], {
    cwd: work,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: podBin, FAKE_STORAGE: pod.storage, FAKE_STORAGE_MODULE: join(podBin, 'storage-fake.cjs'),
      ROUTE_POLL_SECONDS: '0.1', ROUTE_WAIT_SECONDS: '60', FAKE_CANARY: canary, FAKE_PRIVATE_PATH: privatePath,
      ...podEnv, ...env,
    },
  });
  // A test that times out must not leave its pod script running.
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  let stdout = '';
  let stderr = '';
  let staged;
  let stageError;
  child.stdout.on('data', chunk => {
    stdout += chunk;
    const line = stdout.split('\n').slice(0, -1).find(text => text.startsWith('INPUT_CERT '));
    if (stage && line && !staged && !stageError) {
      try {
        staged = stageInputs(line, pod, tamper);
      } catch (error) {
        stageError = error;
        child.kill();
      }
    }
  });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const status = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  if (stageError) throw stageError;
  return { ...pod, status, stdout, stderr, staged, lines: stdout.split('\n').slice(0, -1) };
}

function assertNoLeak(text) {
  for (const needle of [canary, privatePath]) {
    for (const form of [needle, needle.toLowerCase(), needle.toUpperCase()]) {
      assert(!text.includes(form), `pod streams carry private text: ${form}`);
    }
  }
}

// Every object the pod wrote, every generation, must be AuthEnvelopedData; the staged input stays as staged.
function storedObjects(pod) {
  const index = openStorage(pod.storage).load();
  const objects = Object.values(index.objects);
  for (const object of objects) {
    if (pod.staged && `${object.bucket}/${object.name}` === inputObjectKey(pod)) {
      assert.deepEqual(object.generations, [pod.staged.generation], 'the pod wrote to its input object');
      continue;
    }
    for (const generation of object.generations) {
      assert(authEnveloped(readFileSync(join(pod.storage, 'blobs', generation))),
        `plaintext object in storage: gs://${object.bucket}/${object.name}#${generation}`);
    }
  }
  return objects.map(object => `${object.bucket}/${object.name}`).sort();
}

// The session's collect step: decrypt the results object with the collector key.
function collect(pod) {
  const object = `${pod.sink.prefix}${pod.uid}/results.p7m`;
  const stored = openStorage(pod.storage).live(pod.sink.bucket, object);
  assert(stored, 'no results object');
  const ciphertext = readFileSync(stored.file);
  assert(authEnveloped(ciphertext), 'results object is not AuthEnvelopedData');
  const dir = join(pod.work, 'collected');
  mkdirSync(dir);
  run('openssl', ['cms', '-decrypt', '-binary', '-inform', 'DER', '-in', stored.file, '-recip', collectorCert,
    '-inkey', collectorKey, '-out', join(pod.work, 'results.tar')]);
  const members = run('tar', ['-tf', join(pod.work, 'results.tar')]).split('\n').slice(0, -1);
  run('tar', ['-xf', join(pod.work, 'results.tar'), '-C', dir]);
  const files = Object.fromEntries(members.filter(name => name !== 'receipt.json').map(name => {
    const data = readFileSync(join(dir, name));
    return [name, { size: data.length, sha256: sha256(data) }];
  }));
  return {
    object, generation: stored.generation, size: ciphertext.length, sha256: sha256(ciphertext), members, files,
    receipt: JSON.parse(readFileSync(join(dir, 'receipt.json'), 'utf8')),
    read: name => readFileSync(join(dir, name), 'utf8'),
  };
}

function expectedReceipt(pod, results, harnessExit, failedStep, input = pod.staged) {
  return {
    route: 't2b-private-route-v1', run: pod.sink.run, head, target: pod.target, mode: pod.mode,
    pod: pod.name, podUid: pod.uid, input, harnessExit, failedStep, files: results.files,
  };
}

function inputObjectKey(pod) {
  return `${pod.sink.inBucket}/${pod.sink.inPrefix}${pod.uid}/inputs.p7m`;
}

// The gcloud describe calls the pod made for its results object (the fake gcloud logs every call).
function resultsDescribes(pod) {
  const file = join(pod.storage, 'gcloud-calls');
  const calls = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  assert(calls.length > 0, 'control: the fake gcloud logged no call');
  return calls.filter(args => args[2] === 'describe' && args[3].endsWith(`${pod.uid}/results.p7m`));
}

const phaseModes = ['graph', 'c-r2'];

// Each run is its own pod, storage and scratch; four run at once.
describe('private route, end to end', { concurrency: 4 }, () => {
  for (const [target, mode] of [...allModes.map(mode => ['agent-infra', mode]), ['codegraph', 'seal']]) {
    test(`${target} ${mode} envelope: pod streams carry only the contract lines; results are ciphertext the collector decrypts`, async t => {
      const pod = await runPod(t, { target, mode });
      assert.equal(pod.stderr, '');
      assertNoLeak(pod.stdout + pod.stderr);
      assert.equal(pod.status, 0, pod.stdout);
      const results = collect(pod);
      assert.deepEqual(pod.lines.slice(1), [
        `RESULT_OBJECT ${pod.sink.bucket} ${results.object} ${results.generation} ${results.size} ${results.sha256}`,
        'Harness exit: 0',
      ]);
      assert.match(pod.lines[0], new RegExp(`^INPUT_CERT ${pod.name} ${pod.uid} [A-Za-z0-9+/]+=*$`));
      assert.deepEqual(storedObjects(pod), [inputObjectKey(pod), `${pod.sink.bucket}/${results.object}`].sort());
      assert.deepEqual(results.members, ['receipt.json', 'route.log', 'run.log', 'observations.tgz',
        ...(phaseModes.includes(mode) ? ['phase-snapshots.tgz'] : [])]);
      assert.deepEqual(results.receipt, expectedReceipt(pod, results, 0, null));
      // The harness output reached run.log inside the ciphertext, and nowhere else.
      assert(results.read('run.log').includes(canary) && results.read('run.log').includes(privatePath));
      assert(existsSync(join(pod.work, 'scratch', 'work', 'harness-ran')));
      // O1: the harness got the pair of the decrypted pins file, through CODEGRAPH_PRIVATE_PINS (agent-infra), or the
      // rehearsal's --rehearsal-from (codegraph); no pin value reached the pod's streams. The same search finds the
      // pins in run.log, so a zero on the streams is not a blind search.
      const pinsLine = target === 'agent-infra'
        ? `harness pins ${join(pod.work, 'scratch', 'private', 'inputs', 'agent-infra.pins.json')} ${generatedPins.from} ${['seal', 'c-r3'].includes(mode) ? '-' : generatedPins.to}`
        : `harness pins ${join(pod.work, 'scratch', 'private', 'inputs', 'codegraph.pins.json')} ${rehearsalFrom} -`;
      const pinsLines = results.read('run.log').split('\n').filter(line => line.startsWith('harness pins '));
      assert.equal(pinsLines.length, mode === 'c-r3' ? 2 : 1, 'one pins line per harness command');
      assert(pinsLines.every(line => line === pinsLine), `${target} ${mode}: the harness did not get the pins file's pair`);
      assert.equal(heldPins(pod.stdout + pod.stderr), 0, 'the pod streams hold a pin value');
      if (target === 'agent-infra') assert(heldPins(results.read('run.log')) >= 1, 'control: the pin search finds the pins in run.log');
      if (mode === 'c-r3') {
        // D7: the pinned tracer came in the encrypted inputs, was installed under tracer/, and its trace is packaged.
        assert(existsSync(join(pod.work, 'scratch', 'work', 'tracer', 'bin', 'strace')));
        assert.match(run('tar', ['-tzf', join(pod.work, 'collected', 'observations.tgz')]), /\.strace$/m);
      }
    });
  }

  test('agent-infra c-r3 refuses a tracer archive whose sha256 is not the pinned one: PRIVATE_STEP_FAILED input-manifest, no harness', async t => {
    const pod = await runPod(t, { mode: 'c-r3', tracer: 'pinned' });
    assert.equal(pod.stderr, '');
    assertNoLeak(pod.stdout);
    assert.equal(pod.status, 1);
    const results = collect(pod);
    assert.deepEqual(pod.lines.slice(1), [
      'PRIVATE_STEP_FAILED input-manifest',
      `RESULT_OBJECT ${pod.sink.bucket} ${results.object} ${results.generation} ${results.size} ${results.sha256}`,
      'Harness exit: 1',
    ]);
    assert(!existsSync(join(pod.work, 'scratch', 'work', 'harness-ran')), 'the harness ran with an unpinned tracer');
    assert(!existsSync(join(pod.work, 'scratch', 'work', 'tracer')), 'an unpinned tracer was extracted');
  });

  // The c-r3 init part may use the time left until the Job deadline less 1,800 s (README, "Per-check Jobs"). The
  // private pod waits for its input first (up to 1,800 s): that wait is Job time already spent, so the deadline
  // must count from the pod's start, not from the harness step. A fake clock makes the input arrive 1,000 s late.
  test('the private c-r3 init deadline counts the input wait against the Job deadline', async t => {
    const clockBin = mkdtempSync(join(tmpdir(), 'codegraph-pod-clock-'));
    t.after(() => rmSync(clockBin, { recursive: true, force: true }));
    const clock = join(clockBin, 'now');
    const start = 1_800_000_000;
    const wait = 1_000;
    writeFileSync(clock, `${start}\n`);
    writeFileSync(join(clockBin, 'date'), '#!/bin/sh\n[ "$*" = +%s ] || exit 97\nread -r now < "$FAKE_CLOCK"\nprintf \'%s\\n\' "$now"\n',
      { mode: 0o755 });
    // The session stages the inputs `wait` seconds after the pod started.
    const pod = await runPod(t, { mode: 'c-r3', env: { PATH: `${clockBin}:${podBin}`, FAKE_CLOCK: clock },
      tamper: { files: () => writeFileSync(clock, `${start + wait}\n`) } });
    assert.equal(pod.stderr, '');
    assert.equal(pod.status, 0, pod.stdout);
    const results = collect(pod);
    const given = results.read('run.log').split('\n').filter(line => line.startsWith('harness init-deadline '))
      .map(line => Number(line.slice('harness init-deadline '.length)));
    const jobDeadline = emitted('agent-infra', 'c-r3', route, repository).spec.activeDeadlineSeconds;
    assert.deepEqual(given, [jobDeadline - 1_800 - wait], `Job deadline ${jobDeadline} s, input wait ${wait} s`);
  });

  test('the private c-r3 script names no Build I/O object: the tracer comes only through the encrypted inputs', () => {
    const script = manifest('agent-infra', 'c-r3', route).containers[0].args[0];
    assert(!script.includes('theorem-build-io'), 'the private account has no Build I/O read');
    assert(script.includes(`'${tracerSha256}'`), 'the pod checks the pinned tracer digest');
    assert.match(script, /--strace \/scratch\/work\/tracer\/bin\/strace/);
  });

  test('private harness output reaches only the encrypted run.log (no tee), and a failing harness sets the exit', async t => {
    const pod = await runPod(t, { mode: 'graph', env: { FAKE_HARNESS_EXIT: '73' } });
    assert.equal(pod.stderr, '');
    assertNoLeak(pod.stdout);
    assert.equal(pod.status, 73);
    const results = collect(pod);
    assert.deepEqual(pod.lines.slice(1), [
      'PRIVATE_STEP_FAILED harness',
      `RESULT_OBJECT ${pod.sink.bucket} ${results.object} ${results.generation} ${results.size} ${results.sha256}`,
      'Harness exit: 73',
    ]);
    assert.deepEqual(results.receipt, expectedReceipt(pod, results, 73, 'harness'));
    const routeLog = results.read('route.log');
    assert(!routeLog.includes(canary) && !routeLog.includes(privatePath), 'harness output reached route.log');
    assert(results.read('run.log').includes(canary));
  });

  const pinsWith = entry => dir => writeFileSync(join(dir, 'agent-infra.pins.json'), JSON.stringify({ 'github.com/theorem-labs/agent-infra': entry }));
  const refusals = [
    ['plain EnvelopedData (AES-256-CBC) input', 'input-envelope', { tamper: { cipher: '-aes-256-cbc' } }],
    ['one flipped ciphertext byte', 'input-decrypt', { tamper: { flip: true } }],
    ['a manifest for another pod UID', 'input-manifest', { tamper: { podUid: randomUUID() } }],
    ['a codegraph archive that is not the archive sha256 argument', 'input-manifest', { sha: 'b'.repeat(64) }],
    ['a missing input file', 'input-manifest', { tamper: { names: names => names.filter(name => name !== 'harness.tgz') } }],
    // O1: without its pins file an agent-infra Job stops before any harness step.
    ['an agent-infra input set without its pins file', 'input-manifest', { tamper: { names: names => names.filter(name => name !== 'agent-infra.pins.json') } }],
    // A pins file the pod cannot read one 40-hex from and to out of: the harness step stops before the harness runs.
    ['a pins file whose from is not 40 hex', 'harness', { tamper: { content: pinsWith({ ...generatedPins, from: generatedPins.from.slice(1) }) } }],
    ['a pins file with a second from', 'harness', { tamper: { content: pinsWith({ ...generatedPins, manifest: { ...generatedPins.manifest, from: hex(20) } }) } }],
    ['a pins file with a second to', 'harness', { tamper: { content: pinsWith({ ...generatedPins, old: { to: hex(20) } }) } }],
    ['an extra input file', 'input-manifest', { tamper: { members: ['extra.txt'], files: dir => writeFileSync(join(dir, 'extra.txt'), 'x\n') } }],
    // A link under an expected name, to a file with the manifest's size and digest: only the link guards refuse it.
    ['a symbolic link member', 'input-manifest', { tamper: { files: dir => {
      rmSync(join(dir, 'harness.tgz'));
      symlinkSync(join(fixtures, 'harness.tgz'), join(dir, 'harness.tgz'));
    } } }],
    ['a download shorter than the pinned object size', 'input-download', { env: { FAKE_STORAGE_DENY: 'truncate' } }],
  ];

  for (const [name, step, options] of refusals) {
    test(`refuses ${name}: PRIVATE_STEP_FAILED ${step}, no harness, no canary`, async t => {
      const pod = await runPod(t, { mode: 'graph', ...options });
      assert.equal(pod.stderr, '');
      assertNoLeak(pod.stdout);
      assert.equal(pod.status, 1);
      assert(!existsSync(join(pod.work, 'scratch', 'work', 'harness-ran')), 'the harness ran on refused input');
      const results = collect(pod);
      assert.deepEqual(pod.lines.slice(1), [
        `PRIVATE_STEP_FAILED ${step}`,
        `RESULT_OBJECT ${pod.sink.bucket} ${results.object} ${results.generation} ${results.size} ${results.sha256}`,
        'Harness exit: 1',
      ]);
      const known = {
        'input-download': { generation: null, sha256: null, plainSha256: null },
        'input-envelope': { plainSha256: null },
        'input-decrypt': { plainSha256: null },
      }[step];
      assert.deepEqual(results.receipt, expectedReceipt(pod, results, 1, step, { ...pod.staged, ...known }));
      assert.deepEqual(results.members, ['receipt.json', 'route.log', 'observations.tgz', 'phase-snapshots.tgz']);
      assert.deepEqual(storedObjects(pod), [inputObjectKey(pod), `${pod.sink.bucket}/${results.object}`].sort());
    });
  }

  // abd4a77e's refusal test, adapted to the envelope (61123928): cluster-job.cjs does not read the pins, so the
  // refusals are the pod's. Without its pins file the pod stops at input-manifest; with a from of 39 hex, or with a
  // pins file that has no top-level entry for github.com/theorem-labs/agent-infra (the key the harness's loader reads),
  // it stops at the harness step, before the harness runs. No refusal repeats a pin value: not the pod's streams, not
  // route.log.
  test('without its private pins an Agent Infrastructure Job is UNKNOWN and Legion is unchanged', async t => {
    const short = generatedPins.from.slice(0, 39);
    const pinsAs = pins => dir => writeFileSync(join(dir, 'agent-infra.pins.json'), JSON.stringify(pins));
    for (const [name, step, tamper] of [
      ['without its pins file', 'input-manifest', { names: names => names.filter(name => name !== 'agent-infra.pins.json') }],
      ['with a from of 39 hex', 'harness', { content: pinsWith({ ...generatedPins, from: short }) }],
      ['with its pins keyed by another repository', 'harness', { content: pinsAs({ 'github.com/example/agent-infra': generatedPins }) }],
      ['with its repository named only inside another entry', 'harness', { content: pinsAs({ 'github.com/example/agent-infra':
        { ...generatedPins, manifest: { ...generatedPins.manifest, 'github.com/theorem-labs/agent-infra': {} } } }) }],
    ]) {
      const pod = await runPod(t, { mode: 'graph', tamper });
      assert.equal(pod.stderr, '', name);
      assert.equal(pod.status, 1, `${name}: an Agent Infrastructure pod passed`);
      assert(!existsSync(join(pod.work, 'scratch', 'work', 'harness-ran')), `${name}: the harness ran`);
      const results = collect(pod);
      assert.deepEqual(pod.lines.slice(1), [
        `PRIVATE_STEP_FAILED ${step}`,
        `RESULT_OBJECT ${pod.sink.bucket} ${results.object} ${results.generation} ${results.size} ${results.sha256}`,
        'Harness exit: 1',
      ], name);
      for (const [where, text] of [['the pod streams', pod.stdout + pod.stderr], ['route.log', results.read('route.log')]]) {
        assert(!text.includes(short.slice(0, 8)) && !text.includes(generatedPins.to.slice(0, 8)), `${name}: ${where} repeat a value`);
      }
    }
    const script = manifest('legion', 'graph', [], null).containers[0].args[0];
    assert(script.includes("--fixture full --repo 'legion.git' --from '629b2dfbb7c3309774e30eceecefb4d4df1e81eb' --to '854c264ee3aa8477c7c4077acd9e76796c06094d'"),
      'Legion keeps its public pair without CODEGRAPH_PRIVATE_PINS');
  });

  // D8: the rehearsal takes its canary commit only from its own pins file, as --rehearsal-from for "from" and "to",
  // and admits only its public origin, read as the harness reads it (the extracted clone's remote.origin.url). Each
  // refusal stops at the harness step, before the harness runs; no refused value reaches the pod streams or route.log.
  test('the rehearsal admits only its pinned canary commit and its public origin: PRIVATE_STEP_FAILED harness, no harness, no value', async t => {
    const other = hex(20);
    const rehearsalPinsAs = pins => dir => writeFileSync(join(dir, 'codegraph.pins.json'), JSON.stringify(pins));
    const cloneWith = name => dir => copyFileSync(join(fixtures, `codegraph.git.${name}.tgz`), join(dir, 'codegraph.git.tgz'));
    for (const [name, tamper, values] of [
      ['pins keyed by Agent Infrastructure', { content: rehearsalPinsAs({ 'github.com/theorem-labs/agent-infra': { from: rehearsalFrom, to: rehearsalFrom } }) }, []],
      ['a from and to other than --rehearsal-from', { content: rehearsalPinsAs({ [rehearsalRepository]: { from: other, to: other } }) }, [other]],
      ['a from other than --rehearsal-from', { content: rehearsalPinsAs({ [rehearsalRepository]: { from: other, to: rehearsalFrom } }) }, [other]],
      ['a to other than --rehearsal-from', { content: rehearsalPinsAs({ [rehearsalRepository]: { from: rehearsalFrom, to: other } }) }, [other]],
      ['a clone whose origin has no .git', { content: cloneWith('no-dot-git') }, [nearMissOrigins['no-dot-git']]],
      ['a clone whose origin is the SSH form', { content: cloneWith('ssh') }, [nearMissOrigins.ssh]],
    ]) {
      const pod = await runPod(t, { target: 'codegraph', mode: 'seal', tamper });
      assert.equal(pod.stderr, '', name);
      assertNoLeak(pod.stdout);
      assert.equal(pod.status, 1, `${name}: a rehearsal pod passed`);
      assert(!existsSync(join(pod.work, 'scratch', 'work', 'harness-ran')), `${name}: the harness ran`);
      const results = collect(pod);
      assert.deepEqual(pod.lines.slice(1), [
        'PRIVATE_STEP_FAILED harness',
        `RESULT_OBJECT ${pod.sink.bucket} ${results.object} ${results.generation} ${results.size} ${results.sha256}`,
        'Harness exit: 1',
      ], name);
      for (const [where, text] of [['the pod streams', pod.stdout + pod.stderr], ['route.log', results.read('route.log')]]) {
        assert.deepEqual(values.filter(value => text.includes(value)), [], `${name}: ${where} repeat a refused value`);
      }
    }
  });

  test('an input that never arrives: PRIVATE_STEP_FAILED input-wait, results still sealed and uploaded', { timeout: 120_000 }, async t => {
    const pod = await runPod(t, { mode: 'seal', stage: false, env: { ROUTE_WAIT_SECONDS: '1' } });
    assert.equal(pod.stderr, '');
    assert.equal(pod.status, 1);
    const results = collect(pod);
    assert.deepEqual(pod.lines.slice(1), [
      'PRIVATE_STEP_FAILED input-wait',
      `RESULT_OBJECT ${pod.sink.bucket} ${results.object} ${results.generation} ${results.size} ${results.sha256}`,
      'Harness exit: 1',
    ]);
    assert.deepEqual(results.receipt, expectedReceipt(pod, results, 1, 'input-wait', {
      object: `${pod.sink.inPrefix}${pod.uid}/inputs.p7m`, generation: null, sha256: null, plainSha256: null,
    }));
  });

  test('a refused upload (403) or an existing results object (412) gives PRIVATE_STEP_FAILED upload and no RESULT_OBJECT', async t => {
    const denied = await runPod(t, { mode: 'seal', env: { FAKE_STORAGE_DENY: 'upload' } });
    assert.equal(denied.stderr, '');
    assertNoLeak(denied.stdout);
    assert.equal(denied.status, 1);
    assert.deepEqual(denied.lines.slice(1), ['PRIVATE_STEP_FAILED upload', 'Harness exit: 0']);
    assert.deepEqual(storedObjects(denied), [inputObjectKey(denied)]);
    // Review 12: a definite refusal is not an ambiguous reply, so the pod does not look for a committed object.
    assert.deepEqual(resultsDescribes(denied), [], 'a 403 made a recovery read');

    // Another writer created the results object first: create-only must not replace it.
    const earlier = join(denied.work, 'earlier.p7m');
    writeFileSync(join(denied.work, 'earlier.txt'), 'earlier\n');
    run('openssl', ['cms', '-encrypt', '-binary', '-aes-256-gcm', '-outform', 'DER', '-in', join(denied.work, 'earlier.txt'),
      '-out', earlier, collectorCert]);
    let first;
    const taken = await runPod(t, { mode: 'seal', tamper: {
      files: (dir, pod) => {
        first = openStorage(pod.storage).put(pod.sink.bucket, `${pod.sink.prefix}${pod.uid}/results.p7m`, readFileSync(earlier), '0');
      },
    } });
    assert.equal(taken.stderr, '');
    assert.equal(taken.status, 1);
    assert.deepEqual(taken.lines.slice(1), ['PRIVATE_STEP_FAILED upload', 'Harness exit: 0']);
    const object = `${taken.sink.prefix}${taken.uid}/results.p7m`;
    assert.deepEqual(storedObjects(taken), [inputObjectKey(taken), `${taken.sink.bucket}/${object}`].sort());
    assert.equal(openStorage(taken.storage).live(taken.sink.bucket, object).generation, first.generation);
    assert.deepEqual(openStorage(taken.storage).load().objects[`${taken.sink.bucket}/${object}`].generations, [first.generation]);
    assert.deepEqual(resultsDescribes(taken), [], 'a 412 made a recovery read');
  });

  // Review 12, pod side: a create whose reply is lost or unreadable may have committed. The pod then reads the
  // results object by its name, pins that generation, downloads it, and accepts it only when its bytes are the local
  // ciphertext. RESULT_OBJECT names the committed generation, and the collector decrypts it.
  test('an upload reply that is lost or unreadable: the pod recovers the committed generation only when its bytes are its own', async t => {
    for (const mode of ['commit-then-drop', 'commit-then-503', 'commit-then-wrong-reply', 'commit-then-garbled']) {
      const pod = await runPod(t, { mode: 'seal', env: { FAKE_CURL_MODE: mode } });
      assert.equal(pod.stderr, '', mode);
      assertNoLeak(pod.stdout);
      assert.equal(pod.status, 0, `${mode}: ${pod.stdout}`);
      const results = collect(pod);
      assert.deepEqual(pod.lines.slice(1), [
        `RESULT_OBJECT ${pod.sink.bucket} ${results.object} ${results.generation} ${results.size} ${results.sha256}`,
        'Harness exit: 0',
      ], mode);
      assert.deepEqual(results.receipt, expectedReceipt(pod, results, 0, null), mode);
      assert.deepEqual(storedObjects(pod), [inputObjectKey(pod), `${pod.sink.bucket}/${results.object}`].sort(), mode);
      // Control for the 4xx checks above: the same search finds this pod's one recovery read.
      assert.equal(resultsDescribes(pod).length, 1, `${mode}: recovery reads`);
    }
    for (const [mode, committed] of [['drop-before-commit', false], ['commit-other-bytes', true]]) {
      const pod = await runPod(t, { mode: 'seal', env: { FAKE_CURL_MODE: mode } });
      assert.equal(pod.stderr, '', mode);
      assertNoLeak(pod.stdout);
      assert.equal(pod.status, 1, `${mode}: a pod passed`);
      assert.deepEqual(pod.lines.slice(1), ['PRIVATE_STEP_FAILED upload', 'Harness exit: 0'], mode);
      const object = `${pod.sink.bucket}/${pod.sink.prefix}${pod.uid}/results.p7m`;
      assert.deepEqual(storedObjects(pod), [inputObjectKey(pod), ...(committed ? [object] : [])].sort(), mode);
    }
  });

  // D5: the key step (environment check and keygen) fails with its own fixed word, input-key.
  test('a pod whose route environment differs from the generated Job fails at input-key, prints no INPUT_CERT and uploads nothing', async t => {
    const pod = await runPod(t, { mode: 'seal', env: { ROUTE_OUTPUT: 'gs://theorem-build-io/out/infra/run-1/' } });
    assert.equal(pod.stderr, '');
    assert.equal(pod.status, 1);
    assert.deepEqual(pod.lines, ['PRIVATE_STEP_FAILED input-key', 'PRIVATE_STEP_FAILED upload', 'Harness exit: 1']);
    assert.deepEqual(storedObjects(pod), []);
  });

  test('--control leak-stdout in rehearsal prints the decrypted canary on pod stdout', async t => {
    const pod = await runPod(t, { target: 'codegraph', mode: 'seal', args: [...rehearsal, '--control', 'leak-stdout'] });
    assert.equal(pod.status, 0, pod.stdout);
    assert(pod.stdout.includes(canary), 'the leak control did not leak: the canary check has nothing to catch');
    // The same check the envelope tests use fires on this output.
    assert.throws(() => assertNoLeak(pod.stdout), /pod streams carry private text/);
  });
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

// Legion keeps the public Job: its observation archive is the one the harness tests. Agent Infrastructure
// observations leave the pod only inside the envelope: see the test after this one.
for (const [target, args] of [['legion', []]]) {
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

// c585b765's agent-infra case, adapted to the envelope (61123928): the same observation and private files are
// planted in the pod's scratch/results, the pod script runs (harness, package, encrypt, upload), and the members
// of the decrypted observations.tgz are checked.
test('the agent-infra observation archive keeps observations and no private scratch', async t => {
  const plant = scratch => {
    for (const file of [...observations, ...privateFiles]) {
      mkdirSync(join(scratch, 'results', file, '..'), { recursive: true });
      writeFileSync(join(scratch, 'results', file), `${file}\n`);
    }
  };
  const pod = await runPod(t, { mode: 'performance', plant });
  assert.equal(pod.stderr, '');
  assert.equal(pod.status, 0, pod.stdout);
  const results = collect(pod);
  assert.equal(results.members.filter(member => member === 'observations.tgz').length, 1, 'one observation archive');
  const root = `${join(pod.work, 'scratch', 'results').slice(1)}/`;
  const members = run('tar', ['-tzf', join(pod.work, 'collected', 'observations.tgz')]).split('\n').filter(Boolean)
    .map(member => (member.startsWith(root) ? member.slice(root.length) : member));
  const leaked = privateFiles.filter(file => members.includes(file));
  assert.deepEqual(leaked, [], `private scratch in the observation archive: ${leaked.join(', ')}`);
  const lost = observations.filter(file => file !== 'run.log' && !members.includes(file));
  assert.deepEqual(lost, [], `observation files missing from the archive: ${lost.join(', ')}`);
});

// The cases Job (ruling 136 (a) and (e)): run.mjs --part cases on the case list
// staged as `${target}.cases.json`, with paired stock. Agent Infrastructure's
// cases Job takes its case list through the envelope (the tests at the end).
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

// The agent-infra cases Job. cases.mjs reads each case's base and merge from the case list, so the Job takes no
// pair and no pins file: the case list is one more encrypted input, which the pod moves to ./cases.json in its
// scratch. The expected inputs, command and deadline come from the Legion cases Job, which the harness tests above.
test('an agent-infra cases Job takes its case list only as an encrypted input and names no case value', () => {
  const result = generate('agent-infra', 'cases', route, repository);
  assert.equal(result.status, 0, result.stderr);
  const job = JSON.parse(result.stdout);
  const pod = job.spec.template.spec;
  assert.equal(job.spec.backoffLimit, 0);
  assert.equal(job.metadata.labels['theorem.dev/private-route'], 'private');
  assert.equal(pod.serviceAccountName, account);
  const build = pod.containers[0];
  assertRouteEnvironment(build, input, output, 'run-1');
  const script = build.args[0];
  // No plaintext input path: the only bucket paths are the two route prefixes, and every copy lands in
  // /scratch/private (the ciphertext); the Legion Job's copy of its case list has no counterpart here.
  assertRouteScriptStorage(script, input, output);
  assert(!/gcloud storage cp \S*cases\.json/.test(script), 'the Job copies a case list object');
  assert.doesNotMatch(script, /\btee\b/, 'ruling 112 finding 1: no tee in private mode');
  const legion = JSON.parse(generate('legion', 'cases', [], null).stdout);
  assert.equal(job.spec.activeDeadlineSeconds, legion.spec.activeDeadlineSeconds);
  assert.equal(pod.activeDeadlineSeconds, job.spec.activeDeadlineSeconds);
  // The encrypted inputs: the Legion Job's archives for this target, its case list and the canary; no pins file.
  const legionScript = legion.spec.template.spec.containers[0].args[0];
  const names = list => list.split(' ').filter(Boolean).map(name => name.replaceAll("'", ''));
  const legionArchives = names(/^archives=\(([^)]*)\)$/m.exec(legionScript)[1]).map(name => name.replace(/^legion\./, 'agent-infra.'));
  assert.deepEqual(names(/^route_archives=\(([^)]*)\)$/m.exec(script)[1]), legionArchives);
  assert.deepEqual(names(/^route_files=\(([^)]*)\)$/m.exec(script)[1]).sort(),
    [...legionArchives, 'agent-infra.cases.json', 'canary.txt'].sort());
  assert.doesNotMatch(script, /CODEGRAPH_PRIVATE_PINS|route_pins|\$route_from|\$route_to/, 'the cases Job reads a pins file');
  // The Legion command on the private clone, its output only in run.log; it reads the case list at ./cases.json.
  const upToStatus = command => command.slice(0, command.indexOf(' || status=$?'));
  const [legionCommand] = joinedHarnessCommands(legionScript).map(upToStatus);
  const commands = joinedHarnessCommands(script).map(upToStatus);
  assert.equal(commands.length, 1);
  assert(legionCommand.includes('--part cases'), 'control: the Legion command is the cases command');
  assert.equal(commands[0].replace("--repo 'agent-infra.git'", "--repo 'legion.git'")
    .replace('> /scratch/results/run.log 2>&1', '2>&1 | tee /scratch/results/run.log'), legionCommand);
  assert(script.includes("\n  mv 'agent-infra.cases.json' ./cases.json\n"), 'the pod does not put the case list at ./cases.json');
  // No case value: the Job's only 40-hex word is its head, and no value of a case list is in it.
  const commits = result.stdout.match(/(?<![0-9a-f])[0-9a-f]{40}(?![0-9a-f])/g) ?? [];
  assert(commits.includes(head), 'control: the 40-hex search did not find the head');
  assert.deepEqual(commits.filter(commit => commit !== head), [], 'the Job names a commit other than its head');
  assert(caseValues.every(value => casesJson.includes(value)), 'control: the case values are in the generated case list');
  assert.equal(caseValues.filter(value => result.stdout.includes(value)).length, 0, 'the Job holds a case value');
});

// Files under `dir` (relative paths) whose bytes hold any of `values`.
function filesHolding(dir, values, at = '') {
  const found = [];
  for (const entry of require('node:fs').readdirSync(join(dir, at), { withFileTypes: true })) {
    const path = at ? `${at}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...filesHolding(dir, values, path));
    else if (entry.isFile() && values.some(value => readFileSync(join(dir, path)).includes(value))) found.push(path);
  }
  return found;
}

test('the agent-infra cases pod reads its case list in its scratch, and case values leave only in the encrypted results', async t => {
  const pod = await runPod(t, { mode: 'cases' });
  assert.equal(pod.stderr, '');
  assertNoLeak(pod.stdout);
  assert.equal(pod.status, 0, pod.stdout);
  const results = collect(pod);
  assert.deepEqual(pod.lines.slice(1), [
    `RESULT_OBJECT ${pod.sink.bucket} ${results.object} ${results.generation} ${results.size} ${results.sha256}`,
    'Harness exit: 0',
  ]);
  // Every object the pod wrote is AuthEnvelopedData; the staged input is the session's ciphertext.
  assert.deepEqual(storedObjects(pod), [inputObjectKey(pod), `${pod.sink.bucket}/${results.object}`].sort());
  assert.deepEqual(results.members, ['receipt.json', 'route.log', 'run.log', 'observations.tgz']);
  assert.deepEqual(results.receipt, expectedReceipt(pod, results, 0, null));
  // The harness read the staged case list at ./cases.json, with no pins file (run.log is inside the ciphertext).
  const runLog = results.read('run.log').split('\n');
  assert(runLog.includes(`harness cases ./cases.json ${sha256(casesJson)}`), 'the harness did not read the staged case list');
  assert(runLog.includes('harness pins - - -'), 'the cases harness got a pins file or a pair');
  // Case values: in run.log (the control: the search finds them), never on the pod streams or in route.log.
  assert(caseValues.every(value => results.read('run.log').includes(value)), 'control: run.log holds the case values');
  for (const [where, text] of [['the pod streams', pod.stdout + pod.stderr], ['route.log', results.read('route.log')]]) {
    assert.equal(caseValues.filter(value => text.includes(value)).length, 0, `${where} hold a case value`);
  }
  // Plaintext case values are only in the pod's scratch, the test's staging (session/) and the collector's
  // decrypted results: never in storage.
  const holders = filesHolding(pod.work, caseValues);
  assert(holders.includes('scratch/work/cases.json'), `control: the walk did not find the pod's case list: ${holders.join(', ')}`);
  const outside = holders.filter(path => !/^(scratch|session|collected)\//.test(path) && path !== 'results.tar');
  assert.deepEqual(outside, [], 'case values outside the pod scratch and the session');
  assert(!existsSync(join(pod.work, 'scratch', 'private', 'inputs', 'agent-infra.cases.json')), 'the case list stayed beside the canary');
  // The observation archive takes cases.json and the case records, and no case folder.
  const root = `${join(pod.work, 'scratch', 'results').slice(1)}/`;
  const members = run('tar', ['-tzf', join(pod.work, 'collected', 'observations.tgz')]).split('\n').filter(Boolean)
    .map(member => (member.startsWith(root) ? member.slice(root.length) : member));
  for (const file of ['codegraph-shared-x/cases.json', 'codegraph-shared-x/case-1.json']) {
    assert(members.includes(file), `${file} is missing from the observation archive`);
  }
  assert.deepEqual(members.filter(member => /(^|\/)case-\d+\//.test(member)), [], 'a case folder is in the observation archive');
});

// G4: the public rehearsal of the agent-infra cases path. The codegraph rehearsal's cases Job takes its case list
// `codegraph.cases.json` as an encrypted input exactly as the agent-infra cases Job takes its own (no pins file), with
// stock 1.6.7 among the encrypted archives, the cases deadline of 43,200 s, and the exact-origin check of D8. The
// expected inputs and command come from the Legion cases Job, which the harness tests above.
test('a codegraph rehearsal cases Job takes its case list only as an encrypted input, with the Legion cases command and deadline', () => {
  const result = generate('codegraph', 'cases', rehearsal, null);
  assert.equal(result.status, 0, result.stderr);
  const job = JSON.parse(result.stdout);
  const pod = job.spec.template.spec;
  assert.equal(job.spec.backoffLimit, 0);
  assert.equal(job.metadata.labels['theorem.dev/private-route'], 'rehearsal');
  assert.equal(pod.serviceAccountName, template.spec.template.spec.serviceAccountName);
  const build = pod.containers[0];
  assertRouteEnvironment(build, rehearsalInput, rehearsalOutput, 'rehearsal-1');
  const script = build.args[0];
  assertRouteScriptStorage(script, rehearsalInput, rehearsalOutput);
  assert.doesNotMatch(script, /\btee\b/);
  const legion = JSON.parse(generate('legion', 'cases', [], null).stdout);
  assert.equal(job.spec.activeDeadlineSeconds, 43_200);
  assert.equal(job.spec.activeDeadlineSeconds, legion.spec.activeDeadlineSeconds);
  assert.equal(pod.activeDeadlineSeconds, job.spec.activeDeadlineSeconds);
  const legionScript = legion.spec.template.spec.containers[0].args[0];
  const names = list => list.split(' ').filter(Boolean).map(name => name.replaceAll("'", ''));
  const legionArchives = names(/^archives=\(([^)]*)\)$/m.exec(legionScript)[1]).map(name => name.replace(/^legion\./, 'codegraph.'));
  assert(legionArchives.includes('stock-1.6.7.tgz'), 'control: the Legion cases Job runs stock 1.6.7');
  assert.deepEqual(names(/^route_archives=\(([^)]*)\)$/m.exec(script)[1]), legionArchives);
  assert.deepEqual(names(/^route_files=\(([^)]*)\)$/m.exec(script)[1]).sort(), [...legionArchives, 'codegraph.cases.json', 'canary.txt'].sort());
  assert.doesNotMatch(script, /CODEGRAPH_PRIVATE_PINS|route_pins|\$route_from|\$route_to|pins\.json/, 'the rehearsal cases Job reads a pins file');
  assert(script.includes("\n  mv 'codegraph.cases.json' ./cases.json\n"), 'the pod does not put the case list at ./cases.json');
  const upToStatus = command => command.slice(0, command.indexOf(' || status=$?'));
  const [legionCommand] = joinedHarnessCommands(legionScript).map(upToStatus);
  const commands = joinedHarnessCommands(script).map(upToStatus);
  assert.equal(commands.length, 1);
  assert(legionCommand.includes('--part cases'), 'control: the Legion command is the cases command');
  assert.equal(commands[0].replace("--repo 'codegraph.git'", "--repo 'legion.git'")
    .replace('> /scratch/results/run.log 2>&1', '2>&1 | tee /scratch/results/run.log'), legionCommand);
  assert.equal(emitted('codegraph', 'cases', [...rehearsal, '--control', 'leak-stdout'], null).spec.backoffLimit, 0);
});

test('the codegraph rehearsal cases pod runs its case list at ./cases.json; without it, or with another origin, no harness runs', async t => {
  const pod = await runPod(t, { target: 'codegraph', mode: 'cases' });
  assert.equal(pod.stderr, '');
  assertNoLeak(pod.stdout);
  assert.equal(pod.status, 0, pod.stdout);
  const results = collect(pod);
  assert.deepEqual(pod.lines.slice(1), [
    `RESULT_OBJECT ${pod.sink.bucket} ${results.object} ${results.generation} ${results.size} ${results.sha256}`,
    'Harness exit: 0',
  ]);
  assert.deepEqual(storedObjects(pod), [inputObjectKey(pod), `${pod.sink.bucket}/${results.object}`].sort());
  assert.deepEqual(results.receipt, expectedReceipt(pod, results, 0, null));
  const runLog = results.read('run.log').split('\n');
  assert(runLog.includes(`harness cases ./cases.json ${sha256(rehearsalCasesJson)}`), 'the harness did not read the staged case list');
  assert(runLog.includes('harness pins - - -'), 'the rehearsal cases harness got a pins file or a pair');
  assert(!existsSync(join(pod.work, 'scratch', 'private', 'inputs', 'codegraph.cases.json')), 'the case list stayed beside the canary');

  for (const [name, step, tamper] of [
    ['without its case list', 'input-manifest', { names: list => list.filter(file => file !== 'codegraph.cases.json') }],
    ['with a clone whose origin is the SSH form', 'harness',
      { content: dir => copyFileSync(join(fixtures, 'codegraph.git.ssh.tgz'), join(dir, 'codegraph.git.tgz')) }],
  ]) {
    const refused = await runPod(t, { target: 'codegraph', mode: 'cases', tamper });
    assert.equal(refused.stderr, '', name);
    assertNoLeak(refused.stdout);
    assert.equal(refused.status, 1, `${name}: a rehearsal cases pod passed`);
    assert(!existsSync(join(refused.work, 'scratch', 'work', 'harness-ran')), `${name}: the harness ran`);
    const refusedResults = collect(refused);
    assert.deepEqual(refused.lines.slice(1), [
      `PRIVATE_STEP_FAILED ${step}`,
      `RESULT_OBJECT ${refused.sink.bucket} ${refusedResults.object} ${refusedResults.generation} ${refusedResults.size} ${refusedResults.sha256}`,
      'Harness exit: 1',
    ], name);
  }
});
