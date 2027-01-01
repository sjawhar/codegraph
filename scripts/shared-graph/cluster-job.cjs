const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { X509Certificate } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { parseArgs } = require('node:util');

// Public fixture pins. Agent Infrastructure has none here (decision O1, ruling 212): its pair travels only as the
// encrypted input agent-infra.pins.json, which the envelope reads inside the pod (CODEGRAPH_PRIVATE_PINS).
const pins = {
  legion: ['629b2dfbb7c3309774e30eceecefb4d4df1e81eb', '854c264ee3aa8477c7c4077acd9e76796c06094d'],
};
const privatePinsTarget = 'agent-infra';
// The pins file of each envelope target and the key of its entry (the harness's fixtures.mjs privatePins reads the
// file keyed by repository). Decision D8: the codegraph rehearsal passes its public canary commit through the same
// path, in its own file with "from" = "to" = --rehearsal-from.
const pinsFiles = {
  'agent-infra': { file: 'agent-infra.pins.json', repository: 'github.com/theorem-labs/agent-infra' },
  codegraph: { file: 'codegraph.pins.json', repository: 'github.com/sjawhar/codegraph' },
};
// D8: the only origin the rehearsal admits. The harness names the repository by the supplied clone's
// remote.origin.url, so the envelope compares that value with this string before the harness runs.
const rehearsalOrigin = 'https://github.com/sjawhar/codegraph.git';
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
// The private data route (t2b; rulings 102, 112, 145). agent-infra runs only as the private profile;
// codegraph (this public fork, modes seal and cases) is the rehearsal profile that proves the route with public data.
const rehearsalTarget = 'codegraph';
const privateAccount = 'codegraph-bases-acceptance';
const runPattern = '[a-z0-9][a-z0-9-]{0,62}';
const routeEnvironment = ['POD_NAME', 'POD_UID', 'ROUTE_RUN', 'ROUTE_INPUT', 'ROUTE_OUTPUT', 'COLLECTOR_CERT_PEM'];

// The harness prefix of the key contract (plan, Shared contracts > Object names and schemas), built from the
// repository ID that GitHub's API returns.
function harnessPrefix({ host, owner, name, repositoryId, run } = {}) {
  assert(typeof host === 'string' && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(host),
    'harnessPrefix needs a lowercase host name');
  for (const [field, value] of [['owner', owner], ['name', name]]) {
    assert(typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) && value !== '.' && value !== '..',
      `harnessPrefix needs the repository ${field}`);
  }
  assert(Number.isSafeInteger(repositoryId) && repositoryId > 0,
    'harnessPrefix needs the repository ID that GitHub returns: a safe integer above 0');
  assert(typeof run === 'string' && new RegExp(`^${runPattern}$`).test(run), `harnessPrefix needs a run ID matching ^${runPattern}$`);
  return `harness/v1/${host}/${owner}/${name}/repositories/${repositoryId}/${run}/`;
}

module.exports = { harnessPrefix };

if (require.main === module) main(process.argv.slice(2));

function main(argv) {
  const [target, mode, head, archiveSha256, scratchGiB, ...routeArgs] = argv;
  const perCheck = Object.hasOwn(perCheckDeadlines, mode);
  assert(Object.hasOwn(pins, target) || target === privatePinsTarget || target === rehearsalTarget);
  assert(['graph', 'performance', 'measure-first'].includes(mode) || perCheck);
  // The rehearsal proves the route with public data for the seal and for the cases path (its case list arrives as an
  // encrypted input, as agent-infra's does); every other mode is refused.
  assert(target !== rehearsalTarget || mode === 'seal' || mode === 'cases', 'the codegraph rehearsal target runs mode seal or cases only');
  assert.match(head, /^[a-f0-9]{40}$/);
  assert.match(archiveSha256, /^[a-f0-9]{64}$/);
  assert.match(scratchGiB, /^[1-9][0-9]*$/, 'size the private volume for source objects, phase snapshots, oracle indexes and peak staging');
  const route = artifactRoute(target, mode, head, routeArgs);
  const { input, output, serviceAccount } = route;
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
  // Agent Infrastructure's pair is not in this Job: the envelope reads it from the decrypted pins file into
  // route_from and route_to, so the commands name those shell variables instead of commits. D8: the codegraph
  // rehearsal takes its commit the same way, from its own pins file.
  const privatePins = target === privatePinsTarget;
  const fromPins = Object.hasOwn(pinsFiles, target);
  // The cases Job reads each case's commits from its case list (cases.mjs), not from a fixture pair. On the private
  // route the case list is one more encrypted input, in place of the pins file, and the pod moves it to ./cases.json.
  const caseList = mode === 'cases' ? `${target}.cases.json` : null;
  const pinned = fromPins && !caseList ? pinsFiles[target] : null;
  const [a, b] = privatePins ? [] : route.from ? [route.from] : pins[target];
  const fromArgument = fromPins ? '"$route_from"' : `'${a}'`;
  const toArgument = fromPins ? '"$route_to"' : `'${b}'`;
  // The historical Agent Infrastructure control runs stock 1.6.4 (--legacy-cli) in the graph Job and in the private
  // c-r2 Job (review 2; the harness refuses agent-infra c-r2 without it).
  const legacy = target === 'agent-infra' && (mode === 'graph' || mode === 'c-r2');
  const privateSample = target === 'agent-infra' && mode === 'performance';
  // Ruling 112 finding 1: on the private route no harness output reaches pod stdout.
  const harnessOutput = route.profile
    ? '> /scratch/results/run.log 2>&1'
    : '2>&1 | tee /scratch/results/run.log';
  const scenario = mode === 'graph' || ['c-r2', 'allocation', 'read-timing'].includes(mode);
  const phaseSnapshots = mode === 'graph' || mode === 'c-r2';
  const stock = !perCheck || mode === 'c-r2' || mode === 'cases';
  const harness = `./codegraph-linux-x64/node scripts/test-shared-graph.mjs --cli ./codegraph-linux-x64/bin/codegraph --scratch /scratch/results --fixture full --repo '${target}.git' --from ${fromArgument}`;
  const pair = `${harness} --to ${toArgument}`;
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
  // The c-r3 init deadline counts from the pod's start. The Legion Job reads the clock just before its commands;
  // the private envelope reads it into route_started before keygen, so its input wait counts as spent.
  const cR3Start = route.profile ? '$route_started' : '$(date +%s)';
  const perCheckCommand = {
    'c-r2': `${pair} --part c-r2 --scenario ./scenario.json --stock-cli ./stock-1.6.7/bin/codegraph${legacy ? ' --legacy-cli ./stock-1.6.4/bin/codegraph' : ''} \\\n  ${harnessOutput} || status=$?`,
    allocation: `${pair} --part allocation --scenario ./scenario.json \\\n  ${harnessOutput} || status=$?`,
    'read-timing': `${pair} --part read-timing --scenario ./scenario.json \\\n  ${harnessOutput} || status=$?`,
    seal: `${harness} --part seal \\\n  ${harnessOutput} || status=$?`,
    // The case list arrives as `${target}.cases.json`; it names each case's base and merge.
    cases: `./codegraph-linux-x64/node scripts/test-shared-graph.mjs --cli ./codegraph-linux-x64/bin/codegraph --scratch /scratch/results --part cases --repo '${target}.git' --cases ./cases.json --stock-cli ./stock-1.6.7/bin/codegraph \\
  ${harnessOutput} || status=$?`,
    'c-r3': `c_r3_end=$(( ${cR3Start} + ${perCheckDeadlines['c-r3'] - cR3CollectionMargin} ))
{ ${harness} --part seal --seal-output ${sealedStore} --sealed-release-sha ${archiveSha256} \\
  && ${harness} --part init --sealed-store ${sealedStore} --sealed-release-sha ${archiveSha256} --strace ${tracer.path} --init-deadline "$(( c_r3_end - $(date +%s) ))"; \\
  } ${harnessOutput} || status=$?`,
  };
  const legacyCommand = `./codegraph-linux-x64/node scripts/test-shared-graph.mjs \\
  --cli ./codegraph-linux-x64/bin/codegraph --scratch /scratch/results \\
  --fixture full --repo '${target}.git' --from ${fromArgument} --to ${toArgument} \\
  --stock-cli ./stock-1.6.7/bin/codegraph \\
  ${mode === 'graph' ? `--part graph --scenario ./scenario.json${legacy ? ' --legacy-cli ./stock-1.6.4/bin/codegraph' : ''}` : `--performance${mode === 'measure-first' ? ' --measure-first' : ''}${privateSample ? ' --edit-sample ./agent-infra.edits-v1.json --old-edit-sample ./agent-infra.old-edits-v1.json' : ''}`} \\
  ${harnessOutput} || status=$?`;
  const command = perCheck ? perCheckCommand[mode] : legacyCommand;
  const build = pod.spec.containers.find(({ name }) => name === 'build');
  assert.deepEqual(build.command, ['/bin/bash', '-c']);
  if (route.profile) {
    // backoffLimit 0: one pod per Job, so one input key and one input object.
    job.spec.backoffLimit = 0;
    for (const labels of [job.metadata.labels, pod.metadata.labels]) labels['theorem.dev/private-route'] = route.profile;
    for (const { name } of build.env ?? []) {
      assert(!routeEnvironment.includes(name), `the template already sets ${name}, which the private route sets`);
    }
    build.env = [
      ...(build.env ?? []),
      { name: 'POD_NAME', valueFrom: { fieldRef: { fieldPath: 'metadata.name' } } },
      { name: 'POD_UID', valueFrom: { fieldRef: { fieldPath: 'metadata.uid' } } },
      { name: 'ROUTE_RUN', value: route.run },
      { name: 'ROUTE_INPUT', value: input },
      { name: 'ROUTE_OUTPUT', value: output },
      // The collector certificate is public; its key stays in the session's private scratch.
      { name: 'COLLECTOR_CERT_PEM', value: route.collectorCertificate },
    ];
    const archives = ['codegraph-linux-x64.tar.gz', 'harness.tgz', `${target}.git.tgz`,
      ...(stock ? ['stock-1.6.7.tgz'] : []), ...(legacy ? ['stock-1.6.4.tgz'] : [])];
    // D7: the private account has no Build I/O read, so the c-r3 Job's pinned tracer travels as one more
    // encrypted input file; the pod checks it against the pinned sha256 before it extracts anything.
    const tracerInput = mode === 'c-r3' ? tracer : null;
    const files = [...archives, ...(scenario ? [`${target}.scenario.json`] : []), ...(caseList ? [caseList] : []),
      ...(privateSample ? ['agent-infra.edits-v1.json', 'agent-infra.old-edits-v1.json'] : []),
      ...(tracerInput ? ['strace-debian-amd64.tar.gz'] : []), ...(pinned ? [pinned.file] : []), 'canary.txt'];
    const rehearsalRun = route.profile === 'rehearsal';
    build.args = [envelopeScript({
      target, mode, head, archiveSha256, a, b, route, archives, files, scenario, phaseSnapshots, command, tracer: tracerInput,
      pinsFile: pinned?.file ?? null, pinsRepository: pinned?.repository ?? null, caseList,
      rehearsalFrom: rehearsalRun && pinned ? route.from : null, origin: rehearsalRun ? rehearsalOrigin : null,
    })];
  } else {
    build.args = [`set -euo pipefail
mkdir -p /scratch/work /scratch/tmp /scratch/results
cd /scratch/work
export TMPDIR=/scratch/tmp HOME=/scratch/work
for tool in git tar flock du sha256sum; do command -v "$tool"; done
${mode === 'cases'
    // A cases Job reads its commits from the case list, not the fixture pins.
    ? `printf 'Candidate %s; fixture %s; mode %s\\n' '${head}' '${target}' '${mode}'`
    : `printf 'Candidate %s; fixture %s: %s to %s; mode %s\\n' '${head}' '${target}' '${a}' '${b}' '${mode}'`}
archives=(codegraph-linux-x64.tar.gz harness.tgz '${target}.git.tgz'${stock ? ' stock-1.6.7.tgz' : ''})
for archive in "\${archives[@]}"; do gcloud storage cp '${input}/'"$archive" .; done
printf '%s  %s\\n' '${archiveSha256}' codegraph-linux-x64.tar.gz | sha256sum -c -
for archive in "\${archives[@]}"; do tar -xzf "$archive"; done
${scenario ? `gcloud storage cp '${input}/${target}.scenario.json' ./scenario.json` : ''}
${mode === 'cases' ? `gcloud storage cp '${input}/${target}.cases.json' ./cases.json${target === privatePinsTarget ? ''
    : `\nprintf 'Case list %s sha256 %s\\n' '${target}.cases.json' "$(sha256sum < cases.json | cut -d' ' -f1)"`}` : ''}
${mode === 'c-r3' ? tracerSetup : ''}

status=0
${command}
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
  }
  console.log(JSON.stringify(job));
}

// The pod side of the private route (contract, Pod side). Every private step runs inside a block whose stdout
// and stderr go only to /scratch/private/route.log; the pod prints only INPUT_CERT, PRIVATE_STEP_FAILED <step>,
// RESULT_OBJECT and Harness exit. No plaintext object is written to any bucket.
// Agent Infrastructure (pinsFile): the fixture pair comes only from the decrypted pins file (decision O1, ruling 212).
// Its cases Job (caseList) takes no pair: the harness reads each case from the decrypted case list.
// The codegraph rehearsal (D8): its commit comes from its own pins file, where it must be rehearsalFrom, and the
// extracted clone's origin must be exactly `origin`.
function envelopeScript({ target, mode, head, archiveSha256, a, b, route, archives, files, scenario, phaseSnapshots, command, tracer, pinsFile, pinsRepository, caseList, rehearsalFrom, origin }) {
  const quoted = names => names.map(name => `'${name}'`).join(' ');
  return `set -euo pipefail
# The pod's clock at script start, before keygen and the input wait (the c-r3 init deadline counts from it).
route_started=$(date +%s)
umask 077
mkdir -m 700 /scratch/private
route_files=(${quoted(files)})
route_archives=(${quoted(archives)})
route_archive_sha256='${archiveSha256}'
route_state=/scratch/private/state
route_input_url=\${ROUTE_INPUT:-}\${POD_UID:-}/inputs.p7m
route_input_object=\${route_input_url#gs://*/}
route_output_url=\${ROUTE_OUTPUT:-}\${POD_UID:-}/results.p7m
route_input_failed=
route_output_failed=
route_failures=()

# Run one step in a subshell with errexit on; its status lands in route_status.
route_attempt() {
  set +e
  ( set -e; "$1" )
  route_status=$?
  set -e
}
# Input steps stop at the first failure; output steps (package, encrypt, upload) run whatever happened before.
route_input() {
  [ -z "$route_input_failed" ] || return 0
  route_attempt "$2"
  if [ "$route_status" -ne 0 ]; then route_input_failed=$1; route_failures+=("$1"); fi
}
route_output() {
  [ -z "$route_output_failed" ] || return 0
  route_attempt "$2"
  if [ "$route_status" -ne 0 ]; then route_output_failed=$1; route_failures+=("$1"); fi
}
route_sha256() {
  local digest
  digest=$(sha256sum < "$1")
  printf '%s' "\${digest%% *}"
}
route_check_env() {
  local uid='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  local name='^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$'
  local poll='^[0-9]+([.][0-9]+)?$' wait='^[1-9][0-9]*$'
  [[ $POD_UID =~ $uid && $POD_NAME =~ $name ]]
  [[ $ROUTE_RUN == '${route.run}' && $ROUTE_INPUT == '${route.input}' && $ROUTE_OUTPUT == '${route.output}' ]]
  [[ \${ROUTE_POLL_SECONDS:-10} =~ $poll && \${ROUTE_WAIT_SECONDS:-1800} =~ $wait ]]
}
route_keygen() {
  route_check_env
  for tool in openssl gcloud curl sha256sum tar gzip od base64 stat; do command -v "$tool"; done
  openssl req -x509 -newkey rsa:3072 -noenc -days 2 -subj "/CN=$POD_UID" \\
    -keyout /scratch/private/input.key -out /scratch/private/input.pem
  base64 -w 0 /scratch/private/input.pem > "$route_state/input-cert"
}
route_wait() {
  local deadline=$((SECONDS + \${ROUTE_WAIT_SECONDS:-1800}))
  until gcloud storage objects describe "$route_input_url" '--format=json(name,generation,size)' > "$route_state/input.json"; do
    (( SECONDS < deadline ))
    sleep "\${ROUTE_POLL_SECONDS:-10}"
  done
}
# route_pin <object JSON> <object name>: the name must match; sets route_generation and route_size. Each check
# returns on its own, so a caller may test route_pin in a condition (where bash ignores errexit).
route_pin() {
  local json re_name='"name": *"([^"]*)"'
  local re_generation='"generation": *"?([1-9][0-9]*)"?[,}[:space:]]' re_size='"size": *"?([0-9]+)"?[,}[:space:]]'
  json=$(< "$1") || return 1
  [[ $json =~ $re_name ]] || return 1
  [[ \${BASH_REMATCH[1]} == "$2" ]] || return 1
  [[ $json =~ $re_generation ]] || return 1
  route_generation=\${BASH_REMATCH[1]}
  [[ $json =~ $re_size ]] || return 1
  route_size=\${BASH_REMATCH[1]}
}
route_download() {
  route_pin "$route_state/input.json" "$route_input_object"
  gcloud storage cp "$route_input_url#$route_generation" /scratch/private/inputs.p7m
  [[ $(stat -c %s /scratch/private/inputs.p7m) == "$route_size" ]]
  printf '%s' "$route_generation" > "$route_state/input-generation"
  route_sha256 /scratch/private/inputs.p7m > "$route_state/input-sha256"
}
# CMS AuthEnvelopedData: a DER SEQUENCE, then the OID id-smime-ct-authEnvelopedData (1.2.840.113549.1.9.16.1.23).
# OpenSSL also decrypts plain EnvelopedData, which does not authenticate its content.
route_auth_envelope() {
  local hex length count=0
  hex=$(od -An -v -tx1 -N 24 "$1")
  hex=\${hex//[[:space:]]/}
  [[ \${hex:0:2} == 30 ]]
  length=$((16#\${hex:2:2}))
  if (( length > 128 )); then count=$((length - 128)); fi
  (( length != 128 && count <= 4 ))
  [[ \${hex:$((4 + 2 * count)):26} == 060b2a864886f70d0109100117 ]]
}
route_envelope() {
  route_auth_envelope /scratch/private/inputs.p7m
}
route_decrypt() {
  local status=0
  openssl cms -decrypt -binary -inform DER -in /scratch/private/inputs.p7m \\
    -recip /scratch/private/input.pem -inkey /scratch/private/input.key -out /scratch/private/inputs.tar || status=$?
  rm -f /scratch/private/input.key
  if [ "$status" -ne 0 ]; then rm -f /scratch/private/inputs.tar; return "$status"; fi
  route_sha256 /scratch/private/inputs.tar > "$route_state/plain-sha256"
}
# inputs.tar holds manifest.json and exactly this mode's input files: top-level regular files, each once.
route_manifest() {
  local name line names listing manifest files size digest count=0 entries
  local member='^[A-Za-z0-9][A-Za-z0-9._-]*$'
  local header='^[{]"route":"t2b-private-route-v1","run":"([a-z0-9-]+)","podUid":"([0-9a-f-]+)","files":[{](.*)[}][}]$'
  local file='^"([A-Za-z0-9._-]+)":[{]"size":(0|[1-9][0-9]*),"sha256":"([0-9a-f]{64})"[}](,(.+))?$'
  local -A expected=() seen=() listed=()
  for name in manifest.json "\${route_files[@]}"; do expected[$name]=1; done
  names=$(tar -tf /scratch/private/inputs.tar)
  while IFS= read -r name; do
    [[ $name =~ $member && -n \${expected[$name]+set} && -z \${seen[$name]+set} ]]
    seen[$name]=1
  done <<< "$names"
  (( \${#seen[@]} == \${#expected[@]} ))
  listing=$(tar -tvf /scratch/private/inputs.tar)
  while IFS= read -r line; do
    [[ $line == -* ]]
    count=$((count + 1))
  done <<< "$listing"
  (( count == \${#expected[@]} ))
  tar -xf /scratch/private/inputs.tar -C /scratch/private/inputs --no-same-owner --no-same-permissions
  shopt -s nullglob dotglob
  entries=(/scratch/private/inputs/*)
  (( \${#entries[@]} == \${#expected[@]} ))
  for name in "\${!expected[@]}"; do [[ -f /scratch/private/inputs/$name && ! -L /scratch/private/inputs/$name ]]; done
  manifest=$(< /scratch/private/inputs/manifest.json)
  manifest=\${manifest//[[:space:]]/}
  [[ $manifest =~ $header ]]
  [[ \${BASH_REMATCH[1]} == "$ROUTE_RUN" && \${BASH_REMATCH[2]} == "$POD_UID" ]]
  files=\${BASH_REMATCH[3]}
  while [ -n "$files" ]; do
    [[ $files =~ $file ]]
    name=\${BASH_REMATCH[1]} size=\${BASH_REMATCH[2]} digest=\${BASH_REMATCH[3]} files=\${BASH_REMATCH[5]}
    [[ $name != manifest.json && -n \${expected[$name]+set} && -z \${listed[$name]+set} ]]
    listed[$name]=1
    [[ $(stat -c %s "/scratch/private/inputs/$name") == "$size" ]]
    [[ $(route_sha256 "/scratch/private/inputs/$name") == "$digest" ]]
  done
  (( \${#listed[@]} == \${#expected[@]} - 1 ))
  [[ $(route_sha256 /scratch/private/inputs/codegraph-linux-x64.tar.gz) == "$route_archive_sha256" ]]
${tracer ? `  [[ $(route_sha256 /scratch/private/inputs/strace-debian-amd64.tar.gz) == '${tracer.sha256}' ]]\n` : ''}}
# canary.txt stays in /scratch/private/inputs: the pod never reads it.${pinsFile ? ` The pins file stays there too.` : ''}
route_extract() {
  local name archive
  for name in "\${route_files[@]}"; do
    if [[ $name != canary.txt${pinsFile ? ` && $name != '${pinsFile}'` : ''} ]]; then mv "/scratch/private/inputs/$name" "/scratch/work/$name"; fi
  done
  for archive in "\${route_archives[@]}"; do tar -xzf "$archive"; done
${scenario ? `  mv '${target}.scenario.json' ./scenario.json\n` : ''}${caseList ? `  mv '${caseList}' ./cases.json\n` : ''}${tracer ? `  # c-r3 mapping tracer: the pinned archive, checked in route_manifest
  mkdir tracer
  tar --no-same-owner -xzf strace-debian-amd64.tar.gz -C tracer
  ./tracer/bin/strace -V
  python3 -V
` : ''}}
${pinsFile ? `# The fixture pair: the pins file is JSON with a top-level entry for ${pinsRepository}, and the file holds exactly one
# "from" and one "to". python3 reads it as the harness's loader does and prints that entry's pair or nothing, so a
# refusal carries no value; each of the two must be 40 lowercase hex. The pair stays in shell variables and reaches
# only the harness arguments; the harness checks it against the same file.
route_pins() {
  local pair re_pair='^([0-9a-f]{40}) ([0-9a-f]{40})$'
  pair=$(python3 -I - "$CODEGRAPH_PRIVATE_PINS" '${pinsRepository}' <<'ROUTE_PINS'
import json, sys
try:
    text = open(sys.argv[1], encoding="utf-8").read()
    entry = json.loads(text)[sys.argv[2]]
    pair = [entry["from"], entry["to"]]
    bare = "".join(text.split())
    ok = bare.count('"from":') == 1 and bare.count('"to":') == 1
except Exception:
    ok = False
if not ok:
    sys.exit(1)
print(pair[0], pair[1])
ROUTE_PINS
  )
  [[ $pair =~ $re_pair ]]
  route_from=\${BASH_REMATCH[1]}
  route_to=\${BASH_REMATCH[2]}
${rehearsalFrom ? `  # D8: the rehearsal pins only its public canary commit, --rehearsal-from, as both "from" and "to".
  [[ $route_from == '${rehearsalFrom}' && $route_to == '${rehearsalFrom}' ]]
` : ''}}
` : ''}${origin ? `# D8: the rehearsal admits only its public origin. The harness names the repository by the supplied clone's
# remote.origin.url, read as below; that value must be exactly the admitted URL. A refusal prints no value.
route_origin() {
  local url
  url=$(GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git -c core.hooksPath=/dev/null -C '${target}.git' config --local --get remote.origin.url)
  [[ $url == '${origin}' ]]
}
` : ''}route_harness() {
  local status=0${pinsFile ? ' route_from route_to' : ''}
  for tool in git tar flock du sha256sum${pinsFile ? ' python3' : ''}; do command -v "$tool"; done
${origin ? '  route_origin\n' : ''}${pinsFile ? `  export CODEGRAPH_PRIVATE_PINS='/scratch/private/inputs/${pinsFile}'
  route_pins
` : ''}${command}
  printf '%s' "$status" > "$route_state/harness-exit"
  (( status == 0 ))
}
route_package() {
  local out=/scratch/private/out name size digest entry files= separator= members=()
  local generation=null cipher=null plain=null failed=null status=1
  cp /scratch/private/route.log "$out/route.log"
  if [ -f /scratch/results/run.log ]; then cp /scratch/results/run.log "$out/run.log"; fi
  # Observation files sit at the top of the harness's scratch (and the c-r3 meter's
  # folder); the checkout, source clone, stores and bases beside them are private scratch.
  find /scratch/results -regextype posix-extended -type f \\
    -regex '/scratch/results/([^/]+|codegraph-shared-[^/]+/([^/]+|c-r3-meter/[^/]+))' \\( -name '*.parse' -o -name '*.json' -o -name '*.jsonl' -o -name '*.io' -o -name '*.stdout' -o -name '*.stderr' -o -name '*.strace' \\) -print0 \\
    | tar -czf "$out/observations.tgz" --null -T -
${phaseSnapshots ? `  find /scratch/results -type f -path '*-phases/*.db' -print0 | tar -cf - --null -T - | gzip -1 > "$out/phase-snapshots.tgz"\n` : ''}  for name in route.log run.log observations.tgz phase-snapshots.tgz; do
    if [ ! -f "$out/$name" ]; then continue; fi
    size=$(stat -c %s "$out/$name")
    digest=$(route_sha256 "$out/$name")
    printf -v entry '%s"%s":{"size":%s,"sha256":"%s"}' "$separator" "$name" "$size" "$digest"
    files+=$entry
    separator=,
    members+=("$name")
  done
  if [ -f "$route_state/input-generation" ]; then printf -v generation '"%s"' "$(< "$route_state/input-generation")"; fi
  if [ -f "$route_state/input-sha256" ]; then printf -v cipher '"%s"' "$(< "$route_state/input-sha256")"; fi
  if [ -f "$route_state/plain-sha256" ]; then printf -v plain '"%s"' "$(< "$route_state/plain-sha256")"; fi
  if [ -n "$route_input_failed" ]; then printf -v failed '"%s"' "$route_input_failed"; fi
  if [ -f "$route_state/harness-exit" ]; then status=$(< "$route_state/harness-exit"); fi
  printf '{"route":"t2b-private-route-v1","run":"%s","head":"%s","target":"%s","mode":"%s","pod":"%s","podUid":"%s","input":{"object":"%s","generation":%s,"sha256":%s,"plainSha256":%s},"harnessExit":%s,"failedStep":%s,"files":{%s}}\\n' \\
    "$ROUTE_RUN" '${head}' '${target}' '${mode}' "$POD_NAME" "$POD_UID" "$route_input_object" \\
    "$generation" "$cipher" "$plain" "$status" "$failed" "$files" > "$out/receipt.json"
  tar --format=gnu -cf /scratch/private/results.tar -C "$out" receipt.json "\${members[@]}"
}
route_encrypt() {
  printf '%s\\n' "$COLLECTOR_CERT_PEM" > /scratch/private/collector.pem
  openssl cms -encrypt -binary -aes-256-gcm -outform DER -in /scratch/private/results.tar \\
    -out /scratch/private/results.p7m /scratch/private/collector.pem
  route_auth_envelope /scratch/private/results.p7m
}
# Create-only upload (ifGenerationMatch=0) through the JSON API; the response names the generation it made.
# Review 12: a lost reply (a curl error), a 5xx or a 200 whose reply is unreadable may follow a committed create.
# Then the pod reads the object by its name, pins that generation, downloads it, and accepts it only when its
# bytes are the local results.p7m. A definite refusal (400, 401, 403, 404, 412) fails as it is.
route_upload() {
  local bucket object token code size
  route_check_env
  bucket=\${route_output_url#gs://}
  object=\${bucket#*/}
  bucket=\${bucket%%/*}
  size=$(stat -c %s /scratch/private/results.p7m)
  token=$(gcloud auth print-access-token)
  code=$(curl -sS -X POST -H "Authorization: Bearer $token" -H 'Content-Type: application/pkcs7-mime' \\
    --data-binary @/scratch/private/results.p7m -o "$route_state/upload.json" -w '%{http_code}' \\
    "https://storage.googleapis.com/upload/storage/v1/b/$bucket/o?uploadType=media&ifGenerationMatch=0&name=\${object//\\//%2F}") || code=000
  if [[ $code == 200 ]] && route_pin "$route_state/upload.json" "$object"; then
    [[ $route_size == "$size" ]]
  else
    [[ ! $code =~ ^(400|401|403|404|412)$ ]]
    gcloud storage objects describe "$route_output_url" '--format=json(name,generation,size)' > "$route_state/upload-recovery.json"
    route_pin "$route_state/upload-recovery.json" "$object"
    [[ $route_size == "$size" ]]
    gcloud storage cp "$route_output_url#$route_generation" /scratch/private/results-readback.p7m
    [[ $(route_sha256 /scratch/private/results-readback.p7m) == "$(route_sha256 /scratch/private/results.p7m)" ]]
  fi
  printf 'RESULT_OBJECT %s %s %s %s %s' "$bucket" "$object" "$route_generation" "$route_size" \\
    "$(route_sha256 /scratch/private/results.p7m)" > "$route_state/result"
}

{
  mkdir -m 700 "$route_state" /scratch/private/inputs /scratch/private/out
  mkdir -p /scratch/work /scratch/tmp /scratch/results
  cd /scratch/work
  export TMPDIR=/scratch/tmp HOME=/scratch/work
  ${pinsFile
    ? `printf 'Candidate %s; fixture %s: pins in %s; mode %s\\n' '${head}' '${target}' '${pinsFile}' '${mode}'`
    : caseList
      ? `printf 'Candidate %s; fixture %s: case list in %s; mode %s\\n' '${head}' '${target}' '${caseList}' '${mode}'`
      : `printf 'Candidate %s; fixture %s: %s to %s; mode %s\\n' '${head}' '${target}' '${a}' '${b ?? '-'}' '${mode}'`}
  route_input input-key route_keygen
} >> /scratch/private/route.log 2>&1
if [ -z "$route_input_failed" ]; then
  printf 'INPUT_CERT %s %s %s\\n' "$POD_NAME" "$POD_UID" "$(< "$route_state/input-cert")"
fi
{
  route_input input-wait route_wait
  route_input input-download route_download
  route_input input-envelope route_envelope
  route_input input-decrypt route_decrypt
  route_input input-manifest route_manifest
  route_input extract route_extract
  route_input harness route_harness
  rm -f /scratch/private/input.key
  route_output package route_package
  route_output encrypt route_encrypt
  route_output upload route_upload
} >> /scratch/private/route.log 2>&1
${route.leakControl ? `# Test-only control (--control leak-stdout, rehearsal only): the defect the canary check must catch.
if [ -f /scratch/private/inputs/canary.txt ]; then cat /scratch/private/inputs/canary.txt; fi
` : ''}for step in "\${route_failures[@]}"; do printf 'PRIVATE_STEP_FAILED %s\\n' "$step"; done
if [ -f "$route_state/result" ]; then printf '%s\\n' "$(< "$route_state/result")"; fi
status=1
if [ -f "$route_state/harness-exit" ]; then status=$(< "$route_state/harness-exit"); fi
printf 'Harness exit: %s\\n' "$status"
if [ "$status" -eq 0 ] && [ "\${#route_failures[@]}" -ne 0 ]; then status=1; fi
exit "$status"
`;
}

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
      'collector-cert': { type: 'string' },
      rehearsal: { type: 'boolean' },
      'rehearsal-from': { type: 'string' },
      control: { type: 'string' },
    },
    tokens: true,
  });
  const given = tokens.filter(({ kind }) => kind === 'option').map(({ name }) => name);
  const once = name => given.filter(option => option === name).length === 1;
  return target === 'agent-infra' ? privateRoute(values, given, once) : rehearsalRoute(values, given, once);
}

function privateRoute(values, given, once) {
  assert(!given.includes('control'), '--control leak-stdout is accepted only with the rehearsal profile (target codegraph)');
  assert(!given.includes('rehearsal') && !given.includes('rehearsal-from'),
    '--rehearsal and --rehearsal-from belong to the codegraph rehearsal target only');
  assert(given.length === 4 && ['service-account', 'input', 'output', 'collector-cert'].every(once),
    'agent-infra requires one each of --service-account, --input, --output and --collector-cert');
  assert(values['service-account'] === privateAccount, `--service-account must be ${privateAccount}`);
  const inputMatch = new RegExp(`^gs://theorem-codegraph-source/acceptance/(${runPattern})/$`).exec(values.input);
  assert(inputMatch, '--input must be gs://theorem-codegraph-source/acceptance/<run id>/ with a lowercase alphanumeric or hyphen run ID starting with a letter or digit');
  const [, run] = inputMatch;
  const repositoryId = privateRepositoryId('theorem-labs/agent-infra');
  const output = `gs://theorem-codegraph-bases-test/${harnessPrefix({
    host: 'github.com', owner: 'theorem-labs', name: 'agent-infra', repositoryId, run,
  })}`;
  assert(values.output === output, `--output must be ${output}`);
  return {
    profile: 'private', run, input: values.input, output, serviceAccount: privateAccount,
    collectorCertificate: collectorCertificate(values['collector-cert']),
  };
}

function rehearsalRoute(values, given, once) {
  assert(!given.includes('service-account'),
    '--service-account belongs to the private profile; the codegraph rehearsal keeps the template account');
  assert(once('rehearsal') && values.rehearsal === true, 'the codegraph target runs only as the rehearsal: give --rehearsal');
  for (const name of ['input', 'output', 'collector-cert', 'rehearsal-from']) {
    assert(once(name), `the codegraph rehearsal requires one --${name}`);
  }
  assert(given.length === 5 || (given.length === 6 && once('control')),
    'the codegraph rehearsal takes --rehearsal, --input, --output, --collector-cert, --rehearsal-from and at most one --control');
  const inputMatch = new RegExp(`^gs://theorem-build-io/in/infra/(${runPattern})/$`).exec(values.input);
  assert(inputMatch, '--input must be gs://theorem-build-io/in/infra/<run id>/ for the rehearsal');
  const [, run] = inputMatch;
  const output = `gs://theorem-build-io/out/infra/${run}/`;
  assert(values.output === output, `--output must be ${output}`);
  assert(/^[a-f0-9]{40}$/.test(values['rehearsal-from']), '--rehearsal-from must be a full 40-hex commit');
  assert(values.control === undefined || values.control === 'leak-stdout', '--control accepts only leak-stdout');
  return {
    profile: 'rehearsal', run, input: values.input, output, from: values['rehearsal-from'],
    leakControl: values.control === 'leak-stdout', collectorCertificate: collectorCertificate(values['collector-cert']),
  };
}

// The collector certificate is public and goes into the pod environment; a private key never may.
function collectorCertificate(file) {
  let pem;
  try {
    pem = readFileSync(file, 'utf8');
  } catch {
    assert.fail('--collector-cert must name a readable PEM certificate file');
  }
  assert(!pem.includes('PRIVATE KEY'), '--collector-cert holds a private key; give only the collector\'s public certificate');
  let certificate = false;
  if (/^-----BEGIN CERTIFICATE-----\n(?:[A-Za-z0-9+/=]{1,76}\n)+-----END CERTIFICATE-----\n?$/.test(pem)) {
    try {
      certificate = Boolean(new X509Certificate(pem));
    } catch {
      certificate = false;
    }
  }
  assert(certificate, '--collector-cert must hold exactly one PEM certificate');
  return pem;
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
