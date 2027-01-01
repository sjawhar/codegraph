// c-r4-update Job renderer, reached through `node scripts/shared-graph/cluster-job.cjs c-r4-update <spec.json>`.
// Reads the build-namespace Job template on stdin and writes the rendered Job on stdout.
// The spec names one Job: its kind, target, CLI commit, run, environment, the scripts it carries and its limits.
// It refuses the shapes that c-r4-update rules out: an update Job without 4 CPUs and 16 GiB, without the
// three trace variables or the 2,700 s update deadline, and any agent-infra Job whose inputs or outputs
// are plaintext in the shared build bucket (rulings 102 and 145: agent-infra moves only as ciphertext to a
// key generated in the pod, or to the collector key).
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');

const KINDS = ['build-cli', 'base', 'oracle', 'update'];
const TARGETS = { 'build-cli': ['codegraph'], base: ['legion', 'agent-infra'], oracle: ['legion', 'agent-infra'], update: ['legion', 'agent-infra'] };
const UPDATE_DEADLINE = 2700;
const TRACE_VARIABLES = ['CODEGRAPH_TRACE_PARSE', 'CODEGRAPH_TRACE_RESOLVE', 'CODEGRAPH_TRACE_SHARED_PHASES'];
const PLAINTEXT_INPUTS = ['CR4_SOURCE_URI', 'CR4_PARENT_URI', 'CR4_TARGET_URI'];

function render(spec, job) {
  assert(KINDS.includes(spec.kind), `kind must be one of ${KINDS.join(', ')}`);
  assert(TARGETS[spec.kind].includes(spec.target), `${spec.kind} takes target ${TARGETS[spec.kind].join(' or ')}`);
  assert.match(spec.head, /^[a-f0-9]{40}$/, 'head is the full commit of the CLI');
  assert.match(spec.run, /^6812-t3s-cr4-[a-z0-9-]{1,60}$/, 'run is 6812-t3s-cr4-<lowercase id>');
  assert.match(spec.label, /^[a-z0-9-]{1,30}$/);
  assert.match(spec.session, /^[a-f0-9-]{36}$/);
  assert(Number.isSafeInteger(spec.deadline) && spec.deadline > 0);
  assert(Number.isSafeInteger(spec.scratchGiB) && spec.scratchGiB > 0);
  assert.equal(typeof spec.entry, 'string');
  const env = spec.env ?? {};
  for (const [name, value] of Object.entries(env)) {
    assert.match(name, /^[A-Z][A-Z0-9_]*$/);
    assert.equal(typeof value, 'string', `${name} must be a string`);
  }
  if (spec.kind === 'update') {
    assert.equal(spec.cpu, '4', 'update Jobs use 4 CPUs');
    assert.equal(spec.memory, '16Gi', 'update Jobs use 16 GiB');
    for (const name of TRACE_VARIABLES) assert(env[name], `update Jobs set ${name}`);
    assert.equal(env.CR4_UPDATE_DEADLINE, String(UPDATE_DEADLINE), 'update Jobs carry the 2,700 s update deadline');
    assert(spec.deadline > UPDATE_DEADLINE, 'the Job deadline covers staging plus the update deadline');
    if (spec.target === 'legion') assert.match(env.CR4_NAMED ?? '', /^[^\n]+$/, 'a legion update names its file');
  } else if (spec.kind !== 'build-cli') {
    assert.equal(spec.cpu, '4');
    // Bases and oracles are not measured: they are sized so they do not run out of memory (the control's
    // agent-infra bases reached 15.5 of 16 GiB).
    assert(['16Gi', '24Gi', '32Gi'].includes(spec.memory), 'base and oracle Jobs use 16, 24 or 32 GiB');
  }
  if (spec.target === 'agent-infra') {
    assert.equal(env.CR4_PRIVATE, 'ciphertext', 'agent-infra Jobs use the ciphertext route');
    assert.match(env.CR4_COLLECTOR_CERT ?? '', /^[A-Za-z0-9+/=]+$/, 'agent-infra outputs are sealed to the collector certificate');
    for (const name of PLAINTEXT_INPUTS) assert(!(name in env), `agent-infra input ${name} cannot be a plaintext object`);
    assert(!('CR4_NAMED' in env), 'the named agent-infra path travels encrypted, never in the Job');
  } else {
    assert(!('CR4_PRIVATE' in env));
  }
  assert.equal(job.kind, 'Job');
  assert.equal(job.metadata.namespace, 'builds');
  assert.match(job.metadata.labels['theorem.dev/omp-session'], /^[a-f0-9-]{36}$/);
  const pod = job.spec.template;
  const build = pod.spec.containers.find(({ name }) => name === 'build');
  assert(build, 'the template has a build container');
  assert.deepEqual(build.command, ['/bin/bash', '-c']);
  job.metadata.generateName = `infra-6812-t3s-cr4-${spec.label}-`;
  for (const meta of [job.metadata, pod.metadata]) {
    meta.labels = { ...meta.labels, 'theorem.dev/omp-session': spec.session, 'theorem.dev/kind': `codegraph-t3s-cr4-${spec.kind}` };
    meta.annotations = { ...meta.annotations, 'theorem.dev/head': spec.head, 'theorem.dev/omp-session-title': spec.title };
  }
  job.spec.activeDeadlineSeconds = spec.deadline;
  pod.spec.activeDeadlineSeconds = spec.deadline;
  const resources = { cpu: spec.cpu, memory: spec.memory, 'ephemeral-storage': '4Gi' };
  build.resources = { requests: resources, limits: resources };
  pod.spec.volumes.find(({ name }) => name === 'scratch').ephemeral.volumeClaimTemplate.spec.resources.requests.storage = `${spec.scratchGiB}Gi`;
  build.env = [
    ...Object.entries({ ...env, CR4_KIND: spec.kind, CR4_TARGET: spec.target, CR4_HEAD: spec.head, CR4_RUN: spec.run })
      .map(([name, value]) => ({ name, value })),
    { name: 'CR4_JOB', valueFrom: { fieldRef: { fieldPath: "metadata.labels['batch.kubernetes.io/job-name']" } } },
    { name: 'CR4_POD', valueFrom: { fieldRef: { fieldPath: 'metadata.name' } } },
    { name: 'CR4_POD_UID', valueFrom: { fieldRef: { fieldPath: 'metadata.uid' } } },
    { name: 'CR4_NODE', valueFrom: { fieldRef: { fieldPath: 'spec.nodeName' } } },
  ];
  let bootstrap = 'set -euo pipefail\numask 077\nmkdir -p /scratch/home /scratch/tmp\n';
  for (const [name, body] of Object.entries(spec.files ?? {})) {
    assert.match(name, /^[a-z0-9][a-z0-9.-]*$/);
    bootstrap += `base64 -d > /scratch/${name} <<< '${Buffer.from(body, 'base64').toString('base64')}'\n`;
  }
  build.args = [`${bootstrap}cd /scratch && exec ${spec.entry}\n`];
  return job;
}

if (require.main === module || process.argv[2] === 'c-r4-update') {
  const spec = JSON.parse(readFileSync(process.argv[3], 'utf8'));
  const job = JSON.parse(readFileSync(0, 'utf8'));
  process.stdout.write(JSON.stringify(render(spec, job)));
}

module.exports = { render, UPDATE_DEADLINE, TRACE_VARIABLES };
