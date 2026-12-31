const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { parseArgs } = require('node:util');

const [target, mode, head, archiveSha256, scratchGiB, ...routeArgs] = process.argv.slice(2);
const pins = {
  'agent-infra': ['3af40b0261f54a0ce197bf202792a33acae53064', 'ce31aaa01644e2c15b2efdc1be2bcc84689c35e3'],
  legion: ['629b2dfbb7c3309774e30eceecefb4d4df1e81eb', '854c264ee3aa8477c7c4077acd9e76796c06094d'],
};
assert(Object.hasOwn(pins, target));
const publicMode = ['lease-probe', 'update-smoke', 'update-controls'].includes(mode);
const chain = mode === 'update-chain';
const parity = mode === 'parity';
const phaseSnapshots = mode === 'graph' || parity;
assert(publicMode || chain || parity || ['graph', 'performance', 'measure-first'].includes(mode));
const slice = publicMode || chain || parity ? 't3' : 't2b';
assert.match(head, /^[a-f0-9]{40}$/);
assert.match(archiveSha256, /^[a-f0-9]{64}$/);
assert.match(scratchGiB, /^[1-9][0-9]*$/, 'size the private volume for source objects, phase snapshots, oracle indexes and peak staging');
const privateRoute = target === 'agent-infra' && !publicMode;
const { input, output, serviceAccountName, repositoryId } = artifactRoute(privateRoute, `6812-${slice}-${head.slice(0, 8)}`);
const job = JSON.parse(readFileSync(0, 'utf8'));
assert.equal(job.kind, 'Job');
assert.equal(job.metadata.namespace, 'builds');
assert.equal(job.metadata.annotations['theorem.dev/head'], head);
assert.match(job.metadata.labels['theorem.dev/omp-session'], /^[a-f0-9-]{36}$/);
const pod = job.spec.template;
if (serviceAccountName) {
  pod.spec.serviceAccountName = serviceAccountName;
  delete pod.spec.serviceAccount;
}
const volume = pod.spec.volumes.find(({ name }) => name === 'scratch');
volume.ephemeral.volumeClaimTemplate.spec.resources.requests.storage = `${scratchGiB}Gi`;
job.metadata.generateName = `infra-6812-${slice}-${target}-${mode}-`;
pod.metadata.labels['theorem.dev/kind'] = `codegraph-${slice}-${mode}`;
pod.metadata.annotations['size.theorem.dev/source'] = publicMode
  ? 'synthetic update and collector fixtures' : 'full-tree comparison with private scratch';
const title = `CodeGraph ${target} ${mode}`;
for (const annotations of [job.metadata.annotations, pod.metadata.annotations]) annotations['theorem.dev/omp-session-title'] = title;
const [a, b] = pins[target];
const legacy = target === 'agent-infra' && phaseSnapshots;
const scenario = phaseSnapshots || chain;
const privateSample = privateRoute && mode === 'performance';
// Private run output stays in the protected run.log object, never pod stdout.
const harnessOutput = privateRoute
  ? '> /scratch/results/run.log 2>&1'
  : '2>&1 | tee /scratch/results/run.log';
const archives = ['codegraph-linux-x64.tar.gz', 'harness.tgz'];
if (!publicMode) archives.push(`${target}.git.tgz`);
if (!publicMode && !chain) archives.push('stock-1.6.7.tgz');
if (legacy) archives.push('stock-1.6.4.tgz');
const fixtureArgs = publicMode ? [] : [`--fixture full --repo '${target}.git' --from '${a}' --to '${b}'`];
const modeArgs = publicMode || chain ? [`--part ${mode}`] : ['--stock-cli ./stock-1.6.7/bin/codegraph'];
if (repositoryId) modeArgs.push(`--repository-id ${repositoryId}`);
if (scenario) modeArgs.push('--scenario ./scenario.json');
if (phaseSnapshots) modeArgs.push(`--part ${mode}`);
if (legacy) modeArgs.push('--legacy-cli ./stock-1.6.4/bin/codegraph');
if (mode === 'performance' || mode === 'measure-first') modeArgs.push('--performance');
if (mode === 'measure-first') modeArgs.push('--measure-first');
if (privateSample) modeArgs.push('--edit-sample ./agent-infra.edits-v1.json', '--old-edit-sample ./agent-infra.old-edits-v1.json');
const build = pod.spec.containers.find(({ name }) => name === 'build');
assert.deepEqual(build.command, ['/bin/bash', '-c']);
build.args = [`set -euo pipefail
mkdir -p /scratch/work /scratch/tmp /scratch/results
cd /scratch/work
export TMPDIR=/scratch/tmp HOME=/scratch/work
for tool in git tar flock du sha256sum findmnt; do command -v "$tool"; done
${publicMode
  ? `printf 'Candidate %s; public fixture; mode %s\\n' '${head}' '${mode}'`
  : `printf 'Candidate %s; fixture %s: %s to %s; mode %s\\n' '${head}' '${target}' '${a}' '${b}' '${mode}'`}
archives=(${archives.map(archive => `'${archive}'`).join(' ')})
for archive in "\${archives[@]}"; do gcloud storage cp '${input}'"$archive" .; done
printf '%s  %s\\n' '${archiveSha256}' codegraph-linux-x64.tar.gz | sha256sum -c -
for archive in "\${archives[@]}"; do tar -xzf "$archive"; done
${scenario ? `gcloud storage cp '${input}${target}.scenario.json' ./scenario.json` : ''}
${privateSample ? `umask 077
gcloud storage cp '${input}agent-infra.edits-v1.json' ./agent-infra.edits-v1.json
gcloud storage cp '${input}agent-infra.old-edits-v1.json' ./agent-infra.old-edits-v1.json` : ''}
status=0
./codegraph-linux-x64/node scripts/test-shared-graph.mjs \\
  --cli ./codegraph-linux-x64/bin/codegraph --scratch /scratch/results \\
  ${[...fixtureArgs, ...modeArgs].join(' ')} \\
  ${harnessOutput} || status=$?
printf 'Harness exit: %s\\n' "$status"
gcloud storage cp /scratch/results/run.log '${output}run.log'
find /scratch/results -type f \\( -name '*.parse' -o -name '*.json' -o -name '*.jsonl' -o -name '*.io' -o -name '*.stdout' -o -name '*.stderr' -o -name '*.status' -o -name '*.ready' \\) -print0 \\
  | tar -czf - --null -T - | gcloud storage cp - '${output}observations.tgz'
${phaseSnapshots ? `find /scratch/results -type f -path '*-phases/*.db' -print0 \\
  | tar -cf - --null -T - | gzip -1 | gcloud storage cp - '${output}phase-snapshots.tgz'` : ''}
exit "$status"
`];
console.log(JSON.stringify(job));

function artifactRoute(privateRoute, run) {
  if (!privateRoute) {
    assert.equal(routeArgs.length, 0, '--service-account, --input and --output are only for agent-infra archive runs');
    return {
      input: `gs://theorem-build-io/in/infra/${run}/`,
      output: `gs://theorem-build-io/out/infra/${run}/${target}-${mode}/`,
    };
  }

  const { values, tokens } = parseArgs({
    args: routeArgs,
    options: {
      'service-account': { type: 'string' },
      input: { type: 'string' },
      output: { type: 'string' },
    },
    tokens: true,
  });
  assert(tokens.length === 3 && values['service-account'] && values.input && values.output,
    'agent-infra requires one each of --service-account, --input and --output');
  const serviceAccountName = 'codegraph-bases-acceptance';
  assert(values['service-account'] === serviceAccountName, `--service-account must be ${serviceAccountName}`);
  const inputMatch = /^gs:\/\/theorem-codegraph-source\/acceptance\/([a-z0-9][a-z0-9-]*)\/$/.exec(values.input);
  assert(inputMatch, '--input must be gs://theorem-codegraph-source/acceptance/<run id>/ with a lowercase alphanumeric or hyphen run ID starting with a letter or digit');
  const [, runId] = inputMatch;
  const repo = 'theorem-labs/agent-infra';
  const repositoryId = privateRepositoryId(repo);
  const output = `gs://theorem-codegraph-bases-test/harness/v1/github.com/${repo}/repositories/${repositoryId}/${runId}/`;
  assert(values.output === output, `--output must be ${output}`);
  return { input: values.input, output, serviceAccountName, repositoryId };
}

function privateRepositoryId(repo) {
  let metadata;
  try {
    metadata = JSON.parse(execFileSync('gh', [
      'api', '--hostname', 'github.com', `repos/${repo}`, '--jq', '{id,full_name,private}',
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 }));
  } catch {
    throw new Error(`Could not read GitHub repository metadata for ${repo}`);
  }
  assert(metadata?.full_name === repo && metadata.private === true
    && Number.isSafeInteger(metadata.id) && metadata.id > 0,
  `GitHub metadata did not confirm the private repository ${repo} with a valid repository ID`);
  return metadata.id;
}
