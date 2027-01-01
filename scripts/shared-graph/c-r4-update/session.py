#!/usr/bin/env python3
"""c-r4-update session driver (INFRA-6812, plan task t3s): renders, submits and collects the Jobs of one arm.

All Jobs go to the MultiKueue manager through `node scripts/shared-graph/cluster-job.cjs c-r4-update <spec>`,
after a server dry run that must name kueue.x-k8s.io/multikueue. State lives in a private directory (--state),
one JSON file per Job, so every command can be repeated: a Job that has a launch record is collected, not
resubmitted.

Commands:
  build-cli <commit>                      build the linux-x64 archive of one codegraph commit; prints cli.json
  stage-sources --clones <json>           upload the shallow sources (legion plaintext, agent-infra ciphertext)
  bases --cli <cli.json> --clones <json>  the base of each pinned commit (parents and fresh target indexes)
  parents --cli <cli.json>                wait for the bases; write parents-<cli>.json
  relay                                   stage each agent-infra pod's inputs, sealed to the key it printed
  updates --cli <cli.json> --arm <arm> --parents <json> --clones <json>
                                          the six updates, each on its pinned parent, with its named file
                                          (private/named.json, written from the oracle before the run)
  status                                  one line per Job in the state directory

Environment: KUBECONFIG naming the manager context (--context), gcloud credentials that may write
gs://theorem-build-io/in/infra/ and read out/infra/, and OMP_SESSION_ID.
"""
import argparse
import base64
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import uuid

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[2]
BUCKET = 'gs://theorem-build-io'
SESSION_TITLE = 'CodeGraph t3s c-r4-update'
IMAGE = ('us-west1-docker.pkg.dev/theorem-agent-infra/grade-mirror/google-cloud-cli'
         '@sha256:98c1ee595323614b2047419ac313080c65c033d166eca1f8d642ea6925d47a25')
UNZIP = f'{BUCKET}/in/infra/6812-t3-26750b4ef856809c015d12daeac23c6ac46e2a08/unzip_6.0-28+deb12u1_amd64.deb#1798519106778081'
SQLITE = f'{BUCKET}/in/infra/6812-t7b-prereqs-JZIC6t/sqlite-amalgamation-3500400.zip#1798511356945232'
UPDATE_DEADLINE = 2700

# The pinned updates of c-r4-update (architect decision 30): first commit, then three updates, each on the previous.
REPOS = {
    'legion': {
        'canonical': 'github.com/cybermonklabs/legion',
        'chain': ['629b2dfbb7c3309774e30eceecefb4d4df1e81eb', '7ed87997ed28', '8829b033b9ee', '854c264ee3aa8477c7c4077acd9e76796c06094d'],
    },
    'agent-infra': {
        'canonical': 'github.com/theorem-labs/agent-infra',
        'chain': ['3af40b0261f54a0ce197bf202792a33acae53064', '53f5b3b85229', 'ce31aaa01644e2c15b2efdc1be2bcc84689c35e3', '41fab5706eb5'],
    },
}


def now():
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())


def sh(*args, input=None, timeout=600, check=True):
    result = subprocess.run(args, input=input, capture_output=True, timeout=timeout)
    if check and result.returncode != 0:
        raise RuntimeError(f'{args[:3]}... exited {result.returncode}: {result.stderr.decode(errors="replace")[-2000:]}')
    return result.stdout


def load(path):
    return json.loads(Path(path).read_text())


def dump(path, obj):
    path = Path(path)
    part = path.with_name(path.name + '.part')
    part.write_text(json.dumps(obj, indent=2, sort_keys=True) + '\n')
    part.replace(path)


def sha256(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as stream:
        for block in iter(lambda: stream.read(1 << 20), b''):
            digest.update(block)
    return digest.hexdigest()


class Cluster:
    def __init__(self, context):
        self.context = context
        self.kubectl = ['kubectl', '--context', context, '-n', 'builds']

    def create(self, job_path):
        admitted = json.loads(sh(*self.kubectl, 'create', '--dry-run=server', '-f', str(job_path), '-o', 'json'))
        assert admitted['spec'].get('managedBy') == 'kueue.x-k8s.io/multikueue', 'the dry run did not reach the MultiKueue manager'
        created = json.loads(sh(*self.kubectl, 'create', '-f', str(job_path), '-o', 'json'))
        assert created['spec'].get('managedBy') == 'kueue.x-k8s.io/multikueue'
        return admitted, created

    def job(self, name):
        out = sh(*self.kubectl, 'get', 'job', name, '-o', 'json', check=False)
        return json.loads(out) if out.strip() else None


def gcs_upload(path, uri):
    sh('gcloud', 'storage', 'cp', '--if-generation-match=0', str(path), uri, timeout=3600)
    return gcs_pin(uri)


def gcs_pin(uri):
    meta = json.loads(sh('gcloud', 'storage', 'objects', 'describe', uri, '--format=json(name,generation,size,creation_time,crc32c_hash)'))
    assert str(meta['generation']).isdecimal() and int(meta['size']) >= 0, meta
    return {**meta, 'uri': f'{uri}#{meta["generation"]}'}


def gcs_list(prefix):
    out = sh('gcloud', 'storage', 'ls', '--json', prefix + '**', check=False, timeout=300)
    if not out.strip():
        return {}
    rows = json.loads(out)
    return {row['url'].split('#', 1)[0].removeprefix(f'{prefix}'): row for row in rows if row.get('type') == 'cloud_object'}


def gcs_get(uri, dest):
    sh('gcloud', 'storage', 'cp', uri, str(dest), timeout=3600)


def template(session):
    labels = {'owner': 'sjawhar', 'project': 'infra', 'theorem.dev/omp-session': session}
    return {
        'apiVersion': 'batch/v1', 'kind': 'Job',
        'metadata': {'namespace': 'builds', 'labels': dict(labels), 'annotations': {}},
        'spec': {
            'backoffLimit': 0, 'ttlSecondsAfterFinished': 86400, 'podReplacementPolicy': 'Failed',
            'podFailurePolicy': {'rules': [
                {'action': 'FailJob', 'onExitCodes': {'containerName': 'build', 'operator': 'NotIn', 'values': [0]}}]},
            'template': {
                'metadata': {'labels': {**labels, 'theorem.dev/cpu-qos': 'guaranteed'},
                             'annotations': {'size.theorem.dev/source': 'measured: c-r4-update arms; see t3s acceptance'}},
                'spec': {
                    'restartPolicy': 'Never', 'automountServiceAccountToken': False, 'terminationGracePeriodSeconds': 30,
                    'nodeSelector': {'cloud.google.com/compute-class': 'default'},
                    'securityContext': {'fsGroup': 1000},
                    'volumes': [{'name': 'scratch', 'ephemeral': {'volumeClaimTemplate': {'spec': {
                        'accessModes': ['ReadWriteOnce'], 'storageClassName': 'build-scratch',
                        'resources': {'requests': {'storage': '100Gi'}}}}}}],
                    'containers': [{
                        'name': 'build', 'image': IMAGE, 'command': ['/bin/bash', '-c'],
                        'volumeMounts': [{'name': 'scratch', 'mountPath': '/scratch'}],
                        'securityContext': {'allowPrivilegeEscalation': False, 'capabilities': {'drop': ['ALL']},
                                            'runAsNonRoot': True, 'runAsUser': 1000, 'runAsGroup': 1000,
                                            'seccompProfile': {'type': 'RuntimeDefault'}},
                    }],
                },
            },
        },
    }


def render(spec, state_dir):
    """Render one Job through cluster-job.cjs; returns the Job path."""
    directory = state_dir / spec['label']
    directory.mkdir(parents=True, exist_ok=True)
    spec_path = directory / 'spec.json'
    dump(spec_path, spec)
    job = sh('node', str(REPO_ROOT / 'scripts/shared-graph/cluster-job.cjs'), 'c-r4-update', str(spec_path),
             input=json.dumps(template(spec['session'])).encode())
    job_path = directory / 'job.json'
    job_path.write_bytes(job)
    return job_path


def files(*names):
    return {name: base64.b64encode((HERE / name).read_bytes()).decode() for name in names}


def submit(spec, state_dir, cluster):
    directory = state_dir / spec['label']
    launch = directory / 'launch.json'
    if launch.exists():
        return load(launch)
    assert not (directory / 'create-attempt').exists(), f'{spec["label"]}: a create was attempted; recover it before resubmitting'
    job_path = render(spec, state_dir)
    (directory / 'create-attempt').mkdir()
    admitted, created = cluster.create(job_path)
    dump(directory / 'admission.json', admitted)
    dump(directory / 'created.json', created)
    meta = created['metadata']
    record = {'job': meta['name'], 'uid': meta['uid'], 'created': meta['creationTimestamp'], 'label': spec['label'],
              'kind': spec['kind'], 'target': spec['target'], 'head': spec['head'], 'run': spec['run'],
              'deadline': spec['deadline'], 'submitted': now()}
    dump(launch, record)
    print(json.dumps(record), flush=True)
    return record


def outputs(record):
    prefix = f'{BUCKET}/out/infra/{record["run"]}/{record["job"]}/'
    return prefix, gcs_list(prefix)


def job_state(cluster, record):
    job = cluster.job(record['job'])
    if job is None:
        return 'gone'
    assert job['metadata']['uid'] == record['uid'], 'a different Job holds the name'
    for condition in job.get('status', {}).get('conditions', []):
        if condition['type'] in ('Complete', 'Failed') and condition['status'] == 'True':
            return condition['type']
    return 'running' if job.get('status', {}).get('active') else 'waiting'


def session_id():
    value = os.environ.get('OMP_SESSION_ID')
    assert value and re.fullmatch(r'[a-f0-9-]{36}', value), 'OMP_SESSION_ID names the session on every Job'
    return value


def build_cli(args, state_dir, cluster):
    head = args.commit
    assert re.fullmatch(r'[a-f0-9]{40}', head)
    label = f'cli-{head[:8]}'
    run = f'6812-t3s-cr4-cli-{head[:8]}'
    directory = state_dir / label
    directory.mkdir(parents=True, exist_ok=True)
    source_record = directory / 'source.json'
    if not source_record.exists():
        archive = sh('git', '-C', args.clone, 'archive', '--format=tar.gz', head, timeout=600)
        assert sh('git', 'get-tar-commit-id', input=gzip.decompress(archive)).decode().strip() == head
        local = directory / 'source.tar.gz'
        local.write_bytes(archive)
        pinned = gcs_upload(local, f'{BUCKET}/in/infra/{run}/source.tar.gz')
        dump(source_record, {**pinned, 'sha256': sha256(local)})
        local.unlink()
    source = load(source_record)
    spec = {'kind': 'build-cli', 'target': 'codegraph', 'head': head, 'run': run, 'label': label,
            'session': session_id(), 'title': f'{SESSION_TITLE}: CLI archive {head[:8]}',
            'deadline': 3600, 'scratchGiB': 30, 'cpu': '6', 'memory': '24Gi',
            'env': {'CR4_SOURCE_ARCHIVE': source['uri'], 'CR4_SOURCE_SHA': source['sha256'], 'CR4_UNZIP': UNZIP,
                    'CR4_SQLITE': SQLITE, 'HOME': '/scratch/home', 'TMPDIR': '/scratch/tmp', 'CI': '1'},
            'files': files('build-cli.sh', 'upload.py'), 'entry': '/bin/bash /scratch/build-cli.sh'}
    record = submit(spec, state_dir, cluster)
    while True:
        state = job_state(cluster, record)
        prefix, objects = outputs(record)
        if 'codegraph-linux-x64.tar.gz' in {name.rsplit('/', 1)[-1] for name in objects} and state == 'Complete':
            break
        if state in ('Failed', 'gone'):
            raise SystemExit(f'{label}: Job {record["job"]} {state}; evidence under {prefix}')
        time.sleep(30)
    archive_name, = [name for name in objects if name.endswith('/codegraph-linux-x64.tar.gz')]
    checksum_name, = [name for name in objects if name.endswith('/release.sha256')]
    with tempfile.TemporaryDirectory(dir=state_dir) as tmp:
        gcs_get(prefix + checksum_name, Path(tmp) / 'release.sha256')
        digest = (Path(tmp) / 'release.sha256').read_text().split()[0]
        gcs_get(prefix + archive_name, Path(tmp) / 'cli.tgz')
        assert sha256(Path(tmp) / 'cli.tgz') == digest, 'archive differs from its checksum'
    archive = gcs_pin(prefix + archive_name)
    cli = {'head': head, 'archive': archive['uri'], 'sha256': digest, 'size': int(archive['size']),
           'job': record['job'], 'uid': record['uid']}
    dump(directory / 'cli.json', cli)
    print(json.dumps(cli))
    return cli

# ---------------------------------------------------------------- operator side of the arm (base, relay, update)

SOURCE_RUN = '6812-t3s-cr4-src'
WORKERS = ('gke_theorem-agent-infra_us-central1_theorem-us-central1', 'gke_theorem-agent-infra_us-west1_dispatch')
JOB_FILES = ('job.sh', 'cr4pod.py', 'update-driver.mjs', 'watcher.mjs', 'oracle.py', 'measure.mjs', 'equality.mjs', 'phase-preload.cjs')
# An update Job: staging, the 2,700 s update, then the output's sizes and its row equality with the fresh full build.
UPDATE_JOB_DEADLINE = 10800
UPDATE_SCRATCH_GIB = 160
CPU_PROFILE_US = 50_000


def short(repo):
    return {'legion': 'lg', 'agent-infra': 'ai'}[repo]


def private_dir(state_dir):
    directory = state_dir / 'private'
    directory.mkdir(mode=0o700, exist_ok=True)
    return directory


def collector(state_dir):
    """The collector pair: agent-infra outputs are sealed to collector.pem; the key never leaves this pod."""
    directory = private_dir(state_dir)
    cert, key = directory / 'collector.pem', directory / 'collector.key'
    if not cert.exists():
        sh('openssl', 'req', '-x509', '-newkey', 'rsa:3072', '-noenc', '-days', '7',
           '-subj', '/CN=INFRA-6812-t3s-c-r4-update-collector', '-keyout', str(key), '-out', str(cert))
    return cert, key


def cms_seal(plain, cert):
    return sh('openssl', 'cms', '-encrypt', '-binary', '-aes-256-gcm', '-outform', 'DER', str(cert), input=plain)


def cms_open(envelope, cert, key):
    return sh('openssl', 'cms', '-decrypt', '-binary', '-inform', 'DER', '-recip', str(cert), '-inkey', str(key), input=envelope)


def ctr(src, dst, key, iv):
    sh('openssl', 'enc', '-aes-256-ctr', '-K', key, '-iv', iv, '-in', str(src), '-out', str(dst))


def stage_sources(args, state_dir):
    """Upload each repository's shallow source (the .git of a clone holding the four pinned commits, depth 1).
    legion is plaintext in in/infra/; agent-infra is a bulk ciphertext whose key stays in the private state."""
    record_path = private_dir(state_dir) / 'sources.json'
    record = load(record_path) if record_path.exists() else {}
    clones = load(args.clones)
    for repo in args.repos.split(','):
        if repo in record:
            continue
        clone = Path(clones[repo])
        for index, commit in enumerate(REPOS[repo]['chain']):
            resolved = sh('git', '-C', str(clone), 'rev-parse', '--verify', f'refs/heads/c{index}^{{commit}}').decode().strip()
            assert resolved.startswith(commit), f'{repo} c{index} is {resolved}, not {commit}'
        with tempfile.TemporaryDirectory(dir=private_dir(state_dir)) as tmp:
            archive = Path(tmp) / 'src.tgz'
            sh('tar', '-C', str(clone), '-czf', str(archive), '.git', timeout=1800)
            digest = sha256(archive)
            if repo == 'agent-infra':
                key, iv = os.urandom(32).hex(), os.urandom(16).hex()
                enc = Path(tmp) / 'src.tgz.enc'
                ctr(archive, enc, key, iv)
                pinned = gcs_upload(enc, f'{BUCKET}/in/infra/{SOURCE_RUN}/{repo}-src.tgz.enc')
                record[repo] = {'uri': pinned['uri'], 'key': key, 'iv': iv, 'sha256': digest, 'size': archive.stat().st_size}
            else:
                pinned = gcs_upload(archive, f'{BUCKET}/in/infra/{SOURCE_RUN}/{repo}-src.tgz')
                record[repo] = {'uri': pinned['uri'], 'sha256': digest, 'size': archive.stat().st_size}
        dump(record_path, record)
        print(repo, record[repo]['uri'], flush=True)
    return record


def job_spec(kind, repo, commit, cli, state_dir, sources, **extra):
    cert, _ = collector(state_dir)
    label = f'{ {"base": "b", "update": "u", "oracle": "o"}[kind]}{short(repo)}-{commit[:8]}-{cli["head"][:6]}{extra.pop("suffix", "")}'
    env = {'CR4_REPO': REPOS[repo]['canonical'], 'CR4_COMMIT': commit, 'CR4_CLI_URI': cli['archive'], 'CR4_CLI_SHA': cli['sha256'],
           'HOME': '/scratch/home', 'TMPDIR': '/scratch/tmp',
           # The engine's 60 s main-thread watchdog killed a Legion base build after 11,242 s (blg-629b2dfb-0aeffa-r3).
           'CODEGRAPH_NO_WATCHDOG': '1'}
    if repo == 'agent-infra':
        env.update({'CR4_PRIVATE': 'ciphertext', 'CR4_COLLECTOR_CERT': base64.b64encode(cert.read_bytes()).decode()})
    else:
        env.update({'CR4_SOURCE_URI': sources[repo]['uri'], 'CR4_SOURCE_SHA': sources[repo]['sha256']})
    env.update(extra.pop('env', {}))
    deadline = extra.pop('deadline', None) or {'base': 14400, 'oracle': 7200}.get(kind, 5400)
    return {'kind': kind, 'target': repo, 'head': cli['head'], 'run': f'6812-t3s-cr4-{cli["head"][:8]}', 'label': label,
            'session': session_id(), 'title': f'{SESSION_TITLE}: {kind} {repo} {commit[:8]}', 'deadline': deadline,
            'scratchGiB': extra.pop('scratchGiB', 80), 'cpu': '4', 'memory': extra.pop('memory', '16Gi'), 'env': env, 'files': files(*JOB_FILES),
            'entry': '/bin/bash /scratch/job.sh', **extra}


def bases(args, state_dir, cluster):
    cli = load(args.cli)
    sources = load(private_dir(state_dir) / 'sources.json')
    for repo in args.repos.split(','):
        for commit in REPOS[repo]['chain']:
            full = sh('git', '-C', str(Path(load(args.clones)[repo])), 'rev-parse', f'{commit}^{{commit}}').decode().strip()
            submit(job_spec('base', repo, full, cli, state_dir, sources, suffix=args.suffix, deadline=args.deadline,
                            memory=args.memory), state_dir, cluster)


def worker_pod(job_name):
    for context in WORKERS:
        out = sh('kubectl', '--context', context, '-n', 'builds', 'get', 'pods', '-l', f'batch.kubernetes.io/job-name={job_name}',
                 '-o', 'json', check=False)
        pods = json.loads(out)['items'] if out.strip() else []
        for pod in pods:
            if pod['status'].get('phase') in ('Running', 'Succeeded', 'Failed'):
                return context, pod
    return None, None


def pod_cert(context, pod):
    name, uid = pod['metadata']['name'], pod['metadata']['uid']
    logs = sh('kubectl', '--context', context, '-n', 'builds', 'logs', name, '-c', 'build', check=False).decode(errors='replace')
    rows = [line.split() for line in logs.splitlines() if ' INPUT_CERT ' in f' {line}' or line.startswith('INPUT_CERT ')]
    rows = [row for row in rows if len(row) == 4 and row[0] == 'INPUT_CERT']
    if not rows:
        return None
    assert len(rows) == 1 and rows[0][1:3] == [name, uid], 'the pod log names another pod'
    pem = base64.b64decode(rows[0][3], validate=True)
    with tempfile.NamedTemporaryFile(suffix='.pem') as handle:
        handle.write(pem)
        handle.flush()
        subject = sh('openssl', 'x509', '-in', handle.name, '-noout', '-subject', '-nameopt', 'RFC2253').decode().strip()
    assert subject == f'subject=CN={uid}', 'the certificate does not name the pod'
    return pem


def parent_key(state_dir, label):
    """Unwrap the bulk key of a base Job's agent-infra output with the collector key."""
    cert, key = collector(state_dir)
    record = load(state_dir / label / 'launch.json')
    prefix, objects = outputs(record)
    name, = [n for n in objects if n.endswith('/base.tar.gz.key.p7m')]
    with tempfile.TemporaryDirectory(dir=private_dir(state_dir)) as tmp:
        gcs_get(prefix + name, Path(tmp) / 'k.p7m')
        sealed = json.loads(cms_open((Path(tmp) / 'k.p7m').read_bytes(), cert, key))
    assert sealed['job'] == record['job'], 'the base key names another Job'
    sealed['uri'] = f'{BUCKET}/{sealed["object"]}#{sealed["generation"]}'
    return sealed


def relay(args, state_dir, cluster):
    """Stage the agent-infra inputs of each started pod: the input key sealed to the certificate the pod printed."""
    sources = load(private_dir(state_dir) / 'sources.json')
    while True:
        pending = 0
        for launch in sorted(state_dir.glob('*/launch.json')):
            record = load(launch)
            directory = launch.parent
            if record['target'] != 'agent-infra' or (directory / 'relayed.json').exists():
                continue
            if job_state(cluster, record) in ('Complete', 'Failed', 'gone'):
                continue
            pending += 1
            context, pod = worker_pod(record['job'])
            if pod is None:
                continue
            pem = pod_cert(context, pod)
            if pem is None:
                continue
            uid = pod['metadata']['uid']
            spec = load(directory / 'spec.json')
            inputs = {'source': {k: sources['agent-infra'][k] for k in ('uri', 'key', 'iv', 'sha256', 'size')}}
            if record['kind'] == 'update':
                inputs['parent'] = {k: v for k, v in parent_key(state_dir, spec['parentLabel']).items() if k in ('uri', 'key', 'iv', 'sha256', 'size')}
                inputs['named'] = {'value': load(private_dir(state_dir) / 'named.json')[spec['update']]['path']}
                if spec.get('targetLabel'):
                    # The fresh full build of the target, read after the update for row equality.
                    inputs['target'] = {k: v for k, v in parent_key(state_dir, spec['targetLabel']).items() if k in ('uri', 'key', 'iv', 'sha256', 'size')}
            staged = {}
            with tempfile.TemporaryDirectory(dir=private_dir(state_dir)) as tmp:
                cert = Path(tmp) / 'pod.pem'
                cert.write_bytes(pem)
                for name, body in inputs.items():
                    sealed = Path(tmp) / f'{name}.key.p7m'
                    sealed.write_bytes(cms_seal(json.dumps({**body, 'name': name, 'job': record['job'], 'podUid': uid}).encode(), cert))
                    staged[name] = gcs_upload(sealed, f'{BUCKET}/in/infra/{record["run"]}/{record["job"]}/{uid}/{name}.key.p7m')
            dump(directory / 'relayed.json', {'pod': pod['metadata']['name'], 'uid': uid, 'context': context, 'staged': staged, 'at': now()})
            print(f'{now()} relayed {record["job"]} pod {uid}', flush=True)
        if pending == 0 or args.once:
            return
        time.sleep(15)


def base_outputs(state_dir, cluster, label):
    pinned = state_dir / label / 'base.json'
    if pinned.exists():
        # Read once when its Job was Complete: the Job may since be gone (TTL), its outputs stay pinned by generation.
        return 'Complete', load(pinned)
    record = load(state_dir / label / 'launch.json')
    state = job_state(cluster, record)
    prefix, objects = outputs(record)
    names = {n.rsplit('/', 1)[-1]: n for n in objects}
    if state != 'Complete' or 'base.json' not in names:
        return state, None
    pod_dir = names['base.json'].rsplit('/', 1)[0]
    with tempfile.TemporaryDirectory(dir=state_dir) as tmp:
        gcs_get(prefix + names['base.json'], Path(tmp) / 'base.json')
        base = load(Path(tmp) / 'base.json')
    data = 'base.tar.gz.enc' if record['target'] == 'agent-infra' else 'base.tar.gz'
    base['uri'] = gcs_pin(f'{prefix}{pod_dir}/{data}')['uri']
    base.update({'job': record['job'], 'uid': record['uid'], 'label': label})
    dump(pinned, base)
    return state, base


def parents(args, state_dir, cluster):
    """Wait for the base Jobs; write parents.json (repo -> commit -> pinned generation) once all are complete."""
    cli = load(args.cli)
    while True:
        result, waiting = {}, []
        for repo in args.repos.split(','):
            for commit in REPOS[repo]['chain']:
                # The first submission and any retry (a label suffix, as `bases --suffix`): the first complete one is pinned.
                labels = sorted(p.parent.name for p in state_dir.glob(f'b{short(repo)}-{commit[:8]}-{cli["head"][:6]}*/launch.json'))
                found, states = None, []
                for label in labels:
                    state, base = base_outputs(state_dir, cluster, label)
                    states.append(f'{label}:{state}')
                    if base is not None:
                        found = base
                        break
                if found is not None:
                    result.setdefault(repo, {})[found['commit']] = found
                elif all(state.endswith((':Failed', ':gone')) for state in states):
                    raise SystemExit(f'{" ".join(states)}: every base Job of {repo} {commit[:8]} ended without a base')
                else:
                    waiting.append(' '.join(states))
        # Pinned entries never change (base.json is kept beside the launch), so a partial set is written as well.
        dump(state_dir / f'parents-{cli["head"][:8]}.json', result)
        if not waiting:
            print(json.dumps({repo: {c[:8]: b['generation'] for c, b in v.items()} for repo, v in result.items()}))
            return result
        print(now(), 'waiting', ' '.join(waiting), flush=True)
        if args.once:
            return None
        time.sleep(60)


def updates(args, state_dir, cluster):
    """Submit the six updates of one arm, each on its pinned parent base, with its named file."""
    cli = load(args.cli)
    parent_set = load(args.parents)
    sources = load(private_dir(state_dir) / 'sources.json')
    named = load(private_dir(state_dir) / 'named.json')
    for repo in args.repos.split(','):
        chain = [sh('git', '-C', str(Path(load(args.clones)[repo])), 'rev-parse', f'{c}^{{commit}}').decode().strip() for c in REPOS[repo]['chain']]
        for index in range(1, 4):
            target = chain[index]
            update = f'{repo}:{target[:8]}'
            if chain[index - 1] not in parent_set.get(repo, {}) or update not in named:
                print(update, 'skipped: parent base not pinned or no named file yet', flush=True)
                continue
            parent = parent_set[repo][chain[index - 1]]
            if target not in parent_set[repo]:
                print(update, 'skipped: the fresh full build of the target (for row equality) is not pinned yet', flush=True)
                continue
            # The fresh full build of the same commit: the next update's parent, read here for row equality.
            fresh = parent_set[repo][target]
            env = {'CR4_PARENT_GEN': parent['generation'], 'CR4_UPDATE_DEADLINE': str(UPDATE_DEADLINE),
                   'CODEGRAPH_TRACE_PARSE': '1', 'CODEGRAPH_TRACE_RESOLVE': '1', 'CODEGRAPH_TRACE_SHARED_PHASES': '1',
                   'CR4_GENERATION': str(uuid.uuid4()), 'CR4_TARGET_GEN': fresh['generation'], 'CR4_CPU_PROFILE_US': str(CPU_PROFILE_US)}
            if repo == 'legion':
                env.update({'CR4_PARENT_URI': parent['uri'], 'CR4_PARENT_SHA': parent['tarSha256'], 'CR4_NAMED': named[update]['path'],
                            'CR4_TARGET_URI': fresh['uri'], 'CR4_TARGET_SHA': fresh['tarSha256']})
            spec = job_spec('update', repo, target, cli, state_dir, sources, env=env, suffix=f'-{args.arm[:3]}',
                            deadline=UPDATE_JOB_DEADLINE, scratchGiB=UPDATE_SCRATCH_GIB,
                            parentLabel=parent['label'], targetLabel=fresh['label'], update=update, arm=args.arm)
            submit(spec, state_dir, cluster)


def local_db(state_dir, base):
    """Download one pinned base into the private state (agent-infra decrypted here, never uploaded) -> its codegraph.db."""
    directory = private_dir(state_dir) / 'dbs' / base['label']
    db = directory / base['generation'] / 'codegraph.db'
    if db.exists():
        return db
    directory.mkdir(parents=True, exist_ok=True)
    tar = directory / 'base.tar.gz'
    if base['label'].startswith('bai-'):
        sealed = parent_key(state_dir, base['label'])
        gcs_get(sealed['uri'], directory / 'base.tar.gz.enc')
        ctr(directory / 'base.tar.gz.enc', tar, sealed['key'], sealed['iv'])
        (directory / 'base.tar.gz.enc').unlink()
        assert sha256(tar) == sealed['sha256'], 'decrypted base differs from the sealed digest'
    else:
        gcs_get(base['uri'], tar)
    assert sha256(tar) == base['tarSha256'], 'base archive differs from base.json'
    sh('tar', '-xzf', str(tar), '-C', str(directory), timeout=3600)
    tar.unlink()
    return db




def far_facts(parent_db, target_db, result):
    sys.path.insert(0, str(HERE))
    import oracle
    return oracle.far_facts(parent_db, target_db, result)


def scope(args, state_dir):
    """The expected scope of each update, from the Git difference list, the parent base and the fresh target base
    (oracle.py), with the far candidates for the control's named file. Writes private/scope/<repo>-<target8>/."""
    sys.path.insert(0, str(HERE))
    import oracle
    parent_set = load(args.parents)
    clones = load(args.clones)
    summary = {}
    for repo in args.repos.split(','):
        chain = [sh('git', '-C', clones[repo], 'rev-parse', f'{c}^{{commit}}').decode().strip() for c in REPOS[repo]['chain']]
        for index in range(1, 4):
            a, b = chain[index - 1], chain[index]
            if not {a, b} <= set(parent_set.get(repo, {})):
                print(f'{repo}:{b[:8]} skipped: its parent or target base is not pinned yet', flush=True)
                continue
            out = private_dir(state_dir) / 'scope' / f'{repo}-{b[:8]}'
            if (out / 'reasons.json').exists() and (out / 'far.json').exists():
                result = load(out / 'reasons.json')
            else:
                started = time.monotonic()
                parent_db, target_db = local_db(state_dir, parent_set[repo][a]), local_db(state_dir, parent_set[repo][b])
                diff = oracle.git_diff(clones[repo], a, b)
                result = oracle.compute(str(parent_db), str(target_db), diff,
                                        trees=(oracle.git_tree(clones[repo], a), oracle.git_tree(clones[repo], b)))
                result['seconds'] = round(time.monotonic() - started, 1)
                out.mkdir(parents=True, exist_ok=True)
                (out / 'diff.tsv').write_text(''.join(f'{s}\t{p}\n' for s, p in diff))
                (out / 'expected.json').write_text(json.dumps(result['expected'], indent=0) + '\n')
                dump(out / 'reasons.json', result)
                dump(out / 'far.json', far_facts(parent_db, target_db, result))
            # Two 14 GB databases at a time: the parent of this update is not read again.
            for done in [a] + ([b] if index == 3 and args.drop_last else []):
                drop = private_dir(state_dir) / 'dbs' / parent_set[repo][done]['label']
                if drop.is_dir():
                    shutil.rmtree(drop)
            summary[f'{repo}:{b[:8]}'] = {'diff': len((out / 'diff.tsv').read_text().splitlines()),
                                          'removed': len(result['removed']), 'expected': len(result['expected']),
                                          'far': len(result['far_candidates']), 'unknownKinds': result['unknown_kinds'],
                                          'touchedKeys': result['touched_keys'], 'inScope': result['target_in_scope_files']}
            print(f'{repo}:{b[:8]}', json.dumps(summary[f'{repo}:{b[:8]}']), flush=True)
    dump(private_dir(state_dir) / 'scope' / 'summary.json', summary)


def profile_times(path):
    """Seconds of the update's main thread inside verifyBaseInvariants, and inside its PRAGMA quick_check (the adapter's
    `pragma` frame under it), from the CPU profile the preload wrote at exit (T3L5Compose3, "Item 2 answer")."""
    try:
        data = json.loads(gzip.decompress(Path(path).read_bytes()))
    except (OSError, ValueError) as error:
        return {'status': 'UNKNOWN', 'reason': f'unreadable profile: {error}'}
    profile = data['profile']
    nodes = {node['id']: node for node in profile['nodes']}
    parent = {child: node['id'] for node in profile['nodes'] for child in node.get('children', [])}
    names = {}

    def stack(node_id):
        if node_id not in names:
            out, cursor = [], node_id
            while cursor in nodes:
                out.append(nodes[cursor]['callFrame']['functionName'])
                cursor = parent.get(cursor)
            names[node_id] = out[::-1]
        return names[node_id]

    times, t = [], profile['startTime']
    for delta in profile['timeDeltas']:
        t += delta
        times.append(t)
    ends = times[1:] + [profile['endTime']]
    invariants = quick_check = sampled = 0.0
    for node_id, began, ended in zip(profile['samples'], times, ends):
        seconds = (ended - began) / 1e6
        sampled += seconds
        frames = stack(node_id)
        if 'verifyBaseInvariants' in frames:
            invariants += seconds
            if 'pragma' in frames[frames.index('verifyBaseInvariants') + 1:]:
                quick_check += seconds
    status = 'ok' if invariants > 0 else 'UNKNOWN'
    return {'status': status, 'reason': None if invariants > 0 else 'no sample inside verifyBaseInvariants',
            'intervalUs': data['started']['intervalUs'], 'samples': len(profile['samples']), 'sampledSeconds': round(sampled, 3),
            'verifyBaseInvariantsSeconds': round(invariants, 3), 'quickCheckSeconds': round(quick_check, 3)}


def score(args, state_dir, cluster):
    """Score each update Job of one arm: the qualifying violation record, the two-direction trace comparison,
    and the wall and resolve-and-link times from receipts. Writes private/score/<label>.json and prints counts."""
    sys.path.insert(0, str(HERE))
    import compare
    cert, key = collector(state_dir)
    named = load(private_dir(state_dir) / 'named.json')
    rows = {}
    for launch in sorted(state_dir.glob(f'u*-{args.arm[:3]}/launch.json')):
        record, spec = load(launch), load(launch.parent / 'spec.json')
        state = job_state(cluster, record)
        prior_path = private_dir(state_dir) / 'score' / record['label'] / 'score.json'
        prior = load(prior_path) if prior_path.exists() else {}
        if state == 'gone' and prior.get('state') in ('Complete', 'Failed'):
            # The Job's TTL removed it after an earlier score read its end: keep that reading.
            state = prior['state']
        prefix, objects = outputs(record)
        by_name = {}
        for name in objects:
            pod_dir, base = name.rsplit('/', 1)
            by_name.setdefault(pod_dir, {})[base] = name
        row = {'label': record['label'], 'job': record['job'], 'uid': record['uid'], 'state': state, 'update': spec['update'],
               'pods': sorted(by_name)}
        if not by_name:
            rows[record['label']] = {**row, 'verdict': 'UNKNOWN', 'reason': 'no outputs'}
            continue
        pod_uid = sorted(by_name, key=lambda d: 'started.json' in by_name[d])[-1]
        names = by_name[pod_uid]
        private = record['target'] == 'agent-infra'
        out = private_dir(state_dir) / 'score' / record['label']
        out.mkdir(parents=True, exist_ok=True)

        def fetch(name, sealed=False):
            if name not in names:
                return None
            dest = out / name
            if not dest.exists():
                gcs_get(prefix + names[name], dest)
            if sealed:
                plain = out / name.removesuffix('.p7m').removesuffix('.key')
                if name.endswith('.key.p7m'):
                    bulk = json.loads(cms_open(dest.read_bytes(), cert, key))
                    gcs_get(f'{BUCKET}/{bulk["object"]}#{bulk["generation"]}', out / 'bulk.enc')
                    ctr(out / 'bulk.enc', plain, bulk['key'], bulk['iv'])
                    (out / 'bulk.enc').unlink()
                    assert sha256(plain) == bulk['sha256']
                else:
                    plain.write_bytes(cms_open(dest.read_bytes(), cert, key))
                return plain
            return dest

        started = fetch('started.json')
        counts = fetch('counts.json')
        sizes = fetch('sizes.json')
        equality = fetch('equality.json')
        scope_counts = fetch('scope.json')
        incomplete = fetch('incomplete.json')
        profile = fetch('cpu-main.cpuprofile.gz.key.p7m', True) if private else fetch('cpu-main.cpuprofile.gz')
        trace = fetch('resolved-files.key.p7m', True) if private else fetch('resolved-files')
        violation = fetch('violation.p7m', True) if private else fetch('violation.json')
        receipts = []
        for name in sorted(n for n in names if re.fullmatch(r'phase-\d{4,}\.json', n)):
            receipts.append(load(fetch(name)))
        job = cluster.job(record['job']) or {}
        start = job.get('status', {}).get('startTime')
        job_deadline = None
        if start:
            import calendar
            job_deadline = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(
                calendar.timegm(time.strptime(start, '%Y-%m-%dT%H:%M:%SZ')) + record['deadline']))
        if job_deadline is None and prior.get('jobDeadlineEnd'):
            job_deadline = prior['jobDeadlineEnd']
        update_deadline = load(started)['deadlineAt'] if started else None
        known = [d for d in (job_deadline, update_deadline) if d]
        deadline_end = min(known, key=compare.when) if known else None
        qual = None
        if violation is not None:
            meta = gcs_pin(prefix + names['violation.p7m' if private else 'violation.json'])
            stored = {'timeCreated': meta.get('creation_time')}
            qual = compare.qualifies(load(violation), stored, named[spec['update']]['path'], record['job'], pod_uid,
                                     record['head'], deadline_end) if deadline_end else (False, ['no deadline known'])
            row['violationCreated'] = stored['timeCreated']
            row['violationRecord'] = {k: v for k, v in load(violation).items() if k != 'path'}
        expected = load(private_dir(state_dir) / 'scope' / spec['update'].replace(':', '-') / 'expected.json')
        result = compare.compare(compare.read_trace(trace) if trace else {'status': 'UNKNOWN', 'reason': 'missing trace file'},
                                 expected, named[spec['update']]['path'], qual if qual else (False, ['no record']))
        completions = {r['phase']: r for r in receipts if r['event'] == 'complete'}
        phase_seconds = [[r['phase'], r['wallSeconds']] for r in sorted(receipts, key=lambda r: r['sequence']) if r['event'] == 'complete']
        quick_checks = [seconds for phase, seconds in phase_seconds if phase == 'quick_check']
        starts = [r for r in receipts if r['event'] == 'start']
        last_started = None
        for r in starts:
            if not any(c['phase'] == r['phase'] and c['sequence'] > r['sequence'] for c in receipts if c['event'] == 'complete'):
                last_started = r['phase']
        row.update({'podUid': pod_uid, 'jobDeadlineEnd': job_deadline, 'updateDeadlineEnd': update_deadline,
                    'counts': load(counts) if counts else None, 'receipts': len(receipts),
                    'resolveAndLinkSeconds': completions.get('resolve-and-link', {}).get('wallSeconds'),
                    'completedPhases': sorted(completions), 'lastStartedPhase': last_started,
                    'comparison': {k: (len(v) if isinstance(v, list) else v) for k, v in result.items()},
                    'phaseSeconds': phase_seconds, 'quickCheckSeconds': sum(quick_checks) if quick_checks else None,
                    'baseInvariantsSeconds': completions.get('base-invariants', {}).get('wallSeconds'),
                    'profile': profile_times(profile) if profile else {'status': 'UNKNOWN', 'reason': 'no CPU profile uploaded'},
                    'scope': load(scope_counts) if scope_counts else None,
                    'sizes': ({k: v for k, v in load(sizes).items() if k in ('generation', 'rawBytes', 'zstdBytes', 'zstdLevel', 'seconds')}
                              if sizes else None),
                    'equality': ({'verdict': e['verdict'], 'different': e['different'], 'freshGeneration': e.get('freshGeneration'),
                                  'seconds': e.get('seconds'),
                                  'tables': {t: {'equal': v.get('equal'), 'updateRows': v.get('update', {}).get('rows'),
                                                 'freshRows': v.get('fresh', {}).get('rows'), 'onlyInUpdate': v.get('onlyInUpdate'),
                                                 'onlyInFresh': v.get('onlyInFresh'), 'reason': v.get('reason')}
                                             for t, v in e['tables'].items()}}
                                 if (e := (load(equality) if equality else None)) else None),
                    'incomplete': load(incomplete) if incomplete else None})
        if row['counts']:
            row['counts'] = {k: row['counts'].get(k) for k in ('wallSeconds', 'exit', 'stopReason', 'trace')}
        dump(out / 'score.json', {**row, 'missing': result.get('missing'), 'extra': result.get('extra')})
        rows[record['label']] = row
        print(json.dumps({k: row[k] for k in ('label', 'state', 'comparison', 'resolveAndLinkSeconds', 'lastStartedPhase', 'quickCheckSeconds')}
                         | {'equality': (row['equality'] or {}).get('verdict'), 'zstdBytes': (row['sizes'] or {}).get('zstdBytes')}), flush=True)
    dump(private_dir(state_dir) / 'score' / f'summary-{args.arm}.json', rows)



def scope_jobs(args, state_dir, cluster):
    """The expected scope of each public (Legion) update, computed in a managed oracle Job whose own disk holds
    both bases; this pod keeps only the four small outputs. Submits what is missing and collects what is done."""
    cli = load(args.cli)
    parent_set = load(args.parents)
    sources = load(private_dir(state_dir) / 'sources.json')
    clones = load(args.clones)
    for repo in args.repos.split(','):
        assert repo == 'legion', 'oracle Jobs carry plaintext inputs: public repositories only'
        chain = [sh('git', '-C', clones[repo], 'rev-parse', f'{c}^{{commit}}').decode().strip() for c in REPOS[repo]['chain']]
        for index in range(1, 4):
            a, b = chain[index - 1], chain[index]
            update = f'{repo}:{b[:8]}'
            out = private_dir(state_dir) / 'scope' / f'{repo}-{b[:8]}'
            if (out / 'far.json').exists():
                print(update, 'scope present', flush=True)
                continue
            if not {a, b} <= set(parent_set.get(repo, {})):
                print(update, 'waiting: its parent or target base is not pinned yet', flush=True)
                continue
            parent, target = parent_set[repo][a], parent_set[repo][b]
            label = f'o{short(repo)}-{b[:8]}-{cli["head"][:6]}'
            if not (state_dir / label / 'launch.json').exists():
                env = {'CR4_PARENT_URI': parent['uri'], 'CR4_PARENT_SHA': parent['tarSha256'], 'CR4_PARENT_GEN': parent['generation'],
                       'CR4_PARENT_COMMIT': a, 'CR4_TARGET_URI': target['uri'], 'CR4_TARGET_SHA': target['tarSha256'],
                       'CR4_TARGET_GEN': target['generation']}
                submit(job_spec('oracle', repo, b, cli, state_dir, sources, env=env, scratchGiB=150, update=update), state_dir, cluster)
                continue
            record = load(state_dir / label / 'launch.json')
            state = job_state(cluster, record)
            prefix, objects = outputs(record)
            names = {n.rsplit('/', 1)[-1]: n for n in objects}
            wanted = ('diff.tsv', 'expected.json', 'reasons.json', 'far.json')
            if not all(name in names for name in wanted):
                print(update, label, state, 'outputs so far:', sorted(names), flush=True)
                continue
            out.mkdir(parents=True, exist_ok=True)
            for name in wanted:
                gcs_get(prefix + names[name], out / name)
            result = load(out / 'reasons.json')
            print(update, json.dumps({'diff': len((out / 'diff.tsv').read_text().splitlines()), 'removed': len(result['removed']),
                                      'expected': len(result['expected']), 'far': len(result['far_candidates']),
                                      'inScope': result['target_in_scope_files'], 'job': record['job'], 'uid': record['uid']}), flush=True)

def name_files(args, state_dir):
    """Name, for each update, one retained file of the target that the expected scope excludes and that holds
    references of its own: of the oracle's far candidates, the one whose first raw reference comes earliest in the
    parent's reference order (the order an unscoped update copies and resolves references in), so the control
    reaches it well before its deadline. Adds to private/named.json; an update already named keeps its file."""
    target_file = private_dir(state_dir) / 'named.json'
    named = load(target_file) if target_file.exists() else {}
    clones = load(args.clones)
    for repo in args.repos.split(','):
        chain = [sh('git', '-C', clones[repo], 'rev-parse', f'{c}^{{commit}}').decode().strip() for c in REPOS[repo]['chain']]
        for index in range(1, 4):
            a, b = chain[index - 1], chain[index]
            update = f'{repo}:{b[:8]}'
            if update in named:
                # A named file is fixed before its control runs and never chosen again.
                print(update, 'already named', named[update]['sha256'], flush=True)
                continue
            if not (private_dir(state_dir) / 'scope' / f'{repo}-{b[:8]}' / 'far.json').exists():
                print(update, 'skipped: no expected scope yet', flush=True)
                continue
            result = load(private_dir(state_dir) / 'scope' / f'{repo}-{b[:8]}' / 'reasons.json')
            facts = load(private_dir(state_dir) / 'scope' / f'{repo}-{b[:8]}' / 'far.json')
            expected = set(result['expected'])
            far = {p: f for p, f in facts['candidates'].items() if p not in expected and f['parentFirstRefId'] is not None
                   and f['targetRefs'] > 0 and f['parentHeld'] == 1 and f['targetHeld'] == 1}
            if not far:
                raise SystemExit(f'{update}: no far candidate')
            path = min(far, key=lambda p: (far[p]['parentFirstRefId'], p))
            assert path not in expected and path not in result['changed'] and path not in result['removed'], update
            named[update] = {'path': path, 'sha256': hashlib.sha256(path.encode()).hexdigest(), **far[path],
                             'parentFilesWithRefs': facts['parentFilesWithRefs'], 'farCandidates': len(far)}
            print(update, json.dumps({k: v for k, v in named[update].items() if k != 'path'}), flush=True)
    dump(target_file, named)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--state', type=Path, required=True, help='private state directory (mode 0700)')
    parser.add_argument('--context', required=True, help='kubectl context of the MultiKueue manager')
    sub = parser.add_subparsers(dest='command', required=True)
    p = sub.add_parser('build-cli')
    p.add_argument('commit')
    p.add_argument('--clone', default=str(REPO_ROOT))
    for name in ('stage-sources', 'bases', 'parents', 'updates', 'relay', 'scope', 'scope-jobs', 'name', 'score'):
        p = sub.add_parser(name)
        p.add_argument('--repos', default='legion,agent-infra')
        p.add_argument('--clones', type=Path, help='JSON: repo name -> shallow clone holding refs/heads/c0..c3')
        if name in ('bases', 'parents', 'updates', 'scope-jobs'):
            p.add_argument('--cli', type=Path, required=True, help='cli.json from build-cli')
        if name in ('updates', 'score'):
            p.add_argument('--arm', required=True, choices=['control', 'candidate'])
        if name in ('updates', 'scope', 'scope-jobs'):
            p.add_argument('--parents', type=Path, required=True, help='parents-<cli>.json of the pinned parent bases')
        if name in ('parents', 'relay'):
            p.add_argument('--once', action='store_true')
        if name == 'scope':
            p.add_argument('--drop-last', action='store_true', help='also delete the last target database')
        if name == 'bases':
            p.add_argument('--suffix', default='', help='label suffix of a retry, such as -r3')
            p.add_argument('--deadline', type=int, default=14400, help='activeDeadlineSeconds of each base Job')
            p.add_argument('--memory', default='16Gi', choices=['16Gi', '24Gi', '32Gi'],
                           help='memory of each base Job (bases are not measured; the control reached 15.5 of 16 GiB)')
    sub.add_parser('status')
    args = parser.parse_args()
    os.umask(0o077)
    args.state.mkdir(parents=True, exist_ok=True)
    cluster = Cluster(args.context)
    if args.command == 'build-cli':
        build_cli(args, args.state, cluster)
    elif args.command == 'stage-sources':
        stage_sources(args, args.state)
    elif args.command == 'bases':
        bases(args, args.state, cluster)
    elif args.command == 'parents':
        parents(args, args.state, cluster)
    elif args.command == 'updates':
        updates(args, args.state, cluster)
    elif args.command == 'relay':
        relay(args, args.state, cluster)
    elif args.command == 'scope':
        scope(args, args.state)
    elif args.command == 'score':
        score(args, args.state, cluster)
    elif args.command == 'scope-jobs':
        scope_jobs(args, args.state, cluster)
    elif args.command == 'name':
        name_files(args, args.state)
    else:
        for launch in sorted(args.state.glob('*/launch.json')):
            record = load(launch)
            print(record['label'], record['job'], record['uid'], job_state(cluster, record))


if __name__ == '__main__':
    main()
