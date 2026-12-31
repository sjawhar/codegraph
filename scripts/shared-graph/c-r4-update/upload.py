#!/usr/bin/env python3
"""Create one object in gs://theorem-build-io, never overwriting: upload.py <file> <object name>.

Uses the pod's metadata-server token and the JSON API with ifGenerationMatch=0, and prints
the object name, generation and size. A failed create exits non-zero.
"""
import json
from pathlib import Path
import subprocess
import sys
from urllib.parse import urlencode
from urllib.request import Request, urlopen

payload, name = sys.argv[1:]
request = Request('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
                  headers={'Metadata-Flavor': 'Google'})
with urlopen(request, timeout=5) as response:
    token = json.load(response)['access_token']
query = urlencode({'uploadType': 'media', 'ifGenerationMatch': 0, 'name': name})
base = 'https://storage.googleapis.com/upload/storage/v1/b/theorem-build-io/o'
response = subprocess.check_output(['curl', '--silent', '--show-error', '--fail-with-body', '--retry', '2',
                                    '--header', '@-', '--header', 'Content-Type: application/octet-stream',
                                    '--request', 'POST', '--upload-file', payload, f'{base}?{query}'],
                                   input=f'Authorization: Bearer {token}\n'.encode())
receipt = json.loads(response)
assert receipt['name'] == name and int(receipt['size']) == Path(payload).stat().st_size
print(json.dumps({'object': receipt['name'], 'generation': receipt['generation'], 'size': receipt['size']}))
