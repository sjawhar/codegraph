#!/usr/bin/env python3
"""Pod-side transfer helper of the c-r4-update Jobs (INFRA-6812, plan task t3s).

Every object a Job writes is created under gs://theorem-build-io/out/infra/<run>/<job>/<pod UID>/ without
overwriting (ifGenerationMatch=0). agent-infra data moves only as ciphertext (rulings 102 and 145): a bulk
file is encrypted with a fresh AES-256-CTR key, and that key, with the plaintext's SHA-256, is sealed with
authenticated CMS (AES-256-GCM) to the collector certificate (outputs) or to a key generated in this pod
(inputs: the operator wraps the input's key to the certificate this pod prints, then the pod unwraps it).

  keygen                         make input.key and input.pem (CN = pod UID); print INPUT_CERT <pod> <uid> <b64>
  receive <name> <dest>          wait for in/infra/<run>/<job>/<uid>/<name>.key.p7m, unwrap it with input.key and
                                 write the input (a bulk ciphertext it names, decrypted and checked, or a value)
  fetch <gs-uri#gen> <sha> <dest> download one pinned plaintext object and check its SHA-256
  put <file> <name> [--seal]     create <prefix>/<name>; with --seal: <name>.enc and <name>.key.p7m
"""
import hashlib
import json
import os
from pathlib import Path
import secrets
import subprocess as sp
import sys
import time

BUCKET = 'theorem-build-io'


def env(name):
    value = os.environ.get(name, '')
    if not value:
        raise SystemExit(f'{name} is not set')
    return value


def prefix():
    return f'out/infra/{env("CR4_RUN")}/{env("CR4_JOB")}/{env("CR4_POD_UID")}'


def digest(path):
    h = hashlib.sha256()
    with open(path, 'rb') as stream:
        for block in iter(lambda: stream.read(1 << 20), b''):
            h.update(block)
    return h.hexdigest()


def gcloud(*args, check=True):
    return sp.run(['gcloud', 'storage', *args], check=check, capture_output=True, text=True)


def describe(uri):
    result = gcloud('objects', 'describe', uri, '--format=json(name,generation,size,creation_time)', check=False)
    return json.loads(result.stdout) if result.returncode == 0 else None


def create(path, name):
    uri = f'gs://{BUCKET}/{name}'
    gcloud('cp', '--if-generation-match=0', '--no-user-output-enabled', str(path), uri)
    meta = describe(uri)
    if meta is None or int(meta['size']) != Path(path).stat().st_size:
        raise SystemExit(f'object {name} was not created with the bytes sent')
    return {'object': name, 'generation': str(meta['generation']), 'size': int(meta['size']),
            'timeCreated': meta.get('creation_time')}


def cms_encrypt(plain, cert):
    result = sp.run(['openssl', 'cms', '-encrypt', '-binary', '-aes-256-gcm', '-outform', 'DER', cert],
                    input=plain, capture_output=True)
    if result.returncode != 0:
        raise SystemExit('openssl cms -encrypt failed')
    return result.stdout


def cms_decrypt(envelope, cert, key):
    result = sp.run(['openssl', 'cms', '-decrypt', '-binary', '-inform', 'DER', '-recip', cert, '-inkey', key],
                    input=envelope, capture_output=True)
    if result.returncode != 0:
        raise SystemExit('openssl cms -decrypt failed: the input was not sealed to this pod or was altered')
    return result.stdout


def ctr(src, dst, key, iv):
    sp.run(['openssl', 'enc', '-aes-256-ctr', '-K', key, '-iv', iv, '-in', str(src), '-out', str(dst)], check=True)


def keygen():
    uid, pod = env('CR4_POD_UID'), env('CR4_POD')
    sp.run(['openssl', 'req', '-x509', '-newkey', 'rsa:3072', '-noenc', '-days', '2', '-subj', f'/CN={uid}',
            '-keyout', 'input.key', '-out', 'input.pem'], check=True, capture_output=True)
    import base64
    print(f'INPUT_CERT {pod} {uid} {base64.b64encode(Path("input.pem").read_bytes()).decode()}', flush=True)


def receive(name, dest):
    uri = f'gs://{BUCKET}/in/infra/{env("CR4_RUN")}/{env("CR4_JOB")}/{env("CR4_POD_UID")}/{name}.key.p7m'
    for _ in range(720):
        meta = describe(uri)
        if meta is not None:
            break
        time.sleep(5)
    else:
        raise SystemExit(f'input {name} was not staged for this pod within an hour')
    envelope = Path(f'{dest}.key.p7m')
    gcloud('cp', '--no-user-output-enabled', f'{uri}#{meta["generation"]}', str(envelope))
    sealed = json.loads(cms_decrypt(envelope.read_bytes(), 'input.pem', 'input.key'))
    envelope.unlink()
    if sealed.get('job') != env('CR4_JOB') or sealed.get('podUid') != env('CR4_POD_UID') or sealed.get('name') != name:
        raise SystemExit(f'input {name} was sealed for another Job, pod or name')
    if 'value' in sealed:
        Path(dest).write_text(sealed['value'])
        return
    bulk = Path(f'{dest}.enc')
    gcloud('cp', '--no-user-output-enabled', sealed['uri'], str(bulk))
    ctr(bulk, dest, sealed['key'], sealed['iv'])
    bulk.unlink()
    if digest(dest) != sealed['sha256'] or Path(dest).stat().st_size != sealed['size']:
        raise SystemExit(f'input {name} differs from the bytes the operator sealed')


def fetch(uri, sha, dest):
    gcloud('cp', '--no-user-output-enabled', uri, dest)
    if digest(dest) != sha:
        raise SystemExit(f'{uri} differs from its pinned SHA-256')


def put(path, name, seal):
    base = prefix()
    if not seal:
        print(json.dumps(create(path, f'{base}/{name}')))
        return
    key, iv = secrets.token_hex(32), secrets.token_hex(16)
    enc = Path(f'{path}.enc')
    ctr(path, enc, key, iv)
    stored = create(enc, f'{base}/{name}.enc')
    enc.unlink()
    record = {'kind': 'cr4-bulk-key', 'object': stored['object'], 'generation': stored['generation'], 'key': key,
              'iv': iv, 'sha256': digest(path), 'size': Path(path).stat().st_size,
              'job': env('CR4_JOB'), 'podUid': env('CR4_POD_UID')}
    sealed = Path(f'{path}.key.p7m')
    sealed.write_bytes(cms_encrypt(json.dumps(record).encode(), env('CR4_COLLECTOR_CERT_FILE')))
    print(json.dumps({'data': stored, 'key': create(sealed, f'{base}/{name}.key.p7m')}))
    sealed.unlink()


def main(argv):
    command, *args = argv
    if command == 'keygen':
        keygen()
    elif command == 'receive':
        receive(*args)
    elif command == 'fetch':
        fetch(*args)
    elif command == 'put':
        put(args[0], args[1], args[2:] == ['--seal'])
    else:
        raise SystemExit(f'unknown command {command}')


if __name__ == '__main__':
    main(sys.argv[1:])
