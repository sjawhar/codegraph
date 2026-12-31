#!/usr/bin/env python3
"""c-r4-update session driver (INFRA-6812, plan task t3s): renders, submits and collects the Jobs of one arm.

All Jobs go to the MultiKueue manager through `node scripts/shared-graph/cluster-job.cjs c-r4-update <spec>`,
after a server dry run that must name kueue.x-k8s.io/multikueue. State lives in a private directory (--state),
one JSON file per Job, so every command can be repeated: a Job that has a launch record is collected, not
resubmitted.

Commands:
  build-cli <commit>                      build the linux-x64 archive of one codegraph commit; prints cli.json
  arm --cli <cli.json> --arm <name>       the whole set for one CLI build: parent bases at each update's parent
                                          commit, the expected-scope oracle per update, then the six updates
                                          (named file per update from the oracle), each step waiting for its inputs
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


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--state', type=Path, required=True, help='private state directory (mode 0700)')
    parser.add_argument('--context', required=True, help='kubectl context of the MultiKueue manager')
    sub = parser.add_subparsers(dest='command', required=True)
    p = sub.add_parser('build-cli')
    p.add_argument('commit')
    p.add_argument('--clone', default=str(REPO_ROOT))
    p = sub.add_parser('arm')
    p.add_argument('--cli', type=Path, required=True)
    p.add_argument('--arm', required=True, choices=['control', 'candidate'])
    p.add_argument('--repos', default='legion,agent-infra')
    p.add_argument('--parents', type=Path, help='parents.json of pinned parent bases to reuse (candidate arm)')
    p.add_argument('--clones', type=Path, required=True, help='JSON: repo name -> local bare clone path')
    sub.add_parser('status')
    args = parser.parse_args()
    os.umask(0o077)
    args.state.mkdir(parents=True, exist_ok=True)
    cluster = Cluster(args.context)
    if args.command == 'build-cli':
        build_cli(args, args.state, cluster)
    elif args.command == 'arm':
        arm(args, args.state, cluster)
    else:
        for launch in sorted(args.state.glob('*/launch.json')):
            record = load(launch)
            print(record['label'], record['job'], record['uid'], job_state(cluster, record))


if __name__ == '__main__':
    main()
