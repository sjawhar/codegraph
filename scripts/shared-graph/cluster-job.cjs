const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { parseArgs } = require('node:util');

const [target, mode, head, archiveSha256, scratchGiB, ...routeArgs] = process.argv.slice(2);
// Ruling 212: public source holds no Agent Infrastructure commit. Its pair comes from the JSON
// file that CODEGRAPH_PRIVATE_PINS names (the session's pins file; fixtures.mjs describes its
// form), read as {"github.com/theorem-labs/agent-infra": {"from": SHA, "to": SHA, ...}}.
// Without it the Job is not generated: UNKNOWN, agent-infra pins are a private input.
const pins = {
  legion: ['629b2dfbb7c3309774e30eceecefb4d4df1e81eb', '854c264ee3aa8477c7c4077acd9e76796c06094d'],
};
const privateTarget = 'agent-infra';
const privatePinsVariable = 'CODEGRAPH_PRIVATE_PINS';
const privateRepository = 'github.com/theorem-labs/agent-infra';
// One Job per acceptance check (ruling 166; ruling 184 item 5). Each deadline is
// above the longest run of that check measured at bae8a709, or above an estimate
// where none was measured: c-r1 15,647 s; c-r6 8,966 s; seal about 5,600 s;
// c-r3 a cold base (6,553 s in Job b70530d1) and its measured inits (the sealed
// init took 2,964 s unmetered, and more than 1,800 s metered in b70530d1);
// c-r2 a restored run of 9,845 s plus a second cold base build (estimate, not measured).
// cases (ruling 136 (a) and (e), one case per Job), from the longest Legion runs:
// a base build 8,232.4 s (at 1deeeba5; 4,956.0 s in the 14dd3352 cases Job); a
// shared init 30.3 s and a stock 1.6.7 init 353.1 s (the 14dd3352 cases Job); 5
// timed pairs of a shared sync (up to 2,123.0 s) and a stock sync (up to 239.6 s)
// at 1deeeba5, 11,812.9 s; the traced and the snapshot companion syncs, 2 x
// 2,123.0 s; the fresh oracle init 351.2 s. Sum 25,025.9 s; 43,200 s leaves
// 18,174.1 s (42% of the deadline) for the index copies, phase snapshots, row
// comparisons and CLI reads, none of them measured, and for a shared sync that
// runs to its end where the measured one aborted.
const perCheckDeadlines = {
  'c-r2': 21_600,
  allocation: 21_600,
  'read-timing': 14_400,
  seal: 10_800,
  'c-r3': 21_600,
  cases: 43_200,
};
// The c-r3 init part may use the time left until the Job deadline less this
// margin: pod start and setup before the clock is read, the checks after the
// 30-difference init, and the upload of the log and observations.
const cR3CollectionMargin = 1_800;
const perCheck = Object.hasOwn(perCheckDeadlines, mode);
assert(Object.hasOwn(pins, target) || target === privateTarget);
assert(['graph', 'performance', 'measure-first'].includes(mode) || perCheck);
assert(!perCheck || target === 'legion',
  'per-check modes run the public Legion target only until the Agent Infrastructure route is live for them');
assert.match(head, /^[a-f0-9]{40}$/);
assert.match(archiveSha256, /^[a-f0-9]{64}$/);
assert.match(scratchGiB, /^[1-9][0-9]*$/, 'size the private volume for source objects, phase snapshots, oracle indexes and peak staging');
const { input, output, serviceAccount } = artifactRoute(target, mode, head, routeArgs);
const job = JSON.parse(readFileSync(0, 'utf8'));
assert.equal(job.kind, 'Job');
assert.equal(job.metadata.namespace, 'builds');
assert.equal(job.metadata.annotations['theorem.dev/head'], head);
assert.match(job.metadata.labels['theorem.dev/omp-session'], /^[a-f0-9-]{36}$/);
const pod = job.spec.template;
if (serviceAccount) {
  delete pod.spec.serviceAccount;
  pod.spec.serviceAccountName = serviceAccount;
}
const volume = pod.spec.volumes.find(({ name }) => name === 'scratch');
volume.ephemeral.volumeClaimTemplate.spec.resources.requests.storage = `${scratchGiB}Gi`;
job.metadata.generateName = `infra-6812-t2b-${target}-${mode}-`;
pod.metadata.labels['theorem.dev/kind'] = `codegraph-t2b-${mode}`;
pod.metadata.annotations['size.theorem.dev/source'] = 'predecessor full-tree job; volume sized for retained phase snapshots';
const title = `CodeGraph overlay ${target} ${mode}`;
for (const annotations of [job.metadata.annotations, pod.metadata.annotations]) annotations['theorem.dev/omp-session-title'] = title;
if (perCheck) {
  job.spec.activeDeadlineSeconds = perCheckDeadlines[mode];
  pod.spec.activeDeadlineSeconds = perCheckDeadlines[mode];
}
const [a, b] = target === privateTarget ? privatePair() : pins[target];
const legacy = target === 'agent-infra' && mode === 'graph';
const privateSample = target === 'agent-infra' && mode === 'performance';
const harnessOutput = target === 'agent-infra'
  ? '> /scratch/results/run.log 2>&1'
  : '2>&1 | tee /scratch/results/run.log';
const scenario = mode === 'graph' || ['c-r2', 'allocation', 'read-timing'].includes(mode);
const phaseSnapshots = mode === 'graph' || mode === 'c-r2';
const stock = !perCheck || mode === 'c-r2' || mode === 'cases';
const harness = `./codegraph-linux-x64/node scripts/test-shared-graph.mjs --cli ./codegraph-linux-x64/bin/codegraph --scratch /scratch/results --fixture full --repo '${target}.git' --from '${a}'`;
const pair = `${harness} --to '${b}'`;
const sealedStore = '/scratch/work/sealed-store';
// The c-r3 init measures one seal built in this Job from the verified archive.
// Its write meter needs a mapping trace: the image has python3 but no strace, so
// the Job installs the portable strace the native c-r3 run used (Debian trixie
// strace 6.13+ds-1 with its libraries), pinned by generation and SHA-256.
const tracer = {
  uri: 'gs://theorem-build-io/in/infra/6812-t2b-c-r3-tracer-1401b6544da5/strace-debian-amd64.tar.gz#1798626334067253',
  sha256: '6e2422c3a57ef5e6db7f5746b474715f75c9d603296c2ff92c29cbf4a7bb0dda',
  path: '/scratch/work/tracer/bin/strace',
};
const tracerSetup = `# c-r3 mapping tracer: install only the pinned archive
gcloud storage cp '${tracer.uri}' ./strace-debian-amd64.tar.gz
printf '%s  %s\\n' '${tracer.sha256}' strace-debian-amd64.tar.gz | sha256sum -c -
mkdir tracer
tar --no-same-owner -xzf strace-debian-amd64.tar.gz -C tracer
./tracer/bin/strace -V
python3 -V`;
const perCheckCommand = {
  'c-r2': `${pair} --part c-r2 --scenario ./scenario.json --stock-cli ./stock-1.6.7/bin/codegraph \\\n  ${harnessOutput} || status=$?`,
  allocation: `${pair} --part allocation --scenario ./scenario.json \\\n  ${harnessOutput} || status=$?`,
  'read-timing': `${pair} --part read-timing --scenario ./scenario.json \\\n  ${harnessOutput} || status=$?`,
  seal: `${harness} --part seal \\\n  ${harnessOutput} || status=$?`,
  // The case list arrives as `${target}.cases.json`; it names each case's base and merge.
  cases: `./codegraph-linux-x64/node scripts/test-shared-graph.mjs --cli ./codegraph-linux-x64/bin/codegraph --scratch /scratch/results --part cases --repo '${target}.git' --cases ./cases.json --stock-cli ./stock-1.6.7/bin/codegraph \\
  ${harnessOutput} || status=$?`,
  'c-r3': `c_r3_end=$(( $(date +%s) + ${perCheckDeadlines['c-r3'] - cR3CollectionMargin} ))
{ ${harness} --part seal --seal-output ${sealedStore} --sealed-release-sha ${archiveSha256} \\
  && ${harness} --part init --sealed-store ${sealedStore} --sealed-release-sha ${archiveSha256} --strace ${tracer.path} --init-deadline "$(( c_r3_end - $(date +%s) ))"; \\
  } ${harnessOutput} || status=$?`,
};
const legacyCommand = `./codegraph-linux-x64/node scripts/test-shared-graph.mjs \\
  --cli ./codegraph-linux-x64/bin/codegraph --scratch /scratch/results \\
  --fixture full --repo '${target}.git' --from '${a}' --to '${b}' \\
  --stock-cli ./stock-1.6.7/bin/codegraph \\
  ${mode === 'graph' ? `--part graph --scenario ./scenario.json${legacy ? ' --legacy-cli ./stock-1.6.4/bin/codegraph' : ''}` : `--performance${mode === 'measure-first' ? ' --measure-first' : ''}${privateSample ? ' --edit-sample ./agent-infra.edits-v1.json --old-edit-sample ./agent-infra.old-edits-v1.json' : ''}`} \\
  ${harnessOutput} || status=$?`;
const build = pod.spec.containers.find(({ name }) => name === 'build');
assert.deepEqual(build.command, ['/bin/bash', '-c']);
build.args = [`set -euo pipefail
mkdir -p /scratch/work /scratch/tmp /scratch/results
cd /scratch/work
export TMPDIR=/scratch/tmp HOME=/scratch/work
for tool in git tar flock du sha256sum; do command -v "$tool"; done
${mode === 'cases'
    // A cases Job reads its commits from the case list, not the fixture pins.
    ? `printf 'Candidate %s; fixture %s; mode %s\\n' '${head}' '${target}' '${mode}'`
    : `printf 'Candidate %s; fixture %s: %s to %s; mode %s\\n' '${head}' '${target}' '${a}' '${b}' '${mode}'`}
archives=(codegraph-linux-x64.tar.gz harness.tgz '${target}.git.tgz'${stock ? ' stock-1.6.7.tgz' : ''}${legacy ? ' stock-1.6.4.tgz' : ''})
for archive in "\${archives[@]}"; do gcloud storage cp '${input}/'"$archive" .; done
printf '%s  %s\\n' '${archiveSha256}' codegraph-linux-x64.tar.gz | sha256sum -c -
for archive in "\${archives[@]}"; do tar -xzf "$archive"; done
${scenario ? `gcloud storage cp '${input}/${target}.scenario.json' ./scenario.json` : ''}
${mode === 'cases' ? `gcloud storage cp '${input}/${target}.cases.json' ./cases.json${target === privateTarget ? ''
    : `\nprintf 'Case list %s sha256 %s\\n' '${target}.cases.json' "$(sha256sum < cases.json | cut -d' ' -f1)"`}` : ''}
${mode === 'c-r3' ? tracerSetup : ''}
${privateSample ? `umask 077
gcloud storage cp '${input}/agent-infra.edits-v1.json' ./agent-infra.edits-v1.json
gcloud storage cp '${input}/agent-infra.old-edits-v1.json' ./agent-infra.old-edits-v1.json` : ''}
status=0
${perCheck ? perCheckCommand[mode] : legacyCommand}
printf 'Harness exit: %s\\n' "$status"
gcloud storage cp /scratch/results/run.log '${output}/run.log'
# Observation files sit at the top of the harness's scratch (and the c-r3 meter's
# folder); the checkout, source clone, stores and bases beside them are private scratch.
find /scratch/results -regextype posix-extended -type f \\
  -regex '/scratch/results/([^/]+|codegraph-shared-[^/]+/([^/]+|c-r3-meter/[^/]+))' \\( -name '*.parse' -o -name '*.json' -o -name '*.jsonl' -o -name '*.io' -o -name '*.stdout' -o -name '*.stderr' -o -name '*.strace' \\) -print0 \\
  | tar -czf - --null -T - | gcloud storage cp - '${output}/observations.tgz'
${phaseSnapshots ? `find /scratch/results -type f -path '*-phases/*.db' -print0 \\
  | tar -cf - --null -T - | gzip -1 | gcloud storage cp - '${output}/phase-snapshots.tgz'` : ''}
exit "$status"
`];
console.log(JSON.stringify(job));

function artifactRoute(target, mode, head, args) {
  if (target === 'legion') {
    assert.equal(args.length, 0, '--service-account, --input and --output are only for agent-infra');
    const run = `6812-t2b-${head.slice(0, 8)}`;
    return {
      input: `gs://theorem-build-io/in/infra/${run}`,
      output: `gs://theorem-build-io/out/infra/${run}/${target}-${mode}`,
    };
  }

  const { values, tokens } = parseArgs({
    args,
    options: {
      'service-account': { type: 'string' },
      input: { type: 'string' },
      output: { type: 'string' },
    },
    tokens: true,
  });
  assert(tokens.length === 3 && values['service-account'] && values.input && values.output,
    'agent-infra requires one each of --service-account, --input and --output');
  const serviceAccount = 'codegraph-bases-acceptance';
  assert(values['service-account'] === serviceAccount, `--service-account must be ${serviceAccount}`);
  const inputMatch = /^gs:\/\/theorem-codegraph-source\/acceptance\/([a-z0-9][a-z0-9-]*)\/$/.exec(values.input);
  assert(inputMatch, '--input must be gs://theorem-codegraph-source/acceptance/<run id>/ with a lowercase alphanumeric or hyphen run ID starting with a letter or digit');
  const [, run] = inputMatch;
  const repo = 'theorem-labs/agent-infra';
  const repoId = privateRepositoryId(repo);
  const output = `gs://theorem-codegraph-bases-test/harness/v1/github.com/${repo}/repositories/${repoId}/${run}`;
  assert(values.output === `${output}/`, `--output must be ${output}/`);
  return { input: values.input.slice(0, -1), output, serviceAccount };
}

// The Agent Infrastructure [from, to] pair from the private pins file. Refusals name the
// variable, keys and the repository, never a value.
function privatePair() {
  const file = process.env[privatePinsVariable];
  assert(file, `UNKNOWN: agent-infra pins are a private input; set ${privatePinsVariable} to the session's pins file`);
  let entry;
  try {
    entry = JSON.parse(readFileSync(file, 'utf8'))?.[privateRepository];
  } catch {
    assert.fail(`UNKNOWN: ${privatePinsVariable} does not name a readable JSON file`);
  }
  assert(entry && [entry.from, entry.to].every(value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)),
    `UNKNOWN: the file ${privatePinsVariable} names holds no 40-hex "from" and "to" for ${privateRepository}`);
  return [entry.from, entry.to];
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
