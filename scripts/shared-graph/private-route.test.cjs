// Tests for the session side of the t2b private data route (private-route.cjs).
// Real openssl and tar; only Cloud Storage (a local JSON API server that keeps
// generations) and kubectl/gcloud are faked. Every test datum is generated here
// and public; the canary is a planted random string.
const assert = require('node:assert/strict');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');

// The fake storage server lives in this process, so a CLI child must not block it.
function cli(args, { env = {}, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [modulePath, ...args], { env: { ...process.env, ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input ?? '');
  });
}

const modulePath = process.env.PRIVATE_ROUTE_MODULE ?? path.join(__dirname, 'private-route.cjs');
const lib = () => require(modulePath);

// From the contract, not from the code under test.
const AUTH_ENVELOPED_OID = Buffer.from('060b2a864886f70d0109100117', 'hex');
const ENVELOPED_DATA_OID = Buffer.from('06092a864886f70d010703', 'hex');
const ROUTE = 't2b-private-route-v1';
const RUN = 'run-1';
const HEAD = '1deeeba5bbb88b52fd85bb03924d8ca571564f49';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'private-route-test-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

let counter = 0;
function privateDir() {
  const dir = path.join(scratch, `private-${++counter}`);
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  return dir;
}
function plainDir(name) {
  const dir = path.join(scratch, `${name}-${++counter}`);
  fs.mkdirSync(dir);
  return dir;
}
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const openssl = (...args) => execFileSync('openssl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function selfSigned(dir, cn) {
  const key = path.join(dir, `${cn}.key`);
  const cert = path.join(dir, `${cn}.pem`);
  openssl('req', '-x509', '-newkey', 'rsa:3072', '-noenc', '-days', '2', '-subj', `/CN=${cn}`, '-keyout', key, '-out', cert);
  return { key, cert };
}

// Fixed key pairs: RSA-3072 generation is slow, so each role gets one.
const keys = plainDir('keys');
const podUid = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const otherUid = 'ffffffff-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
let podKeyCache;
function podKey() {
  podKeyCache ??= selfSigned(keys, podUid);
  return podKeyCache;
}

// A canary and public input files, as the rehearsal stages them.
function inputs() {
  const dir = plainDir('inputs');
  const canaryValue = `cgcanary-${randomBytes(16).toString('hex')}`;
  const canary = path.join(dir, 'canary.txt');
  fs.writeFileSync(canary, `${canaryValue}\n`);
  const files = {};
  for (const name of ['codegraph-linux-x64.tar.gz', 'harness.tgz', 'codegraph.git.tgz']) {
    files[name] = path.join(dir, name);
    fs.writeFileSync(files[name], Buffer.concat([Buffer.from(`${canaryValue} inside ${name}\n`), randomBytes(4096 + counter)]));
  }
  return { dir, canary, canaryValue, files };
}

// Cloud Storage JSON API subset of a versioned bucket (theorem-build-io has versioning on: rehearsal defect 3).
// `objects` holds each name's live version, `noncurrent` its older versions by generation. A DELETE that names a
// generation removes that generation; one without it only makes the live version noncurrent. A listing shows
// noncurrent versions only with versions=true. Responses are pretty printed as the real service prints them.
async function fakeStorage({ token = 'fake-token' } = {}) {
  const objects = new Map();
  const noncurrent = new Map();
  const requests = [];
  // bareNotFound: a 404 whose reason is not notFound, which proves nothing.
  const faults = { forbidden: new Set(), ignoreDelete: new Set(), bareNotFound: new Set() };
  let next = 1767225600000001n;
  const versionsOf = (key) => [...(objects.has(key) ? [objects.get(key)] : []),
    ...[...(noncurrent.get(key) ?? new Map())].map(([generation, data]) => ({ generation, data }))];
  // The live version becomes noncurrent, as a versioned bucket keeps it.
  const retire = (key) => {
    const live = objects.get(key);
    if (!live) return;
    if (!noncurrent.has(key)) noncurrent.set(key, new Map());
    noncurrent.get(key).set(live.generation, live.data);
    objects.delete(key);
  };
  const meta = (bucket, name, o) => ({
    kind: 'storage#object', id: `${bucket}/${name}/${o.generation}`, name, bucket,
    generation: o.generation, metageneration: '1', contentType: 'application/octet-stream',
    size: String(o.data.length), md5Hash: createHash('md5').update(o.data).digest('base64'),
  });
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://storage.invalid');
    const query = Object.fromEntries(url.searchParams);
    requests.push({ method: req.method, path: url.pathname, query, bytes: body.length });
    const json = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=UTF-8' });
      res.end(value === undefined ? '' : JSON.stringify(value, null, 2));
    };
    const error = (status, reason) => json(status, { error: { code: status, message: reason, errors: [{ message: reason, domain: 'global', reason }] } });
    if (req.headers.authorization !== `Bearer ${token}`) return error(401, 'required');
    let match;
    if (req.method === 'POST' && (match = /^\/upload\/storage\/v1\/b\/([^/]+)\/o$/.exec(url.pathname))) {
      const bucket = decodeURIComponent(match[1]);
      const name = query.name;
      const key = `${bucket}/${name}`;
      if (query.uploadType !== 'media' || !name) return error(400, 'invalid');
      if (faults.forbidden.has(key) || faults.forbidden.has('*')) return error(403, 'forbidden');
      if (query.ifGenerationMatch !== '0') return error(400, 'fake requires create-only uploads');
      if (objects.has(key)) return error(412, 'conditionNotMet');
      // Review 12: a lost upload reply (faults.upload, key -> mode). commit-drop commits, then closes the socket;
      // commit-503 commits, then answers 503; drop closes the socket before any commit; plant commits other bytes of
      // the same size, then closes it; twice commits the bytes as two generations, then closes it.
      const lost = faults.upload?.get(key);
      // Medium 7 (review 12): a 2xx reply whose body is unusable. commit-null, commit-empty, commit-text and commit-other
      // commit the bytes, then answer 200 with null, {}, a JSON string or the metadata of another name; plant-null
      // commits other bytes of the same size, then answers 200 null.
      const unusable = { 'commit-null': null, 'commit-empty': {}, 'commit-text': 'ok', 'plant-null': null };
      if (Object.hasOwn(unusable, lost) || lost === 'commit-other') {
        objects.set(key, { generation: String(next++), data: lost === 'plant-null' ? randomBytes(body.length) : body });
        return json(200, lost === 'commit-other' ? meta(bucket, `${name}.other`, objects.get(key)) : unusable[lost]);
      }
      if (lost === 'commit-503') {
        objects.set(key, { generation: String(next++), data: body });
        return error(503, 'backendError');
      }
      if (lost) {
        if (lost === 'commit-drop' || lost === 'twice') objects.set(key, { generation: String(next++), data: body });
        if (lost === 'twice') {
          retire(key);
          objects.set(key, { generation: String(next++), data: body });
        }
        if (lost === 'plant') objects.set(key, { generation: String(next++), data: randomBytes(body.length) });
        return req.socket.destroy();
      }
      const generation = String(next++);
      objects.set(key, { generation, data: body });
      return json(200, meta(bucket, name, objects.get(key)));
    }
    if (req.method === 'GET' && (match = /^\/storage\/v1\/b\/([^/]+)\/o$/.exec(url.pathname))) {
      const bucket = decodeURIComponent(match[1]);
      if (faults.forbidden.has('*') || faults.forbidden.has(`list:${bucket}/${query.prefix ?? ''}`)) return error(403, 'forbidden');
      const listed = [...new Set([...objects.keys(), ...noncurrent.keys()])].filter((key) => key.startsWith(`${bucket}/${query.prefix ?? ''}`)).sort();
      const items = listed.flatMap((key) => (query.versions === 'true' ? versionsOf(key) : objects.has(key) ? [objects.get(key)] : [])
        .map((o) => meta(bucket, key.slice(bucket.length + 1), o)));
      return json(200, { kind: 'storage#objects', items });
    }
    if ((match = /^\/storage\/v1\/b\/([^/]+)\/o\/([^/]+)$/.exec(url.pathname))) {
      const bucket = decodeURIComponent(match[1]);
      const name = decodeURIComponent(match[2]);
      const key = `${bucket}/${name}`;
      if (faults.forbidden.has(key) || faults.forbidden.has('*')) return error(403, 'forbidden');
      const object = objects.get(key);
      // The version a request acts on: the named generation, else the live one.
      const chosen = query.generation ? versionsOf(key).find((v) => v.generation === query.generation) : object;
      if (req.method === 'GET') {
        if (!query.generation) return error(400, 'fake requires a generation on every read');
        if (!chosen) return error(404, faults.bareNotFound.has(key) ? 'gone' : 'notFound');
        if (query.alt === 'media') {
          res.writeHead(200, { 'content-type': 'application/octet-stream' });
          return res.end(chosen.data);
        }
        return json(200, meta(bucket, name, chosen));
      }
      if (req.method === 'DELETE') {
        if (!query.ifGenerationMatch) return error(400, 'fake requires a generation precondition');
        if (!chosen) return error(404, 'notFound');
        // The precondition is checked against the version the request acts on.
        if (chosen.generation !== query.ifGenerationMatch) return error(412, 'conditionNotMet');
        if (!faults.ignoreDelete.has(key)) {
          if (!query.generation) retire(key);
          else if (object?.generation === chosen.generation) objects.delete(key);
          else noncurrent.get(key).delete(chosen.generation);
        }
        res.writeHead(204);
        return res.end();
      }
    }
    return error(400, 'unsupported');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl, token, objects, noncurrent, requests, faults,
    client: () => lib().createStorage({ baseUrl, token: async () => token }),
    // A new live version; the old live version becomes noncurrent.
    put(bucket, name, data) {
      const generation = String(next++);
      retire(`${bucket}/${name}`);
      objects.set(`${bucket}/${name}`, { generation, data });
      return generation;
    },
    // Every generation the bucket still holds under one name, live first.
    versions: (bucket, name) => versionsOf(`${bucket}/${name}`).map((v) => v.generation),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function withStorage(fn) {
  const storage = await fakeStorage();
  try {
    return await fn(storage);
  } finally {
    await storage.close();
  }
}

// A minimal reader of the tar members, independent of the code under test.
function tarMembers(file) {
  const out = execFileSync('tar', ['-tvf', file], { encoding: 'utf8' }).trim().split('\n');
  return out.map((line) => ({ type: line[0], name: line.split(/\s+/).at(-1) }));
}

// keygen ---------------------------------------------------------------------

test('keygen refuses a private directory whose mode is not 0700', () => {
  const dir = privateDir();
  fs.chmodSync(dir, 0o750);
  assert.throws(() => lib().keygen({ privateDir: dir, run: RUN }), /0700/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('keygen refuses a 0700 directory inside the repository tree, also through a link', () => {
  const repository = path.resolve(__dirname, '..', '..');
  const inside = fs.mkdtempSync(path.join(repository, '.private-route-test-'));
  try {
    fs.chmodSync(inside, 0o700);
    assert.throws(() => lib().keygen({ privateDir: inside, run: RUN }), /repository/);
    assert.deepEqual(fs.readdirSync(inside), []);
    const nested = path.join(inside, 'nested');
    fs.mkdirSync(nested, { mode: 0o700 });
    const link = path.join(plainDir('link'), 'private');
    fs.symlinkSync(nested, link);
    assert.throws(() => lib().keygen({ privateDir: link, run: RUN }), /repository|link/);
    assert.deepEqual(fs.readdirSync(nested), []);
  } finally {
    fs.rmSync(inside, { recursive: true, force: true });
  }
});

test('keygen writes an RSA-3072 collector key (0600) and a certificate for collector-<run>, once', () => {
  const dir = privateDir();
  lib().keygen({ privateDir: dir, run: RUN });
  const key = path.join(dir, 'collector.key');
  const cert = path.join(dir, 'collector.pem');
  assert.equal(fs.statSync(key).mode & 0o777, 0o600);
  assert.equal(openssl('x509', '-in', cert, '-noout', '-subject', '-nameopt', 'RFC2253').trim(), 'subject=CN=collector-run-1');
  assert.match(openssl('pkey', '-in', key, '-noout', '-text'), /Private-Key: \(3072 bit/);
  const before = fs.readFileSync(key);
  assert.throws(() => lib().keygen({ privateDir: dir, run: RUN }), /exists/);
  assert.deepEqual(fs.readFileSync(key), before);
});

// stage ----------------------------------------------------------------------

function stageArgs(storage, dir, data, overrides = {}) {
  return {
    privateDir: dir, profile: 'rehearsal', run: RUN, podUid, podCert: podKey().cert,
    files: Object.values(data.files), canary: data.canary, storage: storage.client(), ...overrides,
  };
}

test('stage uploads only ciphertext, create-only, that the pod key opens to the contract manifest', () => withStorage(async (storage) => {
  const dir = privateDir();
  const data = inputs();
  const record = await lib().stage(stageArgs(storage, dir, data));

  // One object, at the contract's address, uploaded with ifGenerationMatch=0.
  assert.deepEqual([...storage.objects.keys()], [`theorem-build-io/in/infra/run-1/${podUid}/inputs.p7m`]);
  const uploads = storage.requests.filter((r) => r.method === 'POST');
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].query.ifGenerationMatch, '0');
  const stored = storage.objects.get(`theorem-build-io/in/infra/run-1/${podUid}/inputs.p7m`);
  const bytes = stored.data;

  // AuthEnvelopedData; neither the canary nor any input byte run is visible.
  assert.equal(bytes[0], 0x30);
  const lengthBytes = bytes[1] & 0x80 ? bytes[1] & 0x7f : 0;
  assert.deepEqual(bytes.subarray(2 + lengthBytes, 2 + lengthBytes + AUTH_ENVELOPED_OID.length), AUTH_ENVELOPED_OID);
  assert.equal(bytes.includes(Buffer.from(data.canaryValue)), false);
  assert.equal(bytes.includes(Buffer.from(data.canaryValue.toUpperCase())), false);
  for (const file of Object.values(data.files)) assert.equal(bytes.includes(fs.readFileSync(file).subarray(100, 164)), false);

  // The pod key decrypts it to exactly manifest.json, canary.txt and the inputs.
  const out = plainDir('opened');
  fs.writeFileSync(path.join(out, 'inputs.p7m'), bytes);
  execFileSync('openssl', ['cms', '-decrypt', '-binary', '-inform', 'DER', '-in', path.join(out, 'inputs.p7m'),
    '-recip', podKey().cert, '-inkey', podKey().key, '-out', path.join(out, 'inputs.tar')]);
  const tarBytes = fs.readFileSync(path.join(out, 'inputs.tar'));
  const members = tarMembers(path.join(out, 'inputs.tar'));
  assert.deepEqual(members.map((m) => m.type), members.map(() => '-'));
  assert.deepEqual(members.map((m) => m.name).sort(),
    ['canary.txt', 'codegraph-linux-x64.tar.gz', 'codegraph.git.tgz', 'harness.tgz', 'manifest.json']);
  execFileSync('tar', ['-xf', path.join(out, 'inputs.tar'), '-C', out]);
  const manifestText = fs.readFileSync(path.join(out, 'manifest.json'), 'utf8');
  const manifest = JSON.parse(manifestText);
  const expectedFiles = {};
  for (const name of ['canary.txt', ...Object.keys(data.files)]) {
    const source = name === 'canary.txt' ? data.canary : data.files[name];
    const content = fs.readFileSync(source);
    expectedFiles[name] = { size: content.length, sha256: sha256(content) };
    assert.deepEqual(fs.readFileSync(path.join(out, name)), content);
  }
  assert.deepEqual(manifest, { route: ROUTE, run: RUN, podUid, files: expectedFiles });
  assert.deepEqual(Object.keys(manifest), ['route', 'run', 'podUid', 'files']);
  for (const entry of Object.values(manifest.files)) assert.deepEqual(Object.keys(entry), ['size', 'sha256']);

  // The record names that exact generation and both digests.
  const expected = {
    object: `in/infra/run-1/${podUid}/inputs.p7m`, generation: stored.generation,
    size: bytes.length, sha256: sha256(bytes), plainSha256: sha256(tarBytes),
  };
  assert.deepEqual(record, expected);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'input-record.json'), 'utf8')), expected);

  // Nothing plain is left outside the private dir, and no inputs.tar stays in it.
  assert.equal(fs.existsSync(path.join(dir, 'inputs.tar')), false);
}));

test('stage is create-only: a second stage for the same pod is refused and the first object stays', () => withStorage(async (storage) => {
  const data = inputs();
  await lib().stage(stageArgs(storage, privateDir(), data));
  const first = storage.objects.get(`theorem-build-io/in/infra/run-1/${podUid}/inputs.p7m`);
  const dir = privateDir();
  await assert.rejects(lib().stage(stageArgs(storage, dir, data)), /exists/);
  assert.equal(storage.objects.get(`theorem-build-io/in/infra/run-1/${podUid}/inputs.p7m`), first);
  assert.equal(fs.existsSync(path.join(dir, 'input-record.json')), false);
  // The same private dir cannot stage twice either, and does not reach storage.
  const once = privateDir();
  await lib().stage(stageArgs(storage, once, data, { podUid: otherUid, podCert: selfSigned(keys, otherUid).cert }));
  const before = storage.requests.length;
  await assert.rejects(lib().stage(stageArgs(storage, once, data, { podUid: otherUid, podCert: selfSigned(keys, otherUid).cert })), /input-record/);
  assert.equal(storage.requests.length, before);
}));

// Review 12: the create can be committed while its reply is lost. stage writes input-intent.json before it sends the
// create, and on a lost reply or a 5xx takes the one generation at the exact name whose bytes are the staged ciphertext.
const stagedKey = `theorem-build-io/in/infra/run-1/${podUid}/inputs.p7m`;
test('stage writes input-intent.json before the create and recovers the committed generation when the reply is lost (review 12)', async () => {
  for (const mode of ['commit-drop', 'commit-503']) {
    await withStorage(async (storage) => {
      storage.faults.upload = new Map([[stagedKey, mode]]);
      const dir = privateDir();
      const intentFile = path.join(dir, 'input-intent.json');
      const client = storage.client();
      const upload = client.upload.bind(client);
      let intentAtUpload = null;
      client.upload = (...args) => {
        intentAtUpload = fs.existsSync(intentFile) ? JSON.parse(fs.readFileSync(intentFile, 'utf8')) : null;
        return upload(...args);
      };
      const record = await lib().stage({ ...stageArgs(storage, dir, inputs()), storage: client });
      const committed = storage.objects.get(stagedKey);
      assert.equal(record.generation, committed.generation, mode);
      // The intent names the committed bytes (an independent digest of what storage holds), and it was on disk when the
      // create was sent.
      assert.deepEqual(intentAtUpload && [intentAtUpload.object, intentAtUpload.size, intentAtUpload.sha256],
        [`in/infra/run-1/${podUid}/inputs.p7m`, committed.data.length, sha256(committed.data)], mode);
      assert.equal(intentAtUpload.plainSha256, record.plainSha256, mode);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'input-record.json'), 'utf8')), record, mode);
      assert.equal((fs.statSync(intentFile).mode & 0o777).toString(8), '600', mode);
      // The recovery read the versions of the exact name and the one generation's bytes.
      assert.ok(storage.requests.some((r) => r.method === 'GET' && r.query.prefix === `in/infra/run-1/${podUid}/inputs.p7m` && r.query.versions === 'true'), mode);
      assert.ok(storage.requests.some((r) => r.method === 'GET' && r.query.generation === committed.generation && r.query.alt === 'media'), mode);
    });
  }
});

test('stage refuses, with no input record, when a lost reply left no generation, other bytes of the same size, or two generations of the bytes (review 12)', async () => {
  for (const mode of ['drop', 'plant', 'twice']) {
    await withStorage(async (storage) => {
      storage.faults.upload = new Map([[stagedKey, mode]]);
      const dir = privateDir();
      await assert.rejects(lib().stage(stageArgs(storage, dir, inputs())), (error) => error instanceof lib().RouteError && error.step === 'upload', mode);
      assert.equal(fs.existsSync(path.join(dir, 'input-record.json')), false, mode);
      const intent = JSON.parse(fs.readFileSync(path.join(dir, 'input-intent.json'), 'utf8'));
      assert.equal(intent.object, `in/infra/run-1/${podUid}/inputs.p7m`, mode);
      // Nothing at the name is deleted: a generation that does not hold the intent is not the route's to remove.
      assert.equal(storage.requests.some((r) => r.method === 'DELETE'), false, mode);
      assert.equal(storage.versions('theorem-build-io', `in/infra/run-1/${podUid}/inputs.p7m`).length, { drop: 0, plant: 1, twice: 2 }[mode], mode);
      if (mode === 'plant') assert.notEqual(sha256(storage.objects.get(stagedKey).data), intent.sha256);
      if (mode === 'plant') assert.equal(storage.objects.get(stagedKey).data.length, intent.size);
    });
  }
});

// Medium 7 (review 12): a 2xx reply is no proof of which generation holds the bytes unless its body names this exact
// object with a generation and the size sent. Any other 2xx body is ambiguous, and stage takes the one generation at
// the exact name whose size and sha256 are the intent's.
test('stage recovers the committed generation when a 2xx upload reply is null, {}, a string or another object\'s metadata (medium 7)', async () => {
  const modes = ['commit-null', 'commit-empty', 'commit-text', 'commit-other'];
  const outcomes = {};
  for (const mode of modes) {
    await withStorage(async (storage) => {
      storage.faults.upload = new Map([[stagedKey, mode]]);
      const dir = privateDir();
      try {
        const record = await lib().stage(stageArgs(storage, dir, inputs()));
        const committed = storage.objects.get(stagedKey);
        // The generation storage holds, and its bytes' size and digest computed here from what storage holds.
        assert.deepEqual([record.generation, record.size, record.sha256], [committed.generation, committed.data.length, sha256(committed.data)]);
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'input-record.json'), 'utf8')), record);
        // The recovery listed the versions of the exact name and read that generation's bytes.
        assert.ok(storage.requests.some((r) => r.method === 'GET' && r.query.prefix === `in/infra/run-1/${podUid}/inputs.p7m` && r.query.versions === 'true'), 'versions read');
        assert.ok(storage.requests.some((r) => r.method === 'GET' && r.query.generation === committed.generation && r.query.alt === 'media'), 'bytes read');
        outcomes[mode] = 'recovered';
      } catch (error) {
        outcomes[mode] = `${error.name}: ${error.message.split('\n')[0]}`;
      }
    });
  }
  assert.deepEqual(outcomes, Object.fromEntries(modes.map((mode) => [mode, 'recovered'])));
});

test('stage refuses, with no input record, a null 2xx upload reply when the generation at the name holds other bytes (medium 7)', () => withStorage(async (storage) => {
  storage.faults.upload = new Map([[stagedKey, 'plant-null']]);
  const dir = privateDir();
  await assert.rejects(lib().stage(stageArgs(storage, dir, inputs())), (error) => error instanceof lib().RouteError && error.step === 'upload');
  assert.equal(fs.existsSync(path.join(dir, 'input-record.json')), false);
  const intent = JSON.parse(fs.readFileSync(path.join(dir, 'input-intent.json'), 'utf8'));
  // Control: the generation there has the intent's size and other bytes, and nothing was deleted.
  assert.deepEqual([storage.objects.get(stagedKey).data.length === intent.size, sha256(storage.objects.get(stagedKey).data) === intent.sha256], [true, false]);
  assert.equal(storage.requests.some((r) => r.method === 'DELETE'), false);
}));

test('stage refuses a pod certificate whose CN is not the pod UID, before any upload', () => withStorage(async (storage) => {
  const data = inputs();
  const wrong = selfSigned(keys, `x${podUid.slice(1)}`);
  await assert.rejects(lib().stage(stageArgs(storage, privateDir(), data, { podCert: wrong.cert })), /CN/);
  assert.equal(storage.requests.length, 0);
}));

test('stage prints nothing but its STAGED line through the CLI', () => withStorage(async (storage) => {
  const dir = privateDir();
  const data = inputs();
  const bin = plainDir('bin');
  fs.writeFileSync(path.join(bin, 'gcloud'), `#!/bin/sh\n[ "$*" = "auth print-access-token" ] || exit 9\necho ${storage.token}\n`, { mode: 0o700 });
  const result = await cli(['stage', '--private', dir, '--profile', 'rehearsal', '--run', RUN,
    '--pod-uid', podUid, '--pod-cert', podKey().cert, '--canary', data.canary, '--storage-url', storage.baseUrl,
    ...Object.values(data.files)], { env: { PATH: `${bin}:${process.env.PATH}` } });
  assert.equal(result.status, 0, result.stderr);
  const object = storage.objects.get(`theorem-build-io/in/infra/run-1/${podUid}/inputs.p7m`);
  assert.equal(result.stdout, `STAGED gs://theorem-build-io/in/infra/run-1/${podUid}/inputs.p7m ${object.generation} ${object.data.length} ${sha256(object.data)}\n`);
  assert.equal(result.stderr, '');
}));

// High 4 (round-one review 6): a staging refusal names no input. A directory whose basename is the canary, among the
// inputs, is refused with the fixed code input-not-file; its name is kept only in the private dir's stage-refusal.json.
test('the stage CLI refuses an input that is not a regular file with a fixed code that names no input (high 4)', () => withStorage(async (storage) => {
  const dir = privateDir();
  const data = inputs();
  const planted = path.join(plainDir('planted'), data.canaryValue);
  fs.mkdirSync(planted);
  const args = (into, input) => ['stage', '--private', into, '--profile', 'rehearsal', '--run', RUN, '--pod-uid', podUid, '--pod-cert', podKey().cert,
    '--canary', data.canary, '--storage-url', storage.baseUrl, ...Object.values(data.files), input];
  const env = { PATH: `${fakeGcloud(storage)}:${process.env.PATH}` };
  const result = await cli(args(dir, planted), { env });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr.includes(data.canaryValue), false, result.stderr);
  assert.match(result.stderr, /^private-route stage: [^\n]*\(input-not-file\)\n$/);
  assert.equal(storage.requests.length, 0);
  // The name stays in the private dir alone (0600).
  const kept = path.join(dir, 'stage-refusal.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(kept, 'utf8')), { refusal: 'input-not-file', input: data.canaryValue });
  assert.equal((fs.statSync(kept).mode & 0o777).toString(8), '600');
  // Control: the same basename as a regular file stages, and nothing names it.
  const regular = path.join(plainDir('regular'), data.canaryValue);
  fs.writeFileSync(regular, 'public bytes\n');
  const staged = await cli(args(privateDir(), regular), { env });
  assert.equal(staged.status, 0, staged.stderr);
  assert.equal(`${staged.stdout}${staged.stderr}`.includes(data.canaryValue), false);
}));

// pod-cert -------------------------------------------------------------------

// A kubectl fake over clusters reached by context names (several names may reach
// one cluster, as `dispatch` and its gke_ alias do). Used in process and, through a
// `kubectl` wrapper on PATH, by the CLI.
const fakeKubectl = path.join(scratch, 'fake-kubectl.cjs');
fs.writeFileSync(fakeKubectl, `'use strict';
const fs = require('node:fs');
function handle(state, args) {
  const fail = (stderr) => ({ status: 1, stdout: '', stderr });
  const ok = (value) => ({ status: 0, stdout: typeof value === 'string' ? value : JSON.stringify(value), stderr: '' });
  if (args.join(' ') === 'config get-contexts -o name') return ok([...Object.keys(state.contexts), ...(state.unreachable ?? [])].join('\\n') + '\\n');
  const [flag, context, n, namespace, ...rest] = args;
  if (flag !== '--context' || n !== '-n' || namespace !== 'builds') return fail('fake: unexpected arguments');
  if ((state.unreachable ?? []).includes(context)) return fail('Unable to connect to the server: dial tcp: i/o timeout');
  const cluster = state.clusters[state.contexts[context]];
  if (!cluster) return fail('error: context "' + context + '" does not exist');
  const call = rest.join(' ');
  let match;
  if ((match = /^get job (\\S+) -o json$/.exec(call))) {
    const job = cluster.jobs.find((j) => j.metadata.name === match[1]);
    return job ? ok(job) : fail('Error from server (NotFound): jobs.batch "' + match[1] + '" not found');
  }
  if ((match = /^get pods -l job-name=(\\S+) -o json$/.exec(call))) {
    return ok({ kind: 'List', items: cluster.pods.filter((p) => p.metadata.labels?.['job-name'] === match[1]) });
  }
  if ((match = /^get pod (\\S+) -o json$/.exec(call))) {
    const pod = cluster.pods.find((p) => p.metadata.name === match[1]);
    return pod ? ok(pod) : fail('Error from server (NotFound): pods "' + match[1] + '" not found');
  }
  if ((match = /^logs (\\S+) -c build$/.exec(call))) {
    const log = cluster.logs?.[match[1]];
    return log === undefined ? fail('Error from server (BadRequest): container "build" is waiting to start') : ok(log);
  }
  return fail('fake: unsupported call ' + call);
}
module.exports = { handle };
if (require.main === module) {
  const result = handle(JSON.parse(fs.readFileSync(process.env.FAKE_KUBE_STATE, 'utf8')), process.argv.slice(2));
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.status;
}
`);
const kube = require(fakeKubectl);

const jobName = 'infra-6812-t2b-codegraph-seal-abcde';
const managerUid = '11111111-2222-4333-8444-555555555555';
const workerUid = '66666666-7777-4888-9999-000000000000';
const podName = `${jobName}-x7k2p`;
const buildContainer = { name: 'build', image: 'registry.invalid/gcloud@sha256:0123', command: ['/bin/bash', '-c'], args: ['route script'] };

function clusterState({ pods, log, workerLabels, extraJobs = [] } = {}) {
  const manager = { kind: 'Job', metadata: { name: jobName, namespace: 'builds', uid: managerUid }, spec: { managedBy: 'kueue.x-k8s.io/multikueue', template: { spec: { containers: [buildContainer] } } } };
  const worker = {
    kind: 'Job',
    metadata: { name: jobName, namespace: 'builds', uid: workerUid, labels: workerLabels ?? { 'kueue.x-k8s.io/multikueue-origin': 'theorem-multikueue' } },
    spec: { template: { spec: { containers: [buildContainer] } } },
  };
  return {
    contexts: {
      'theorem-multikueue': 'manager', 'gke_theorem-agent-infra_us-central1_theorem-multikueue': 'manager',
      dispatch: 'west', 'gke_theorem-agent-infra_us-west1_dispatch': 'west', 'theorem-us-central1': 'central', 'in-cluster': 'central',
    },
    unreachable: ['grade-us-west1'],
    clusters: {
      manager: { jobs: [manager], pods: [] },
      west: { jobs: [worker, ...extraJobs], pods: pods ?? [workerPod()], logs: { [podName]: log ?? '' } },
      central: { jobs: [], pods: [] },
    },
  };
}

function workerPod({ name = podName, uid = podUid, owner = workerUid, label = workerUid, ready = true } = {}) {
  return {
    kind: 'Pod',
    metadata: {
      name, namespace: 'builds', uid,
      labels: { 'job-name': jobName, 'batch.kubernetes.io/job-name': jobName, 'controller-uid': label, 'batch.kubernetes.io/controller-uid': label },
      ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: jobName, uid: owner, controller: true, blockOwnerDeletion: true }],
    },
    spec: { nodeName: 'node-1', containers: [buildContainer] },
    status: { phase: 'Running', conditions: [{ type: 'Ready', status: ready ? 'True' : 'False' }] },
  };
}

const certLine = (cert, name = podName, uid = podUid) => `INPUT_CERT ${name} ${uid} ${fs.readFileSync(cert).toString('base64')}\n`;
const execOf = (state) => (command, args) => (command === 'kubectl' ? kube.handle(state, args) : { status: 127, stdout: '', stderr: 'not faked' });

function podCertCase(state) {
  const certFile = path.join(plainDir('session'), 'input.pem');
  return { certFile, call: () => lib().podCert({ job: { name: jobName, uid: managerUid }, exec: execOf(state), certFile }) };
}

test('pod-cert binds the one pod of the worker Job, seen through every context, to its INPUT_CERT certificate', () => {
  const c = podCertCase(clusterState({ log: `starting\n${certLine(podKey().cert)}` }));
  const result = c.call();
  assert.equal(result.ready, true);
  assert.deepEqual([result.job, result.jobUid, result.workerJobUid, result.pod, result.podUid], [jobName, managerUid, workerUid, podName, podUid]);
  assert.ok(['dispatch', 'gke_theorem-agent-infra_us-west1_dispatch'].includes(result.context));
  assert.deepEqual(result.unreachable, ['grade-us-west1']);
  assert.deepEqual(fs.readFileSync(c.certFile), fs.readFileSync(podKey().cert));
  assert.equal(result.certSha256, sha256(fs.readFileSync(podKey().cert)));
});

test('pod-cert refuses zero pods and two pods', () => {
  const none = podCertCase(clusterState({ pods: [] }));
  assert.equal(none.call().ready, false);
  assert.equal(fs.existsSync(none.certFile), false);
  const two = podCertCase(clusterState({ pods: [workerPod(), workerPod({ name: `${jobName}-q9w4e`, uid: otherUid })], log: certLine(podKey().cert) }));
  assert.throws(two.call, /2 pods/);
  assert.equal(fs.existsSync(two.certFile), false);
});

test('pod-cert refuses a pod of another Job', () => {
  const strangerUid = '99999999-7777-4888-9999-000000000000';
  for (const pod of [workerPod({ owner: strangerUid }), workerPod({ label: strangerUid }), workerPod({ owner: strangerUid, label: strangerUid })]) {
    const c = podCertCase(clusterState({ pods: [pod], log: certLine(podKey().cert) }));
    assert.throws(c.call, /another Job/);
    assert.equal(fs.existsSync(c.certFile), false);
  }
  // A Job of the same name that MultiKueue did not dispatch from the manager.
  const foreign = podCertCase(clusterState({ workerLabels: {}, log: certLine(podKey().cert) }));
  assert.throws(foreign.call, /multikueue/i);
});

// Review 5 (C, replaced UIDs): discovery adds to its caller's record each worker Job UID and pod UID it validated for the
// manager Job, on a poll that finds no pod yet too, and never one it did not validate: a Job of the manager Job's name not
// dispatched from the manager or running another build container, or a pod of another Job or running another build
// container. Each of those is refused, and the record keeps what was validated before the refusal.
test('findWorkerPod records each worker Job and pod UID it validated for its caller, and no other (review 5 C)', () => {
  const discover = (state) => {
    const validated = { workers: new Set(), pods: new Set() };
    let outcome;
    try {
      const found = lib().findWorkerPod({ job: { name: jobName, uid: managerUid }, exec: execOf(state), validated });
      outcome = found.ready ? 'ready' : found.reason;
    } catch (error) {
      outcome = error instanceof lib().RouteError ? error.message : `${error}`;
    }
    return [outcome, [...validated.workers], [...validated.pods]];
  };
  const centralUid = 'c3c3c3c3-2d2d-4e3e-8f4f-5a5a5a5a5a5a';
  const strangerUid = '99999999-7777-4888-9999-000000000000';
  const anotherContainer = { ...buildContainer, args: ['another script'] };
  // A good worker Job through the first worker context (theorem-us-central1), then one with another build container (dispatch).
  const twoClusters = clusterState();
  const centralWorker = structuredClone(twoClusters.clusters.west.jobs[0]);
  centralWorker.metadata.uid = centralUid;
  twoClusters.clusters.central.jobs.push(centralWorker);
  twoClusters.clusters.west.jobs[0].spec.template.spec.containers = [anotherContainer];
  const anotherPod = workerPod();
  anotherPod.spec.containers = [anotherContainer];
  const cases = {
    found: clusterState(),
    'no pod yet': clusterState({ pods: [] }),
    'another origin': clusterState({ workerLabels: { 'kueue.x-k8s.io/multikueue-origin': 'another-manager' } }),
    'another build container after a good one': twoClusters,
    'a pod of another Job': clusterState({ pods: [workerPod({ owner: strangerUid, label: strangerUid })] }),
    'a pod of another build container': clusterState({ pods: [anotherPod] }),
  };
  assert.deepEqual(Object.fromEntries(Object.entries(cases).map(([label, state]) => [label, discover(state)])), {
    found: ['ready', [workerUid], [podUid]],
    'no pod yet': ['no pod yet', [workerUid], []],
    'another origin': [`pod-cert: Job ${jobName} in context dispatch was not dispatched by MultiKueue from theorem-multikueue`, [], []],
    'another build container after a good one': [`pod-cert: Job ${jobName} in context dispatch runs another build container`, [centralUid], []],
    'a pod of another Job': [`pod-cert: pod ${podName} belongs to another Job`, [workerUid], []],
    'a pod of another build container': [`pod-cert: pod ${podName} runs another build container`, [workerUid], []],
  });
});

test('pod-cert refuses a certificate whose CN differs from the pod UID', () => {
  const wrong = selfSigned(keys, otherUid);
  const c = podCertCase(clusterState({ log: certLine(wrong.cert) }));
  assert.throws(c.call, /CN/);
  assert.equal(fs.existsSync(c.certFile), false);
});

test('pod-cert waits for the INPUT_CERT line and refuses two lines or a line naming another pod', () => {
  assert.equal(podCertCase(clusterState({ log: 'starting\n' })).call().ready, false);
  const twice = podCertCase(clusterState({ log: certLine(podKey().cert).repeat(2) }));
  assert.throws(twice.call, /2 INPUT_CERT/);
  const other = podCertCase(clusterState({ log: certLine(podKey().cert, podName, otherUid) }));
  assert.throws(other.call, /another pod/);
});

test('the pod-cert CLI writes pod-cert.json and input.pem to the session dir, and refuses zero pods', async () => {
  const bin = plainDir('bin');
  fs.writeFileSync(path.join(bin, 'kubectl'), `#!/bin/sh\nexec "${process.execPath}" "${fakeKubectl}" "$@"\n`, { mode: 0o700 });
  const run = async (state) => {
    const stateFile = path.join(plainDir('state'), 'state.json');
    fs.writeFileSync(stateFile, JSON.stringify(state));
    const session = plainDir('session');
    const result = await cli(['pod-cert', '--job', jobName, '--job-uid', managerUid, '--session-dir', session],
      { env: { PATH: `${bin}:${process.env.PATH}`, FAKE_KUBE_STATE: stateFile } });
    return { result, session };
  };
  const good = await run(clusterState({ log: certLine(podKey().cert) }));
  assert.equal(good.result.status, 0, good.result.stderr);
  assert.match(good.result.stdout, new RegExp(`^POD ${podName} ${podUid} (dispatch|gke_theorem-agent-infra_us-west1_dispatch)\\n$`));
  const receipt = JSON.parse(fs.readFileSync(path.join(good.session, 'pod-cert.json'), 'utf8'));
  assert.deepEqual([receipt.pod, receipt.podUid, receipt.workerJobUid], [podName, podUid, workerUid]);
  assert.deepEqual(fs.readFileSync(path.join(good.session, 'input.pem')), fs.readFileSync(podKey().cert));
  const none = await run(clusterState({ pods: [] }));
  assert.equal(none.result.status, 1);
  assert.equal(none.result.stdout, '');
  assert.deepEqual(fs.readdirSync(none.session), []);
});

// collect-job ----------------------------------------------------------------

// The template shape cluster-job.test.cjs uses.
const jobTemplate = {
  kind: 'Job',
  metadata: {
    namespace: 'builds',
    annotations: { 'theorem.dev/head': HEAD },
    labels: { 'theorem.dev/omp-session': '12345678-0000-0000-0000-000000000000' },
  },
  spec: { template: {
    metadata: { labels: {}, annotations: {} },
    spec: {
      serviceAccountName: 'builds-template',
      serviceAccount: 'builds-template',
      containers: [{ name: 'build', command: ['/bin/bash', '-c'] }],
      volumes: [{ name: 'scratch', ephemeral: { volumeClaimTemplate: { spec: { resources: { requests: { storage: '1Gi' } } } } } }],
    },
  } },
};
const scriptOf = (job) => job.spec.template.spec.containers[0].args[0];
// Output objects of the contract's Profiles table for repository ID 123456789.
const outputName = `out/infra/run-1/${podUid}/results.p7m`;
const privateBucket = 'theorem-codegraph-bases-test';
const privateName = `harness/v1/github.com/theorem-labs/agent-infra/repositories/123456789/run-1/${podUid}/results.p7m`;
const collectPodUid = '77777777-8888-4999-aaaa-bbbbbbbbbbbb';
const resultLineOf = (bucket, name, generation, bytes) => `RESULT_OBJECT ${bucket} ${name} ${generation} ${bytes.length} ${sha256(bytes)}`;

function fakeGcloud(storage) {
  const bin = plainDir('bin');
  fs.writeFileSync(path.join(bin, 'gcloud'), `#!/bin/sh\n[ "$*" = "auth print-access-token" ] || exit 9\necho ${storage.token}\n`, { mode: 0o700 });
  return bin;
}

// The port a collect pod started with port 0 bound (the kernel's choice), which it writes to <work>/port before its
// SERVING or REFUSED line. A port this test picked and closed before the pod bound it could be taken in between:
// under parallel load another socket's ephemeral port did, and the pod ended with COLLECT_EXIT 1 (EADDRINUSE).
const boundPort = (scratchRoot) => Number(fs.readFileSync(path.join(scratchRoot, 'collect', 'port'), 'utf8'));

// Runs a Job's bash script on this machine as its pod would, with a fake gcloud on
// PATH. stdout is kept (and appended to logFile) as `kubectl logs` would show it.
function startScript(job, storage, logFile) {
  return watch(spawn('bash', ['-c', scriptOf(job)], { env: { PATH: `${fakeGcloud(storage)}:${process.env.PATH}` } }), logFile);
}

// A running pod script: its stdout as `kubectl logs` would show it, its exit, and waits on both.
function watch(child, logFile) {
  const run = { child, stdout: '', stderr: '', status: undefined };
  child.stdout.on('data', (chunk) => {
    run.stdout += chunk;
    if (logFile) fs.appendFileSync(logFile, chunk);
  });
  child.stderr.on('data', (chunk) => { run.stderr += chunk; });
  run.exited = new Promise((resolve) => child.on('close', (status) => {
    run.status = status;
    resolve(status);
  }));
  run.waitFor = async (pattern) => {
    for (let i = 0; i < 400 && !pattern.test(run.stdout) && run.status === undefined; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return pattern.test(run.stdout);
  };
  // A pod that should end by itself but keeps serving fails the test instead of hanging it.
  run.exitWithin = (ms) => Promise.race([run.exited, new Promise((resolve) => setTimeout(() => resolve('still running'), ms).unref())]);
  run.stop = () => {
    if (run.status === undefined) child.kill();
    return run.exited;
  };
  return run;
}

// The collect Job of the rehearsal profile, pointed at the fake storage and port 0, running locally; `port` is the
// port it bound, readable once it printed SERVING or REFUSED.
async function collectPod(storage, resultLine, logFile) {
  const scratchRoot = plainDir('scratch');
  const job = lib().collectJob({ template: jobTemplate, profile: 'rehearsal', run: RUN, podUid, resultLine, port: 0, storageUrl: storage.baseUrl, scratch: scratchRoot });
  return { scratchRoot, job, run: startScript(job, storage, logFile), get port() { return boundPort(scratchRoot); } };
}

test('the collect Job runs as the profile account, once, for at most an hour, without a token mount, and names only its ciphertext', () => {
  const generation = '1767225600000009';
  const bytes = Buffer.from('ciphertext');
  for (const [profile, account, repositoryId, bucket, name] of [
    ['private', 'codegraph-bases-acceptance', 123456789, privateBucket, privateName],
    ['rehearsal', 'builds-template', undefined, 'theorem-build-io', outputName],
  ]) {
    const job = lib().collectJob({ template: jobTemplate, profile, run: RUN, repositoryId, podUid, resultLine: resultLineOf(bucket, name, generation, bytes) });
    const pod = job.spec.template.spec;
    assert.equal(pod.serviceAccountName, account, profile);
    assert.ok(pod.serviceAccount === undefined || pod.serviceAccount === account, profile);
    assert.equal(pod.automountServiceAccountToken, false, profile);
    assert.equal(job.spec.backoffLimit, 0);
    assert.equal(job.spec.activeDeadlineSeconds, 3600);
    assert.equal(job.metadata.name, undefined);
    assert.match(job.metadata.generateName, /^[a-z0-9-]+-$/);
    assert.equal(job.metadata.namespace, 'builds');
    assert.equal(job.metadata.labels['theorem.dev/omp-session'], '12345678-0000-0000-0000-000000000000');
    assert.deepEqual(pod.containers.map((c) => [c.name, c.command]), [['build', ['/bin/bash', '-c']]]);
    const script = scriptOf(job);
    assert.match(script, /python3 -B /);
    const config = JSON.parse(JSON.parse(/CONFIG = json\.loads\(("(?:[^"\\]|\\.)*")\)/.exec(script)[1]));
    assert.deepEqual([config.api, config.bucket, config.object, config.generation, config.size, config.sha256, config.port],
      ['https://storage.googleapis.com', bucket, name, generation, bytes.length, sha256(bytes), 18755], profile);
    for (const plain of ['/scratch/private', '/scratch/results', 'inputs.tar', 'results.tar', 'receipt', 'canary', 'tee ', 'run.log', 'openssl']) {
      assert.equal(script.includes(plain), false, `${profile} Job names ${plain}`);
    }
  }
  assert.equal(jobTemplate.spec.template.spec.serviceAccountName, 'builds-template', 'the template is not changed');
});

// A Kubernetes quantity in base units (cores or bytes), read here rather than by the code under test.
const quantity = (text) => {
  const match = /^([0-9]+(?:\.[0-9]+)?)(m|Ki|Mi|Gi|Ti|k|M|G|T)?$/.exec(String(text));
  assert.ok(match, `quantity ${text}`);
  return Number(match[1]) * ({ m: 1e-3, Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40, k: 1e3, M: 1e6, G: 1e9, T: 1e12 }[match[2]] ?? 1);
};

// Tester smaller point: the collect pod runs one small server with one ciphertext, so it asks for 1 CPU and 2 GiB (the
// size that a manager server dry run admitted on 2027-01-01, where 100m was refused for the 1-CPU floor), not the harness
// template's size, and a scratch claim that holds the RESULT_OBJECT. The harness's measured size record is not its own.
test('the collect Job asks for 1 CPU and 2 GiB with requests equal to limits, a small disk, and a scratch claim that holds its ciphertext', () => {
  const GiB = 2 ** 30;
  const template = structuredClone(jobTemplate);
  const harnessSize = { cpu: '4', memory: '16Gi', 'ephemeral-storage': '18Gi' };
  template.spec.template.spec.containers[0].resources = { requests: { ...harnessSize }, limits: { ...harnessSize } };
  template.spec.template.spec.volumes[0].ephemeral.volumeClaimTemplate.spec.resources.requests.storage = '20Gi';
  template.metadata.annotations['size.theorem.dev/source'] = 'measured';
  template.metadata.annotations['size.theorem.dev/build'] = '{"basis":"the harness build"}';
  for (const size of [10, 5 * GiB + 1]) {
    const line = `RESULT_OBJECT theorem-build-io ${outputName} 1767225600000009 ${size} ${'c'.repeat(64)}`;
    const job = lib().collectJob({ template, profile: 'rehearsal', run: RUN, podUid, resultLine: line });
    const { resources } = job.spec.template.spec.containers[0];
    assert.deepEqual(resources.requests, resources.limits, `${size}`);
    assert.equal(quantity(resources.requests.cpu), 1, `${size}`);
    assert.equal(quantity(resources.requests.memory), 2 * GiB, `${size}`);
    const disk = quantity(resources.requests['ephemeral-storage']);
    assert.ok(disk > 0 && disk <= 2 * GiB, `${size}: ephemeral-storage ${disk}`);
    const claim = quantity(job.spec.template.spec.volumes.find((v) => v.name === 'scratch').ephemeral.volumeClaimTemplate.spec.resources.requests.storage);
    assert.ok(claim >= GiB && claim > size, `${size}: claim ${claim}`);
    if (size === 10) assert.ok(claim <= 2 * GiB, `a small ciphertext gets a small claim, not ${claim}`);
    assert.deepEqual(Object.keys(job.metadata.annotations).filter((name) => name.startsWith('size.theorem.dev/')), [], `${size}`);
    // running-heavy-jobs references/sizing.md: size.theorem.dev/source is measured, probe or placeholder.
    assert.equal(job.spec.template.metadata.annotations['size.theorem.dev/source'], 'placeholder', `${size}`);
  }
  assert.deepEqual(template.spec.template.spec.containers[0].resources.requests, harnessSize, 'the template is not changed');
});

test('collect-job refuses a RESULT_OBJECT line of another run, pod, bucket or member', () => {
  const bytes = Buffer.from('ciphertext');
  for (const line of [
    resultLineOf('theorem-build-io', `out/infra/run-2/${podUid}/results.p7m`, '1767225600000009', bytes),
    resultLineOf('theorem-build-io', `out/infra/run-1/${otherUid}/results.p7m`, '1767225600000009', bytes),
    resultLineOf('other-bucket', outputName, '1767225600000009', bytes),
    resultLineOf('theorem-build-io', `out/infra/run-1/${podUid}/run.log`, '1767225600000009', bytes),
    `RESULT_OBJECT theorem-build-io ${outputName} 1767225600000009 10`,
  ]) {
    assert.throws(() => lib().collectJob({ template: jobTemplate, profile: 'rehearsal', run: RUN, podUid, resultLine: line }), /RESULT_OBJECT/, line);
  }
});

test('the collect pod serves the exact generation on loopback, deletes only that generation, and prints only SERVING and DELETED', () => withStorage(async (storage) => {
  const bytes = randomBytes(5000);
  const older = storage.put('theorem-build-io', outputName, randomBytes(10)); // an older generation, now noncurrent
  const generation = storage.put('theorem-build-io', outputName, bytes);
  const pod = await collectPod(storage, resultLineOf('theorem-build-io', outputName, generation, bytes));
  try {
    assert.equal(await pod.run.waitFor(/^SERVING .*\n/m), true, pod.run.stdout);
    const base = `http://127.0.0.1:${pod.port}`;
    assert.deepEqual(Buffer.from(await (await fetch(`${base}/results.p7m`)).arrayBuffer()), bytes);
    const ask = (body) => fetch(`${base}/delete`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const wrong = await ask({ object: outputName, generation: String(BigInt(generation) - 1n), sha256: sha256(bytes) });
    assert.equal(wrong.status, 409);
    await wrong.body?.cancel();
    assert.equal(storage.objects.has(`theorem-build-io/${outputName}`), true);
    const reply = await (await ask({ object: outputName, generation, sha256: sha256(bytes) })).json();
    assert.deepEqual([reply.status, reply.reason], [404, 'notFound']);
    assert.equal(storage.objects.has(`theorem-build-io/${outputName}`), false);
    const gone = await fetch(`${base}/results.p7m`);
    assert.equal(gone.status, 404);
    await gone.body?.cancel();
    await (await fetch(`${base}/stop`)).body?.cancel();
    assert.equal(await pod.run.exited, 0);
    assert.equal(pod.run.stdout, `SERVING theorem-build-io ${outputName} ${generation} ${sha256(bytes)}\nDELETED ${outputName} ${generation} 404\nCOLLECT_EXIT 0\n`);
    assert.equal(pod.run.stderr, '');
    assert.deepEqual(storage.requests.map((r) => [r.method, r.query.alt ?? null, r.query.ifGenerationMatch ?? r.query.generation]),
      [['GET', null, generation], ['GET', 'media', generation], ['DELETE', null, generation], ['GET', 'json', generation]]);
    // No ciphertext is left: the work dir holds the script and (port 0, tests only) the port file.
    assert.deepEqual(fs.readdirSync(path.join(pod.scratchRoot, 'collect')).sort(), ['port', 'serve.py']);
    // D10: on this versioned bucket the DELETE names the exact generation (a DELETE without it would only make
    // the live version noncurrent, and the GET above would answer 200); the older generation is not touched.
    assert.deepEqual(storage.requests.filter((r) => r.method === 'DELETE').map((r) => [r.query.generation, r.query.ifGenerationMatch]),
      [[generation, generation]]);
    assert.deepEqual(storage.versions('theorem-build-io', outputName), [older]);
  } finally {
    await pod.run.stop();
  }
}));

// Review 8 (D2): a pinned generation whose size or sha256 differs from RESULT_OBJECT gets one REFUSED line bound to
// that object, generation and sha256, with the reason. The pod serves no byte of it, yet still deletes that exact
// generation with the 404 proof when the session asks. A generation that is not there is a metadata failure: the
// pod serves nothing and ends, and the object stays.
test('the collect pod refuses a size or sha256 unlike RESULT_OBJECT with a REFUSED line, serves no byte, and still deletes that generation (review 8, D2)', () => withStorage(async (storage) => {
  const other = sha256(Buffer.from('other'));
  for (const [reason, lineOf, reads] of [
    ['sha256', (generation, bytes) => `RESULT_OBJECT theorem-build-io ${outputName} ${generation} ${bytes.length} ${other}`, [['GET', null], ['GET', 'media']]],
    // The metadata already shows the other size: no byte is downloaded.
    ['size', (generation, bytes) => `RESULT_OBJECT theorem-build-io ${outputName} ${generation} ${bytes.length + 1} ${sha256(bytes)}`, [['GET', null]]],
  ]) {
    storage.requests.length = 0;
    const bytes = randomBytes(5000);
    const generation = storage.put('theorem-build-io', outputName, bytes);
    const resultLine = lineOf(generation, bytes);
    const digest = resultLine.split(' ')[5];
    const pod = await collectPod(storage, resultLine);
    try {
      assert.equal(await pod.run.waitFor(/^REFUSED .*\n/m), true, `${reason}: ${pod.run.stdout}`);
      const base = `http://127.0.0.1:${pod.port}`;
      const served = await fetch(`${base}/results.p7m`);
      assert.equal(served.status, 410, reason);
      assert.equal(Buffer.from(await served.arrayBuffer()).includes(bytes.subarray(0, 32)), false, reason);
      assert.equal(fs.existsSync(path.join(pod.scratchRoot, 'collect', 'results.p7m')), false, reason);
      const reply = await (await fetch(`${base}/delete`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ object: outputName, generation, sha256: digest }),
      })).json();
      assert.deepEqual([reply.status, reply.reason, reply.delete], [404, 'notFound', 204], reason);
      assert.equal(storage.objects.has(`theorem-build-io/${outputName}`), false, reason);
      await (await fetch(`${base}/stop`)).body?.cancel();
      assert.equal(await pod.run.exitWithin(20_000), 0, reason);
      assert.deepEqual([pod.run.stdout, pod.run.stderr],
        [`REFUSED theorem-build-io ${outputName} ${generation} ${digest} ${reason}\nDELETED ${outputName} ${generation} 404\nCOLLECT_EXIT 0\n`, ''], reason);
      assert.deepEqual(storage.requests.map((r) => [r.method, r.query.alt ?? null]), [...reads, ['DELETE', null], ['GET', 'json']], reason);
      assert.deepEqual(storage.requests.filter((r) => r.method === 'DELETE').map((r) => [r.query.generation, r.query.ifGenerationMatch]), [[generation, generation]]);
    } finally {
      await pod.run.stop();
    }
  }
  const bytes = randomBytes(5000);
  const generation = storage.put('theorem-build-io', outputName, bytes);
  const pod = await collectPod(storage, resultLineOf('theorem-build-io', outputName, String(BigInt(generation) + 1n), bytes));
  try {
    assert.deepEqual([await pod.run.exitWithin(20_000), pod.run.stdout, pod.run.stderr], [1, 'COLLECT_FAILED metadata\nCOLLECT_EXIT 1\n', '']);
    assert.equal(fs.existsSync(path.join(pod.scratchRoot, 'collect', 'results.p7m')), false);
  } finally {
    await pod.run.stop();
  }
  assert.equal(storage.objects.has(`theorem-build-io/${outputName}`), true);
}));

// D9: the collect pod's end marker is on every exit path, so its log stream holds the whole log only when it
// holds COLLECT_EXIT. The served-and-deleted exit (0) and a refusal (1) are in the two tests above.
test('the collect pod prints its end marker COLLECT_EXIT also on an uncaught exception and on SIGTERM (D9)', () => withStorage(async (storage) => {
  const bytes = randomBytes(5000);
  const generation = storage.put('theorem-build-io', outputName, bytes);
  const resultLine = resultLineOf('theorem-build-io', outputName, generation, bytes);
  // An uncaught exception: another process holds the loopback port, so the server cannot bind after its download.
  const taken = net.createServer();
  await new Promise((resolve) => taken.listen(0, '127.0.0.1', resolve));
  try {
    const job = lib().collectJob({ template: jobTemplate, profile: 'rehearsal', run: RUN, podUid, resultLine, port: taken.address().port, storageUrl: storage.baseUrl, scratch: plainDir('scratch') });
    const run = startScript(job, storage);
    try {
      assert.deepEqual([await run.exitWithin(20_000), run.stdout, run.stderr], [1, 'COLLECT_EXIT 1\n', '']);
    } finally {
      await run.stop();
    }
  } finally {
    taken.close();
  }
  // SIGTERM while serving (the pod's deadline, or the pod deleted).
  const pod = await collectPod(storage, resultLine);
  try {
    assert.equal(await pod.run.waitFor(/^SERVING .*\n/m), true, pod.run.stdout);
    pod.run.child.kill('SIGTERM');
    assert.deepEqual([await pod.run.exitWithin(20_000), pod.run.stdout.split('\n').slice(1), pod.run.stderr], [143, ['COLLECT_EXIT 143', ''], '']);
  } finally {
    await pod.run.stop();
  }
}));

// D9: the default follow is `kubectl logs -f` through the pod's own context, every container, into a file it
// makes (0600, never one that exists); `ended` resolves when kubectl exits and stop ends a stream still open.
test('the default follow runs kubectl logs -f through the pod\'s context into a new 0600 file, and stop ends it (D9)', async () => {
  const bin = plainDir('bin');
  const argsFile = path.join(bin, 'args');
  fs.writeFileSync(path.join(bin, 'kubectl'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\nprintf 'INPUT_CERT a b c\\n'\n[ "$FAKE_FOLLOW_HOLD" = 1 ] && exec sleep 30\nexit 0\n`, { mode: 0o700 });
  const savedPath = process.env.PATH;
  const follow = (file, hold) => {
    process.env.PATH = `${bin}:${savedPath}`;
    process.env.FAKE_FOLLOW_HOLD = hold ? '1' : '0';
    try {
      return lib().followLog({ context: 'dispatch', pod: podName, file });
    } finally {
      process.env.PATH = savedPath;
      delete process.env.FAKE_FOLLOW_HOLD;
    }
  };
  const dir = privateDir();
  const file = path.join(dir, 'harness-pod.log');
  assert.equal(await follow(file, false).ended, 0);
  assert.deepEqual(fs.readFileSync(argsFile, 'utf8').split('\n').filter(Boolean), ['--context', 'dispatch', '-n', 'builds', 'logs', '-f', podName, '--all-containers=true']);
  assert.equal(fs.readFileSync(file, 'utf8'), 'INPUT_CERT a b c\n');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  // A file that exists is never written over, and no kubectl runs.
  fs.rmSync(argsFile);
  assert.throws(() => follow(file, false), { code: 'EEXIST' });
  assert.equal(fs.existsSync(argsFile), false);
  assert.equal(fs.readFileSync(file, 'utf8'), 'INPUT_CERT a b c\n');
  // stop ends a stream that is still open; what it wrote stays.
  const heldFile = path.join(dir, 'collect-pod.log');
  const held = follow(heldFile, true);
  for (let i = 0; i < 100 && !(fs.existsSync(argsFile) && fs.readFileSync(heldFile, 'utf8') !== ''); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  held.stop();
  assert.equal(await held.ended, 'SIGTERM');
  assert.equal(fs.readFileSync(heldFile, 'utf8'), 'INPUT_CERT a b c\n');
});

test('the collect-job CLI prints only the Job JSON and refuses a RESULT_OBJECT line of another run', async () => {
  const bytes = Buffer.from('ciphertext');
  const args = (line) => ['collect-job', '--profile', 'rehearsal', '--run', RUN, '--pod-uid', podUid, '--result-line', line];
  const made = await cli(args(resultLineOf('theorem-build-io', outputName, '1767225600000009', bytes)), { input: JSON.stringify(jobTemplate) });
  assert.equal(made.status, 0, made.stderr);
  assert.equal(made.stdout.endsWith('}\n') && made.stdout.indexOf('\n') === made.stdout.length - 1, true);
  assert.equal(JSON.parse(made.stdout).kind, 'Job');
  const refused = await cli(args(resultLineOf('theorem-build-io', `out/infra/run-2/${podUid}/results.p7m`, '1767225600000009', bytes)),
    { input: JSON.stringify(jobTemplate) });
  assert.deepEqual([refused.status, refused.stdout], [1, '']);
});

// collect --------------------------------------------------------------------

// One collector key pair, copied into each private dir (keygen has its own tests).
let collectorCache;
function collectorKey() {
  collectorCache ??= selfSigned(keys, 'collector-run-1');
  return collectorCache;
}

// The pod's end of the route (contract, Pod side 6 and 7) with real tar and openssl. `members` replaces the
// archive members beside receipt.json (name to content); `receiptText` replaces receipt.json's text.
function podResults({ receipt, cipher = '-aes-256-gcm', runLog, cert = collectorKey().cert, members: given, receiptText }) {
  const dir = plainDir('pod');
  const members = given ?? { 'route.log': Buffer.from('route\n'), 'run.log': Buffer.from(runLog ?? 'run\n'), 'observations.tgz': randomBytes(3000) };
  const files = {};
  for (const [name, content] of Object.entries(members)) {
    fs.writeFileSync(path.join(dir, name), content);
    files[name] = { size: content.length, sha256: sha256(content) };
  }
  fs.writeFileSync(path.join(dir, 'receipt.json'), receiptText ?? JSON.stringify({ ...receipt, files: receipt.files ?? files }));
  execFileSync('tar', ['--format=gnu', '-cf', path.join(dir, 'results.tar'), '-C', dir, 'receipt.json', ...Object.keys(members)]);
  execFileSync('openssl', ['cms', '-encrypt', '-binary', cipher, '-outform', 'DER', '-in', path.join(dir, 'results.tar'),
    '-out', path.join(dir, 'results.p7m'), cert], { stdio: 'ignore' });
  return { bytes: fs.readFileSync(path.join(dir, 'results.p7m')), members };
}

const staged = {
  object: `in/infra/run-1/${podUid}/inputs.p7m`, generation: '1767225500000007', size: 5000,
  sha256: 'a'.repeat(64), plainSha256: 'b'.repeat(64),
};
const identity = { head: HEAD, target: 'codegraph', mode: 'seal', pod: 'route-pod-abcde', podUid };

function pinnedReceipt(overrides = {}) {
  return {
    route: ROUTE, run: RUN, head: HEAD, target: 'codegraph', mode: 'seal', pod: identity.pod, podUid,
    input: { object: staged.object, generation: staged.generation, sha256: staged.sha256, plainSha256: staged.plainSha256 },
    harnessExit: 0, failedStep: null, ...overrides,
  };
}

// Puts the pod's output object in storage and runs the real collect Job script
// locally; collect sees that pod through the fake kubectl (its log is the script's
// stdout, optionally altered) and reaches it directly in place of a port-forward.
// podLine makes the RESULT_OBJECT line that both the collect pod and the session get; mode is the expected mode.
async function collectCase(storage, {
  receipt = pinnedReceipt(), cipher, runLog, members, receiptText, mode, podLine, mutate = (b) => b, sessionSha, alterLog = (log) => log, ready = true,
} = {}) {
  const dir = privateDir();
  fs.copyFileSync(collectorKey().key, path.join(dir, 'collector.key'));
  fs.copyFileSync(collectorKey().cert, path.join(dir, 'collector.pem'));
  fs.writeFileSync(path.join(dir, 'input-record.json'), JSON.stringify(staged));
  const pod = podResults({ receipt, cipher, runLog, members, receiptText });
  const bytes = mutate(pod.bytes);
  const generation = storage.put('theorem-build-io', outputName, bytes);
  const resultLine = podLine ? podLine(generation, bytes) : resultLineOf('theorem-build-io', outputName, generation, bytes);
  const server = await collectPod(storage, resultLine);
  assert.equal(await server.run.waitFor(/^(SERVING|REFUSED) /m), true, server.run.stdout);
  const state = clusterState({ pods: [workerPod({ uid: collectPodUid, ready })] });
  const exec = (command, args) => {
    if (command === 'kubectl' && args.slice(4).join(' ') === `logs ${podName} -c build`) return { status: 0, stdout: alterLog(server.run.stdout), stderr: '' };
    return execOf(state)(command, args);
  };
  const forwards = [];
  return {
    dir, pod, bytes, generation, server, forwards, key: `theorem-build-io/${outputName}`,
    args: {
      privateDir: dir, profile: 'rehearsal', run: RUN, expected: mode ? { ...identity, mode } : identity, collectJob: { name: jobName, uid: managerUid }, exec,
      resultLine: sessionSha ? `RESULT_OBJECT theorem-build-io ${outputName} ${generation} ${bytes.length} ${sessionSha}` : resultLine,
      forward: async (to) => {
        forwards.push(to);
        return { url: `http://127.0.0.1:${server.port}`, stop: () => forwards.push('stopped') };
      },
      pause: () => new Promise((resolve) => setTimeout(resolve, 20)),
    },
  };
}

const withCollect = (options, fn) => withStorage(async (storage) => {
  const c = await collectCase(storage, options);
  try {
    return await fn(c, storage);
  } finally {
    await c.server.run.stop();
  }
});

// A refusal before the readback (the SERVING line differs from RESULT_OBJECT) leaves the ciphertext in place
// and never asks for a delete: the collect pod may be serving another object.
function assertKept(c, storage) {
  assert.equal(fs.existsSync(path.join(c.dir, 'results')), false);
  assert.equal(fs.existsSync(path.join(c.dir, 'results.tar')), false);
  assert.equal(storage.objects.has(c.key), true);
  assert.equal(storage.requests.some((r) => r.method === 'DELETE'), false);
}

// D2: a REFUSED readback (digest, OID, decrypt or receipt) keeps no plaintext, still has the collect pod
// delete the exact output generation, and proves 404 notFound with its DELETED line. Review 6: the refusal is
// the fixed code of the check that failed, never an error text.
async function assertRefusedThenDeleted(c, storage, result, code) {
  assert.equal(result.readback, 'REFUSED');
  assert.equal(result.refusal, code);
  for (const name of ['results', 'results.tar', 'results.unverified']) assert.equal(fs.existsSync(path.join(c.dir, name)), false, name);
  assert.deepEqual(result.output, { object: `gs://${c.key}`, generation: c.generation, status: 'ABSENT', http: 404, reason: 'notFound', line: true, delete: 204 });
  assert.equal(storage.objects.has(c.key), false);
  assert.deepEqual(storage.requests.filter((r) => r.method === 'DELETE').map((r) => r.query.ifGenerationMatch), [c.generation]);
  assert.equal(await c.server.run.exited, 0);
  assert.equal(c.server.run.stdout.split('\n')[1], `DELETED ${outputName} ${c.generation} 404`);
  assert.equal(c.forwards.at(-1), 'stopped');
}

test('collect authenticates the served ciphertext, checks the receipt, then has that generation deleted with a 404 proof', () => withStorage(async (storage) => {
  const canaryValue = `cgcanary-${randomBytes(16).toString('hex')}`;
  const c = await collectCase(storage, { runLog: `harness printed ${canaryValue}\n` });
  try {
    const result = await lib().collect(c.args);
    assert.deepEqual([c.forwards[0].pod, c.forwards[0].port, c.forwards.at(-1)], [podName, 18755, 'stopped']);
    assert.equal(JSON.parse(fs.readFileSync(path.join(c.dir, 'results', 'receipt.json'), 'utf8')).podUid, podUid);
    assert.deepEqual(fs.readFileSync(path.join(c.dir, 'results', 'run.log')), c.pod.members['run.log']);
    assert.deepEqual(fs.readFileSync(path.join(c.dir, 'results', 'observations.tgz')), c.pod.members['observations.tgz']);
    assert.equal(fs.existsSync(path.join(c.dir, 'results.unverified')), false);
    assert.deepEqual([result.harnessExit, result.failedStep, result.sha256, result.collectPodUid], [0, null, sha256(c.bytes), collectPodUid]);
    assert.deepEqual(result.output, { object: `gs://${c.key}`, generation: c.generation, status: 'ABSENT', http: 404, reason: 'notFound', line: true, delete: 204 });
    assert.equal(storage.objects.has(c.key), false);
    assert.equal(await c.server.run.exited, 0);
    assert.equal(c.server.run.stdout, `SERVING theorem-build-io ${outputName} ${c.generation} ${sha256(c.bytes)}\nDELETED ${outputName} ${c.generation} 404\nCOLLECT_EXIT 0\n`);
    assert.equal(JSON.stringify(result).includes(canaryValue), false);
    // Review 6: collect returns no archive member names.
    assert.equal(Object.hasOwn(result, 'members'), false);
  } finally {
    await c.server.run.stop();
  }
}));

test('collect refuses plain EnvelopedData before decrypting', () => withCollect({ cipher: '-aes-256-cbc' }, async (c, storage) => {
  const lengthBytes = c.bytes[1] & 0x80 ? c.bytes[1] & 0x7f : 0;
  assert.deepEqual(c.bytes.subarray(2 + lengthBytes, 2 + lengthBytes + ENVELOPED_DATA_OID.length), ENVELOPED_DATA_OID);
  const result = await lib().collect(c.args);
  await assertRefusedThenDeleted(c, storage, result, 'envelope');
}));

test('collect refuses a ciphertext with one flipped byte (the GCM tag fails)', () => withCollect({
  mutate: (bytes) => {
    const copy = Buffer.from(bytes);
    copy[copy.length - 40] ^= 0x01;
    return copy;
  },
}, async (c, storage) => {
  await assertRefusedThenDeleted(c, storage, await lib().collect(c.args), 'decrypt');
}));

test('collect refuses a sha256 that differs between RESULT_OBJECT, the SERVING line and the served bytes', async () => {
  const other = sha256(Buffer.from('other'));
  await withCollect({ sessionSha: other }, async (c, storage) => {
    await assert.rejects(lib().collect(c.args), /sha256/);
    assert.equal(c.forwards.length, 0);
    assertKept(c, storage);
  });
  await withCollect({ alterLog: (log) => log.replace(/^(SERVING \S+ \S+ \S+ )\S+/m, `$1${other}`) }, async (c, storage) => {
    await assert.rejects(lib().collect(c.args), /sha256/);
    assertKept(c, storage);
  });
  await withCollect({}, async (c, storage) => {
    // The served file changes after the pod checked it: same size, other bytes.
    fs.writeFileSync(path.join(c.server.scratchRoot, 'collect', 'results.p7m'), randomBytes(c.bytes.length));
    await assertRefusedThenDeleted(c, storage, await lib().collect(c.args), 'sha256');
    assert.equal(fs.existsSync(path.join(c.dir, 'results.p7m')), true);
  });
});

// Review 8 (D2): the collect pod's REFUSED line is the readiness line. The session reads no byte, still has that
// exact generation deleted with the 404 proof, and returns a fixed code. A REFUSED line that is not bound to the
// pinned object, generation and sha256, or names another reason, is refused before any delete.
test('collect takes the collect pod\'s REFUSED line, reads no byte, has that generation deleted with a 404 proof, and returns a fixed code (review 8, D2)', async () => {
  const other = sha256(Buffer.from('other'));
  const otherSha = (generation, bytes) => `RESULT_OBJECT theorem-build-io ${outputName} ${generation} ${bytes.length} ${other}`;
  const otherSize = (generation, bytes) => `RESULT_OBJECT theorem-build-io ${outputName} ${generation} ${bytes.length + 1} ${sha256(bytes)}`;
  for (const [podLine, code] of [[otherSha, 'collect-pod-sha256'], [otherSize, 'collect-pod-size']]) {
    await withCollect({ podLine }, async (c, storage) => {
      assert.match(c.server.run.stdout, /^REFUSED /);
      const result = await lib().collect(c.args);
      await assertRefusedThenDeleted(c, storage, result, code);
      assert.deepEqual([result.sha256, result.size, result.harnessExit, result.failedStep], [null, null, null, null]);
      assert.equal(fs.existsSync(path.join(c.dir, 'results.p7m')), false);
    });
  }
  for (const alterLog of [(log) => log.replace(/^(REFUSED \S+ \S+ )\S+/m, '$11767225600000999'), (log) => log.replace(/ sha256$/m, ' other')]) {
    await withCollect({ podLine: otherSha, alterLog }, async (c, storage) => {
      await assert.rejects(lib().collect(c.args), (error) => error.notReady !== true && /REFUSED/.test(error.message));
      assertKept(c, storage);
    });
  }
});

// Review 6: a refusal is the fixed code of the check that failed, never an error text or a member name, and collect
// returns no member names. The canary names an extra member here; it must not reach the return.
test('collect refusals are fixed codes that name no member, and collect returns no member names (review 6)', async () => {
  const canaryValue = `cgcanary-${randomBytes(16).toString('hex')}`;
  const members = () => ({ 'route.log': Buffer.from('route\n'), 'run.log': Buffer.from('run\n'), 'observations.tgz': randomBytes(300) });
  await withCollect({ members: { ...members(), [`${canaryValue}.log`]: Buffer.from('x\n') } }, async (c, storage) => {
    const result = await lib().collect(c.args);
    await assertRefusedThenDeleted(c, storage, result, 'members');
    assert.equal(JSON.stringify(result).includes(canaryValue), false);
    assert.equal(Object.hasOwn(result, 'members'), false);
  });
  const given = members();
  const files = Object.fromEntries(Object.entries(given).map(([name, content]) => [name, { size: content.length, sha256: sha256(content) }]));
  files['run.log'] = { ...files['run.log'], sha256: sha256(Buffer.from('other\n')) };
  await withCollect({ members: given, receipt: pinnedReceipt({ files }) }, async (c, storage) => {
    const result = await lib().collect(c.args);
    await assertRefusedThenDeleted(c, storage, result, 'receipt-files');
    assert.equal(JSON.stringify(result).includes('run.log'), false);
  });
  for (const [options, code] of [
    [{ receiptText: 'not json' }, 'receipt-unreadable'],
    [{ receiptText: 'null' }, 'receipt-unreadable'],
    [{ receipt: pinnedReceipt({ harnessExit: '0' }) }, 'receipt-exit'],
    [{ receipt: pinnedReceipt({ failedStep: 'unpack' }) }, 'receipt-step'],
  ]) {
    await withCollect(options, async (c, storage) => {
      await assertRefusedThenDeleted(c, storage, await lib().collect(c.args), code);
    });
  }
});

// The archive members each mode's pod packages, from the real generator: cluster-job.cjs makes the private
// agent-infra Job of each mode (fake gh only), and that Job's own route_sha256 and route_package functions run here,
// with /scratch moved under a scratch root, once without the harness's run.log (a pod whose harness never ran) and
// once with it. The modes are the ones cluster-job.cjs's CLI accepts; a made-up mode shows that it refuses others.
const generatorModes = ['graph', 'performance', 'measure-first', 'c-r2', 'allocation', 'read-timing', 'seal', 'c-r3'];
async function packagedMembers() {
  const generator = path.join(path.dirname(modulePath), 'cluster-job.cjs');
  const bin = plainDir('bin');
  fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\nprintf \'%s\\n\' \'{"id":123456789,"full_name":"theorem-labs/agent-infra","private":true}\'\n', { mode: 0o700 });
  const generate = (mode) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [generator, 'agent-infra', mode, HEAD, 'e'.repeat(64), '16', '--service-account', 'codegraph-bases-acceptance',
      '--input', 'gs://theorem-codegraph-source/acceptance/run-1/',
      '--output', 'gs://theorem-codegraph-bases-test/harness/v1/github.com/theorem-labs/agent-infra/repositories/123456789/run-1/',
      '--collector-cert', collectorKey().cert], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.resume();
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout }));
    child.stdin.end(JSON.stringify(jobTemplate));
  });
  const answers = await Promise.all([...generatorModes, 'no-such-mode'].map(generate));
  assert.notEqual(answers.at(-1).status, 0, 'cluster-job.cjs refuses a mode it does not know');
  const sets = new Map();
  generatorModes.forEach((mode, index) => {
    assert.equal(answers[index].status, 0, mode);
    const script = scriptOf(JSON.parse(answers[index].stdout));
    const define = (name) => new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, 'm').exec(script)?.[0] ?? assert.fail(`no ${name} in the ${mode} Job`);
    const packaged = (runLog) => {
      const root = plainDir('package');
      for (const dir of ['private/out', 'private/state', 'results']) fs.mkdirSync(path.join(root, dir), { recursive: true });
      fs.writeFileSync(path.join(root, 'private', 'route.log'), 'route\n');
      if (runLog) fs.writeFileSync(path.join(root, 'results', 'run.log'), 'run\n');
      const functions = `${define('route_sha256')}${define('route_package')}`.replaceAll('/scratch/', `${root}/`);
      execFileSync('bash', ['-c', `set -euo pipefail\nroute_state='${root}/private/state'\nroute_input_object=x\nroute_input_failed=\n${functions}route_package\n`],
        { env: { PATH: process.env.PATH, ROUTE_RUN: RUN, POD_NAME: podName, POD_UID: podUid }, stdio: ['ignore', 'ignore', 'pipe'] });
      return execFileSync('tar', ['-tf', path.join(root, 'private', 'results.tar')], { encoding: 'utf8' }).trim().split('\n').sort();
    };
    sets.set(mode, { required: packaged(false), all: packaged(true) });
  });
  return sets;
}

// Review 6: the archive member set is fixed per mode (contract, Pod side 6), as each mode's generated Job packages
// it: collect accepts that set (with and without run.log) and refuses a set another mode packages, or the set with
// one member missing, with the code members.
test('collect accepts exactly the archive members each mode\'s generated Job packages, and refuses another set with the code members (review 6)', async () => {
  const sets = await packagedMembers();
  const contents = (names) => Object.fromEntries(names.filter((name) => name !== 'receipt.json').map((name) => [name, randomBytes(200)]));
  const accepts = async (mode, names) => withCollect({ mode, receipt: pinnedReceipt({ mode }), members: contents(names) }, async (c) => {
    const result = await lib().collect(c.args);
    assert.deepEqual([result.readback, result.refusal], ['OK', null], `${mode}: ${names}`);
    assert.deepEqual(fs.readdirSync(path.join(c.dir, 'results')).sort(), names);
  });
  const refuses = async (mode, names) => withCollect({ mode, receipt: pinnedReceipt({ mode }), members: contents(names) }, async (c, storage) => {
    await assertRefusedThenDeleted(c, storage, await lib().collect(c.args), 'members');
  });
  // Each case has its own storage server, private dir and collect pod, so four run at a time.
  const cases = [];
  const seen = new Set();
  for (const [mode, { required, all }] of sets) {
    cases.push(() => accepts(mode, all));
    if (!seen.has(required.join())) {
      seen.add(required.join());
      cases.push(() => accepts(mode, required));
    }
    const other = [...sets.values()].find((set) => set.all.join() !== all.join());
    assert.ok(other, `another mode packages another set than ${mode}`);
    cases.push(() => refuses(mode, other.all));
  }
  const [mode, { required }] = [...sets].find(([, set]) => set.required.length === Math.max(...[...sets.values()].map((s) => s.required.length)));
  for (const name of required.filter((member) => member !== 'receipt.json')) cases.push(() => refuses(mode, required.filter((member) => member !== name)));
  const next = async () => {
    for (let one = cases.shift(); one; one = cases.shift()) await one();
  };
  await Promise.all([next(), next(), next(), next()]);
});

test('collect refuses a receipt that names another pod UID', () => withCollect({ receipt: pinnedReceipt({ podUid: otherUid }) }, async (c, storage) => {
  await assertRefusedThenDeleted(c, storage, await lib().collect(c.args), 'receipt-identity');
}));

test('collect refuses a receipt that names another input generation', () => {
  const receipt = pinnedReceipt();
  receipt.input = { ...receipt.input, generation: '1767225500000008' };
  return withCollect({ receipt }, async (c, storage) => {
    await assertRefusedThenDeleted(c, storage, await lib().collect(c.args), 'receipt-input');
  });
});

// D5: input-key is a pod step of the fixed list (a keygen failure), so a receipt may name it.
test('collect accepts a receipt whose failedStep is the pod\'s input-key step (D5)', () => withCollect({
  receipt: pinnedReceipt({ harnessExit: 1, failedStep: 'input-key' }),
}, async (c, storage) => {
  const result = await lib().collect(c.args);
  assert.deepEqual([result.readback, result.failedStep, result.harnessExit, result.output.status], ['OK', 'input-key', 1, 'ABSENT']);
  assert.equal(storage.objects.has(c.key), false);
}));

test('collect waits while the collect pod is not Ready or has not printed SERVING', async () => {
  for (const [options, reason] of [[{ ready: false }, /Ready/], [{ alterLog: () => 'starting\n' }, /SERVING/]]) {
    await withCollect(options, async (c, storage) => {
      await assert.rejects(lib().collect(c.args), (error) => error.notReady === true && reason.test(error.message));
      assert.equal(c.forwards.length, 0);
      assert.equal(storage.objects.has(c.key), true);
    });
  }
});

test('collect reports PRESENT when storage keeps the object, UNKNOWN on 403 and FAILED on a 404 without notFound, never ABSENT', async () => {
  await withCollect({}, async (c, storage) => {
    storage.faults.ignoreDelete.add(c.key);
    const result = await lib().collect(c.args);
    // The collect pod's DELETE answered 204, yet the generation is still there: both are recorded.
    assert.deepEqual([result.output.status, result.output.http, result.output.delete], ['PRESENT', 200, 204]);
    assert.equal(storage.objects.has(c.key), true);
    assert.equal(await c.server.run.exited, 1);
    assert.deepEqual(c.server.run.stdout.split('\n').slice(1), [`DELETED ${outputName} ${c.generation} 200`, 'COLLECT_EXIT 1', '']);
  });
  await withCollect({}, async (c, storage) => {
    storage.faults.forbidden.add(c.key);
    const result = await lib().collect(c.args);
    assert.deepEqual([result.output.status, result.output.http, result.output.delete], ['UNKNOWN', 403, 403]);
    assert.equal(await c.server.run.exited, 1);
  });
  // The log the session reads claims 404; only the reply's missing notFound reason is left to refuse it.
  await withCollect({ alterLog: (log) => log.replace(/ 404-unproven$/m, ' 404') }, async (c, storage) => {
    storage.faults.bareNotFound.add(c.key);
    const result = await lib().collect(c.args);
    assert.deepEqual([result.output.status, result.output.http, result.output.reason], ['FAILED', 404, 'gone']);
    assert.equal(await c.server.run.exited, 1);
    assert.deepEqual(c.server.run.stdout.split('\n').slice(1), [`DELETED ${outputName} ${c.generation} 404-unproven`, 'COLLECT_EXIT 1', '']);
  });
});

test('the collect CLI port-forwards with kubectl, writes collect.json, and prints only COLLECTED and CLEANUP', () => withStorage(async (storage) => {
  const canaryValue = `cgcanary-${randomBytes(16).toString('hex')}`;
  const dir = privateDir();
  fs.copyFileSync(collectorKey().key, path.join(dir, 'collector.key'));
  fs.copyFileSync(collectorKey().cert, path.join(dir, 'collector.pem'));
  fs.writeFileSync(path.join(dir, 'input-record.json'), JSON.stringify(staged));
  const { bytes } = podResults({ receipt: pinnedReceipt(), runLog: `harness printed ${canaryValue}\n` });
  const generation = storage.put('theorem-build-io', outputName, bytes);
  const resultLine = resultLineOf('theorem-build-io', outputName, generation, bytes);
  const logFile = path.join(plainDir('log'), 'pod.log');
  fs.writeFileSync(logFile, '');
  const server = await collectPod(storage, resultLine, logFile);
  try {
    assert.equal(await server.run.waitFor(/^SERVING /m), true);
    const bin = plainDir('bin');
    fs.writeFileSync(path.join(bin, 'kubectl'), [
      '#!/bin/sh',
      'case " $* " in',
      `  *" port-forward pod/${podName} :18755 --address 127.0.0.1 "*) echo "Forwarding from 127.0.0.1:${server.port} -> 18755"; exec sleep 300 ;;`,
      `  *" logs ${podName} -c build "*) exec cat "${logFile}" ;;`,
      'esac',
      `exec "${process.execPath}" "${fakeKubectl}" "$@"`, ''].join('\n'), { mode: 0o700 });
    const stateFile = path.join(plainDir('state'), 'state.json');
    fs.writeFileSync(stateFile, JSON.stringify(clusterState({ pods: [workerPod({ uid: collectPodUid })] })));
    const session = plainDir('session');
    const result = await cli(['collect', '--private', dir, '--session-dir', session, '--profile', 'rehearsal', '--run', RUN,
      '--head', HEAD, '--target', 'codegraph', '--mode', 'seal', '--pod', identity.pod, '--pod-uid', podUid,
      '--result-line', resultLine, '--collect-job', jobName, '--collect-job-uid', managerUid],
    { env: { PATH: `${bin}:${process.env.PATH}`, FAKE_KUBE_STATE: stateFile } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, [
      `COLLECTED gs://theorem-build-io/${outputName} ${generation} ${sha256(bytes)} harnessExit=0`,
      `CLEANUP gs://theorem-build-io/${outputName} ${generation} ABSENT 404`, ''].join('\n'));
    const written = fs.readFileSync(path.join(session, 'collect.json'), 'utf8');
    // collect.json records the collect pod's DELETE status (tester's smaller point), not only the GET proof.
    assert.deepEqual([JSON.parse(written).output.status, JSON.parse(written).output.delete], ['ABSENT', 204]);
    for (const text of [result.stdout, result.stderr, written]) assert.equal(text.includes(canaryValue), false);
    assert.equal(storage.objects.has(`theorem-build-io/${outputName}`), false);
    assert.equal(await server.run.exited, 0);
  } finally {
    await server.run.stop();
  }
}));

// delete ---------------------------------------------------------------------

function outputAndInput(storage) {
  const output = { bucket: 'theorem-build-io', object: outputName };
  const input = { bucket: 'theorem-build-io', object: `in/infra/run-1/${podUid}/inputs.p7m` };
  output.generation = storage.put(output.bucket, output.object, randomBytes(100));
  input.generation = storage.put(input.bucket, input.object, randomBytes(100));
  return [output, input];
}

test('delete removes each generation under its precondition and proves 404 notFound on that generation', () => withStorage(async (storage) => {
  const targets = outputAndInput(storage);
  const cleanup = await lib().deleteObjects({ objects: targets, storage: storage.client() });
  assert.equal(storage.objects.size, 0);
  assert.deepEqual(cleanup.map((c) => [c.object, c.generation, c.status, c.http]), targets.map((t) =>
    [`gs://${t.bucket}/${t.object}`, t.generation, 'ABSENT', 404]));
  const calls = storage.requests.map((r) => [r.method, decodeURIComponent(r.path.split('/o/')[1]), r.query.ifGenerationMatch ?? r.query.generation]);
  assert.deepEqual(calls, targets.flatMap((t) => [['DELETE', t.object, t.generation], ['GET', t.object, t.generation]]));
}));

test('delete fails when storage answers the delete but keeps the object', () => withStorage(async (storage) => {
  const targets = outputAndInput(storage);
  storage.faults.ignoreDelete.add(`${targets[0].bucket}/${targets[0].object}`);
  const cleanup = await lib().deleteObjects({ objects: targets, storage: storage.client() });
  assert.deepEqual(cleanup.map((c) => c.status), ['PRESENT', 'ABSENT']);
  assert.equal(cleanup[0].http, 200);
}));

test('delete reports UNKNOWN, never absent, when storage answers 403', () => withStorage(async (storage) => {
  const targets = outputAndInput(storage);
  storage.faults.forbidden.add(`${targets[1].bucket}/${targets[1].object}`);
  const cleanup = await lib().deleteObjects({ objects: targets, storage: storage.client() });
  assert.deepEqual(cleanup.map((c) => c.status), ['ABSENT', 'UNKNOWN']);
  assert.equal(cleanup[1].http, 403);
  assert.equal(storage.objects.has(`${targets[1].bucket}/${targets[1].object}`), true);
}));

// D10 (review 9, rehearsal defect 3): the bucket keeps versions. A DELETE without `generation` only makes the live
// version noncurrent, and the exact-generation GET still answers 200.
test('delete names the exact generation on a versioned bucket, so the generation is gone and its GET proves 404 (D10)', () => withStorage(async (storage) => {
  const targets = outputAndInput(storage);
  const cleanup = await lib().deleteObjects({ objects: targets, storage: storage.client() });
  assert.deepEqual(cleanup.map((c) => [c.status, c.http]), [['ABSENT', 404], ['ABSENT', 404]]);
  for (const t of targets) assert.deepEqual(storage.versions(t.bucket, t.object), [], t.object);
  assert.deepEqual(storage.requests.filter((r) => r.method === 'DELETE').map((r) => [r.query.generation, r.query.ifGenerationMatch]),
    targets.map((t) => [t.generation, t.generation]));
  // Control: this fake is a versioned bucket. A DELETE with only the precondition answers 204 and the generation stays.
  const kept = { bucket: 'theorem-build-io', object: `in/infra/run-1/${otherUid}/inputs.p7m` };
  kept.generation = storage.put(kept.bucket, kept.object, randomBytes(10));
  const answer = await fetch(`${storage.baseUrl}/storage/v1/b/${kept.bucket}/o/${encodeURIComponent(kept.object)}?ifGenerationMatch=${kept.generation}`,
    { method: 'DELETE', headers: { Authorization: `Bearer ${storage.token}` } });
  assert.equal(answer.status, 204);
  assert.deepEqual(await storage.client().probe(kept, kept.generation), { http: 200, status: 'PRESENT' });
}));

test('the object-name listing asks for every version, so the name of a noncurrent generation is listed (D10)', () => withStorage(async (storage) => {
  const name = `in/infra/run-1/${podUid}/inputs.p7m`;
  const older = storage.put('theorem-build-io', name, randomBytes(10));
  storage.put('theorem-build-io', name, randomBytes(10));
  storage.objects.delete(`theorem-build-io/${name}`); // the live version is gone; the older one stays noncurrent
  assert.deepEqual(storage.versions('theorem-build-io', name), [older]);
  assert.deepEqual(await storage.client().list('theorem-build-io', 'in/infra/run-1/'), [name]);
  assert.deepEqual(storage.requests.map((r) => [r.method, r.query.versions]), [['GET', 'true']]);
}));

test('delete reports FAILED, never absent, for a 404 whose reason is not notFound', () => withStorage(async (storage) => {
  const targets = outputAndInput(storage);
  storage.faults.bareNotFound.add(`${targets[0].bucket}/${targets[0].object}`);
  const cleanup = await lib().deleteObjects({ objects: targets, storage: storage.client() });
  assert.deepEqual(cleanup.map((c) => [c.status, c.http]), [['FAILED', 404], ['ABSENT', 404]]);
}));

test('the delete CLI deletes the staged input, then (rehearsal) the output generation, writes cleanup.json and fails on any non-absent object', () => withStorage(async (storage) => {
  const [output, input] = outputAndInput(storage);
  const dir = privateDir();
  const session = plainDir('session');
  fs.writeFileSync(path.join(dir, 'input-record.json'), JSON.stringify({ ...staged, generation: input.generation }));
  fs.writeFileSync(path.join(session, 'collect.json'), JSON.stringify({ result: { object: `gs://${output.bucket}/${output.object}`, generation: output.generation } }));
  const args = ['delete', '--private', dir, '--session-dir', session, '--profile', 'rehearsal', '--run', RUN, '--storage-url', storage.baseUrl];
  const env = { PATH: `${fakeGcloud(storage)}:${process.env.PATH}` };
  const result = await cli(args, { env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, [
    `CLEANUP gs://${input.bucket}/${input.object} ${input.generation} ABSENT 404`,
    `CLEANUP gs://${output.bucket}/${output.object} ${output.generation} ABSENT 404`, ''].join('\n'));
  const cleanup = JSON.parse(fs.readFileSync(path.join(session, 'cleanup.json'), 'utf8'));
  assert.deepEqual(cleanup.objects.map((c) => c.status), ['ABSENT', 'ABSENT']);
  assert.equal(storage.objects.size, 0);
  // A second run where storage answers 403 to everything: UNKNOWN, and the command fails.
  fs.rmSync(path.join(session, 'cleanup.json'));
  storage.faults.forbidden.add('*');
  const forbidden = await cli(args, { env });
  assert.equal(forbidden.status, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(session, 'cleanup.json'), 'utf8')).objects.map((c) => c.status), ['UNKNOWN', 'UNKNOWN']);
}));

test('the delete CLI records in cleanup.json whether the pod receipt proved the input read (D11)', () => withStorage(async (storage) => {
  for (const [readback, expected] of [['OK', 'PROVEN'], ['REFUSED', 'UNPROVEN'], [null, 'UNPROVEN']]) {
    const [output, input] = outputAndInput(storage);
    const dir = privateDir();
    const session = plainDir('session');
    fs.writeFileSync(path.join(dir, 'input-record.json'), JSON.stringify({ ...staged, generation: input.generation }));
    if (readback) {
      fs.writeFileSync(path.join(session, 'collect.json'), JSON.stringify({ readback, result: { object: `gs://${output.bucket}/${output.object}`, generation: output.generation } }));
    }
    const result = await cli(['delete', '--private', dir, '--session-dir', session, '--profile', 'rehearsal', '--run', RUN, '--storage-url', storage.baseUrl],
      { env: { PATH: `${fakeGcloud(storage)}:${process.env.PATH}` } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(session, 'cleanup.json'), 'utf8')).inputRead, expected, `${readback}`);
  }
}));

// --help (tester smaller point). The contract names these commands of private-route.cjs (Session side; summary and
// canary-check are route-canary.cjs's) and these of their flags (keygen and run --private, the rehearsal's
// --rehearsal-from and the leak control --control in Profiles).
const CONTRACT_COMMANDS = ['keygen', 'pod-cert', 'stage', 'collect-job', 'collect', 'delete', 'run'];
const CONTRACT_FLAGS = { keygen: ['--private'], run: ['--private', '--rehearsal-from', '--control'] };
test('--help prints each command and its flags, the contract\'s among them, and each command\'s parser accepts every flag it lists', async () => {
  const help = await cli(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.equal(help.stderr, '');
  const listed = {};
  let current = null;
  for (const line of help.stdout.split('\n')) {
    let match;
    if ((match = /^ {2}([a-z][a-z-]*)(?: .*)?$/.exec(line))) listed[current = match[1]] = [];
    else if ((match = /^ {4}(--[a-z][a-z0-9-]*)(?: <value>(?:\.\.\.)?)?$/.exec(line))) listed[current].push(match[1]);
  }
  for (const command of CONTRACT_COMMANDS) assert.ok(listed[command], `${command} is listed`);
  for (const [command, flags] of Object.entries(CONTRACT_FLAGS)) {
    for (const flag of flags) assert.ok(listed[command].includes(flag), `${command} ${flag} is listed`);
  }
  // Independent check: the command's own parser takes each listed flag (the command then fails on the values, never on
  // an unknown option), and refuses a flag it does not list (the control). No cloud tool can run.
  const bin = plainDir('bin');
  for (const tool of ['gh', 'kubectl', 'gcloud']) fs.writeFileSync(path.join(bin, tool), '#!/bin/sh\nexit 97\n', { mode: 0o700 });
  const env = { PATH: `${bin}:${process.env.PATH}` };
  for (const [command, flags] of Object.entries(listed)) {
    const own = await cli([command, '--help'], { env });
    assert.equal(own.status, 0, `${command} --help`);
    for (const flag of flags) assert.ok(own.stdout.split('\n').some((line) => line.trim().split(' ')[0] === flag), `${command} --help lists ${flag}`);
    for (const flag of flags) {
      const answer = await cli([command, flag, 'x'], { env, input: '' });
      assert.doesNotMatch(answer.stderr, /ERR_PARSE_ARGS_/, `${command} ${flag}`);
      assert.notEqual(answer.status, 64, `${command} ${flag}`);
    }
    const unknown = await cli([command, '--no-such-flag', 'x'], { env, input: '' });
    assert.match(unknown.stderr, /ERR_PARSE_ARGS_UNKNOWN_OPTION/, `${command} refuses a flag it does not list`);
  }
});

// cluster-job agreement ------------------------------------------------------

// profileRoute's prefixes, fed to the real cluster-job.cjs generator beside this
// module (fake gh only), are the ones it accepts; one wrong prefix is refused.
test('cluster-job.cjs accepts the input and output prefixes of profileRoute for both profiles and refuses a wrong one', async () => {
  const generator = path.join(path.dirname(modulePath), 'cluster-job.cjs');
  const bin = plainDir('bin');
  fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\n[ -n "$FIXTURE_REPOSITORY" ] || exit 1\nprintf \'%s\\n\' "$FIXTURE_REPOSITORY"\n', { mode: 0o700 });
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    FIXTURE_REPOSITORY: JSON.stringify({ id: 123456789, full_name: 'theorem-labs/agent-infra', private: true }),
  };
  const generate = (target, head, routeArgs) => {
    const template = structuredClone(jobTemplate);
    template.metadata.annotations['theorem.dev/head'] = head;
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [generator, target, 'seal', head, 'e'.repeat(64), '16', ...routeArgs], { env: { ...process.env, ...env } });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
      child.stdin.end(JSON.stringify(template));
    });
  };
  const gs = ({ bucket, prefix }) => `gs://${bucket}/${prefix}`;
  const cert = collectorKey().cert;
  const privateRoute = lib().profileRoute('private', RUN, 123456789);
  const rehearsalRoute = lib().profileRoute('rehearsal', RUN);
  const privateArgs = (output) => ['--service-account', privateRoute.account, '--input', gs(privateRoute.input), '--output', output, '--collector-cert', cert];
  const rehearsalArgs = (output) => ['--rehearsal', '--input', gs(rehearsalRoute.input), '--output', output, '--collector-cert', cert, '--rehearsal-from', '426559e2'.padEnd(40, '0')];
  // Any candidate head: a generated one (public source names no Agent Infrastructure commit, ruling 212).
  const agentInfraHead = randomBytes(20).toString('hex');
  for (const [target, head, args] of [
    ['agent-infra', agentInfraHead, privateArgs(gs(privateRoute.output))],
    ['codegraph', HEAD, rehearsalArgs(gs(rehearsalRoute.output))],
  ]) {
    const made = await generate(target, head, args);
    assert.equal(made.status, 0, `${target}: ${made.stderr}`);
    assert.equal(JSON.parse(made.stdout).kind, 'Job');
  }
  for (const [target, head, args] of [
    ['agent-infra', agentInfraHead, privateArgs(gs(privateRoute.output).replace('/123456789/', '/123456780/'))],
    ['codegraph', HEAD, rehearsalArgs(gs(rehearsalRoute.output).replace('/run-1/', '/run-2/'))],
  ]) {
    const refused = await generate(target, head, args);
    assert.notEqual(refused.status, 0, target);
    assert.match(refused.stderr, /--output must be/, target);
  }
});

// run ------------------------------------------------------------------------

const MULTIKUEUE = 'kueue.x-k8s.io/multikueue';
const collectName = 'infra-6812-t2b-collect-abcde';
const collectManagerUid = '22222222-3333-4444-8555-666666666666';
const collectWorkerUid = '33333333-4444-4555-8666-777777777777';
const collectPodName = `${collectName}-q9z8w`;
// Review 5 (C, replaced UIDs): the first worker Job and pod MultiKueue made for each route Job before it replaced them
// (runWorld's replaced), apart from every other UID here.
const replacedUids = {
  harness: { worker: 'c1c1c1c1-2d2d-4e3e-8f4f-5a5a5a5a5a5a', pod: 'c1c1c1c1-3e3e-4f4f-8a5a-6b6b6b6b6b6b' },
  collect: { worker: 'c2c2c2c2-2d2d-4e3e-8f4f-5a5a5a5a5a5a', pod: 'c2c2c2c2-3e3e-4f4f-8a5a-6b6b6b6b6b6b' },
};

// `gcloud logging read` as the real CLI answers it: `--format json` prints a JSON
// array of LogEntry objects (one per container line, textPayload without the newline);
// `--format value(textPayload)` prints the bare lines. Any other format is refused.
function cloudLogging(args, logs) {
  const pod = /resource\.labels\.pod_name="([^"]+)"/.exec(args[2] ?? '')?.[1];
  const lines = (logs[pod] ?? '').split('\n').filter(Boolean);
  const format = args[args.indexOf('--format') + 1];
  if (args[0] !== 'logging' || args[1] !== 'read' || args.indexOf('--format') < 0) return { status: 2, stdout: '', stderr: 'unsupported' };
  if (format === 'value(textPayload)') return { status: 0, stdout: lines.map((line) => `${line}\n`).join(''), stderr: '' };
  if (format !== 'json') return { status: 2, stdout: '', stderr: 'unsupported format' };
  const entries = lines.map((textPayload, index) => ({
    insertId: `entry-${index}`, logName: 'projects/theorem-agent-infra/logs/stdout', receiveTimestamp: '2027-01-01T00:00:01Z',
    resource: { type: 'k8s_container', labels: { namespace_name: 'builds', pod_name: pod, container_name: 'build', cluster_name: 'theorem-us-central1' } },
    severity: 'INFO', textPayload, timestamp: '2027-01-01T00:00:00Z',
  }));
  return { status: 0, stdout: `${JSON.stringify(entries, null, 2)}\n`, stderr: '' };
}

// observations.tgz as a `--part seal --fixture full` run leaves it: the seal part's stage ledger, written by the
// harness's own stages.mjs stageLedger for the stages it declares, every one entered and the ledger completed (so
// route-canary's summary can be PASS). Made with the real tar, as the pod's route_package makes the archive.
let sealObservationsBytes;
async function sealObservations() {
  if (sealObservationsBytes) return sealObservationsBytes;
  const { pathToFileURL } = require('node:url');
  const { declaredStages, stageLedger } = await import(pathToFileURL(path.join(__dirname, 'stages.mjs')).href);
  const names = declaredStages('seal', { full: true });
  const dir = plainDir('observations');
  const ledger = stageLedger('seal', names, { file: path.join(dir, 'seal-stages.json'), log: () => {} });
  for (const name of names) ledger.enter(name);
  ledger.complete();
  execFileSync('tar', ['-czf', path.join(dir, 'observations.tgz'), '-C', dir, 'seal-stages.json']);
  sealObservationsBytes = fs.readFileSync(path.join(dir, 'observations.tgz'));
  return sealObservationsBytes;
}

// A fake cluster for `run`, every call recorded: MultiKueue (server dry-run, create),
// the harness pod (its INPUT_CERT line, then the pod's end of the route with real
// openssl and tar on what stage uploaded), and the real collect Job script running
// here once the collect Job is created. gcloud is faked; route-canary.cjs is the real CLI
// and reads what the fake pods printed (their markers), Cloud Logging as JSON and their events.
// events: 'present' (one event per route object, in the object's own cluster: the manager Jobs' in the manager
// cluster, the worker Jobs' and the pods' in the worker cluster), 'expire' (the harness Job's, its worker Job's
// and its pod's events expire once the Job ends, as Kubernetes drops events after about an hour) or 'none';
// eventLeak plants the canary in the harness pod's event message (true) or in its worker Job's ('worker-job');
// workerLeak plants it in the worker Job object; eventFail names an object whose event read exits 1.
// MultiKueue (D9, review 4): on the poll where a manager Job turns Complete (the harness Job on the poll after
// its pod ended, the collect Job once its server exited), the worker Job, its pod and the pod's log go away.
// follow is `kubectl logs -f` on these pods: on each kubectl call a stream gets what its pod printed since, and
// it ends when the pod's container ends or the pod goes away. lag holds the harness stream's bytes until the poll
// after its manager Job turned Complete; streamCut ends the first harness stream (true) or each one ('always')
// after its first bytes while the pod runs; harnessRunsOnPoll is the poll after stage on which the harness pod
// prints its end; removeAtRun removes the harness pod on that poll; harnessPrints 'no-exit' prints RESULT_OBJECT
// and no Harness exit line; collectPod: false never makes the collect pod; stranger puts a pod and a Job of the
// same names and other UIDs in the worker cluster once MultiKueue removed the route's; completeDelay is how many
// more polls the harness manager Job takes to turn Complete after its pod ended.
// harnessPrints: 'result', 'failed' (no output object), 'no-exit' (above) or 'foreign' (the output object is made,
// but the pod's RESULT_OBJECT line names another object, with the canary in its name).
// Review 3: managerCondition and workerCondition are the terminal conditions of the harness manager and worker Jobs,
// podExit the pod's terminated exit code, streamExit the pod's `Harness exit:` number and streamStepFailed a
// PRIVATE_STEP_FAILED word before it (harnessReceipt changes the authenticated receipt); observations: false packs
// random bytes in place of the seal ledger the harness's own stages.mjs writes; summaryAnswer replaces the status on
// the summary's stdout line. Review 7: summaryPlant puts the canary into the candidate summary file. loggingLag
// holds a pod's last line (its end marker) out of Cloud Logging for that many reads. outputGone removes the output
// object before the collect pod starts, so the collect pod fails its metadata read; collectPortTaken has another
// server listen on the collect pod's port, so the pod's bind raises and it ends with COLLECT_EXIT 1 alone;
// collectPrints(world) is the text a stand-in collect pod prints before it exits 1, in place of the real script.
// High 2: deadline is the activeDeadlineSeconds the generated Job carries (cluster-job.cjs sets 10,800 for seal; null:
// none); world.clock is the virtual time in ms that run's pauses add up to, and harnessRunsAtSeconds holds the harness
// pod's end until that much virtual time has passed since the first poll after stage.
// High 5: collectEnd replaces the real collect pod's final `COLLECT_EXIT 0` line in its log (the real server still
// serves, deletes and exits 0); collectCondition is the collect manager and worker Jobs' terminal condition (the
// collect Job has backoffLimit 0). Review 2 finding 3: collectWorkerCondition is the collect worker Job's terminal
// condition alone (by default collectCondition), collectPodExit the collect pod's terminated exit code as the pod
// object shows it (by default the real server's exit), and collectSeen how many collect manager Job reads, after the
// collect server exited, MultiKueue takes to copy the end and remove the worker Job and pod (0: the first read), so
// the session's reads in between see the ended worker Job and pod.
// Review 3 finding C: late[role] ('harness' or 'collect') has MultiKueue copy that Job's end to its manager Job but leave
// its worker Job and pod in place, so the canary check reads them again at the end: 'clean' changes nothing else;
// 'worker' makes the worker Job end Failed, and 'pod' the pod's build container exit 137, after the candidate summary's
// canary check (so only the canary check's own reads can see it). phaseOnly ('harness' or 'collect') makes that pod end
// in phase Failed with reason Evicted and no container status, so no read shows a container exit. collectFlap.worker or
// collectFlap.pod is the status that the first read of the ended collect worker Job or pod shows in place of the
// world's own; each later read shows the world's own.
// Review 4 finding C: readFault(read) sees each successful `kubectl get` of a route Job or pod by the session (by its name,
// or the pods of its Job by label), and may return a function that changes the object that answer shows (in a pod list,
// the route pod), in that answer alone. read holds role ('harness' or 'collect'), object ('manager', 'worker' or 'pod'),
// shape ('job', 'list' or 'pod'), context, step and nth. step is where run was: 'pod-cert' before stage, 'wait' until the
// collect Job exists, then 'collect' for a collect Job's read and 'delete' for a harness Job's, and 'canary' after the
// candidate summary's canary check; nth counts the reads of that role, object, shape and step so far, from 1.
// world.planted lists each changed read with the UID that the changed object shows. A change that returns
// { status, stdout?, stderr? } makes that answer exit with that status (a read that failed), by default still printing
// the object as changed.
// Review 5 (C, replaced UIDs): replaced[role] ('harness' or 'collect') is { worker, pod }: the first worker Job MultiKueue
// made for that route Job (replacedUids[role].worker) stands in place of the world's own, with status worker ('active',
// 'failed': a Failed condition, 'target': FailureTarget, 'counted': status.failed 1), and with pod ('evicted', 'killed' or
// review 6 M2's 'pending', a pod not yet Ready) one pod (replacedUids[role].pod), else none. That pod's log is unreadable,
// or with log 'canary' it is a line with the run's canary. Once discovery listed that route Job's pods, its next
// manager Job read through the manager context (discovery's next poll begins with it) first finds that worker Job and pod
// gone and the world's own in their place. world.replacedSeen[role] counts the worker context reads that answered with
// that first worker Job.
// Review 7 M2: attempt is a later attempt of a route Job, made after the watch began and gone before the canary check:
// role 'harness' (default) or 'collect'; kind 'worker' puts a new worker Job (replacedUids[role].worker) and its pod
// (replacedUids[role].pod) in place of that route Job's worker Job and pod, as MultiKueue's dispatch again would, and kind
// 'pod' a new pod of the same worker Job in place of its pod. The new pod's log is a line with the run's canary (canary) or
// without it; its build container exited exit, else it runs. It comes on the harness manager Job poll given, by default
// the poll after the harness pod ran (with completeDelay 1, before the manager Job turns Complete), or on the collect
// manager Job's first read after its server exited (with collectSeen 1); the old pod goes with its final log kept. When
// that manager Job turns Complete, the new worker Job and pod go. world.attempt holds its names and UIDs, the poll it came
// on, whether it went, and how many of the session's answers showed its pod. foreign (review 7 M2) puts, on the poll after the
// harness pod ran, objects of the harness Job's name that discovery's checks refuse, each failed, until the end: 'origin' a
// Job in theorem-us-central1 that another manager dispatched, and a pod of it; 'container' a Job there dispatched from the
// manager that runs another build container, and a pod of it; 'pod-owner' a pod of another Job among the worker Job's pods;
// 'pod-container' a pod of the worker Job that runs another build container. world.foreignReads counts the session's
// answers that showed one of them.
async function runWorld(storage, {
  dryRunPrints = MULTIKUEUE, harnessPrints = 'result', canaryAnswer = null, harnessReceipt = {},
  events: eventsMode = 'present', eventLeak = false, eventFail = null, workerLeak = false,
  lag = false, streamCut = false, harnessRunsOnPoll = 1, removeAtRun = false, collectPod: makeCollectPod = true, stranger = false, completeDelay = 0,
  managerCondition = 'Complete', workerCondition = 'Complete', podExit = null, streamExit = 0, streamStepFailed = null,
  observations = true, summaryAnswer = null, summaryPlant = false, loggingLag = {}, outputGone = false, collectPortTaken = false,
  collectPrints = null, deadline = 10_800, harnessRunsAtSeconds = 0, collectEnd = null, collectCondition = 'Complete',
  collectWorkerCondition = collectCondition, collectPodExit = null, collectSeen = 0, late = {}, phaseOnly = null, collectFlap = {}, readFault = null,
  replaced = {}, attempt = null, foreign = null,
} = {}) {
  const holder = collectPortTaken ? await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  }) : null;
  // The collect pod binds port 0 (boundPort), or the port another server holds.
  const port = holder ? holder.address().port : 0;
  const state = clusterState({ log: certLine(podKey().cert) });
  const { manager, west } = state.clusters;
  const harnessJob = manager.jobs[0];
  const world = {
    calls: [], port, server: null, manifest: null, ran: false, privateDir: null, canaryValue: null, podPlainSha256: null,
    streams: [], removed: [], finalLogs: {}, hold: lag, collectManager: null, polls: 0, pauses: 0, loggingReads: {}, holder,
    clock: 0, stagedClock: null, stopClock: null, collectEndReads: 0, summaryChecked: false, flapped: {}, reads: {}, planted: [],
    observations: observations ? await sealObservations() : randomBytes(3000),
  };
  const terminate = (pod, exitCode) => {
    pod.status = {
      phase: exitCode === 0 ? 'Succeeded' : 'Failed', conditions: [{ type: 'Ready', status: 'False' }],
      containerStatuses: [{ name: 'build', restartCount: 0, state: { terminated: { exitCode } } }],
    };
  };
  const evict = (pod) => {
    pod.status = { phase: 'Failed', reason: 'Evicted', conditions: [{ type: 'Ready', status: 'False' }] };
  };
  // replaced: MultiKueue's first worker Job of a route Job (and its pod, when given) in place of the world's own, until
  // discovery's next poll after it listed the route Job's pods; see above.
  world.replacedSeen = {};
  const firstWorkers = {};
  const firstDispatch = (role) => {
    const given = replaced[role];
    if (given === undefined) return;
    const [name, ownWorkerUid, ownPodName] = role === 'harness' ? [jobName, workerUid, podName] : [collectName, collectWorkerUid, collectPodName];
    const own = { job: west.jobs.find((job) => job.metadata.uid === ownWorkerUid), pod: west.pods.find((pod) => pod.metadata.name === ownPodName) };
    const worker = structuredClone(own.job);
    worker.metadata.uid = replacedUids[role].worker;
    worker.status = {
      active: { active: 1 }, failed: { conditions: [{ type: 'Failed', status: 'True' }] },
      target: { active: 1, conditions: [{ type: 'FailureTarget', status: 'True' }] }, counted: { active: 0, failed: 1 },
    }[given.worker];
    const pod = given.pod ? workerPod({ name: `${name}-r1old`, uid: replacedUids[role].pod, owner: worker.metadata.uid, label: worker.metadata.uid }) : null;
    if (pod) {
      Object.assign(pod.metadata.labels, { 'job-name': name, 'batch.kubernetes.io/job-name': name });
      pod.metadata.ownerReferences[0].name = name;
      pod.status = {
        evicted: { phase: 'Failed', reason: 'Evicted', conditions: [{ type: 'Ready', status: 'False' }] },
        killed: { phase: 'Failed', conditions: [{ type: 'Ready', status: 'False' }], containerStatuses: [{ name: 'build', restartCount: 0, state: { terminated: { exitCode: 137 } } }] },
        pending: { phase: 'Pending', conditions: [{ type: 'Ready', status: 'False' }] },
      }[given.pod];
    }
    west.jobs = [...west.jobs.filter((job) => job !== own.job), worker];
    west.pods = [...west.pods.filter((p) => p !== own.pod), ...(pod ? [pod] : [])];
    world.replacedSeen[role] = 0;
    firstWorkers[role] = { name, own, worker, pod, given, listed: false };
  };
  // Before each call: after a pod list of a route Job with a first worker Job, its next manager Job read through the manager
  // context replaces that worker Job and its pod with the world's own. (A poll reads the manager Job through that context
  // twice: first as the manager, then among the worker contexts.)
  const redispatch = (command, args) => {
    const rest = command === 'kubectl' ? args.slice(4).join(' ') : '';
    for (const first of Object.values(firstWorkers)) {
      if (first.done) continue;
      if (rest === `get pods -l job-name=${first.name} -o json`) first.listed = true;
      if (!first.listed || args[1] !== 'theorem-multikueue' || rest !== `get job ${first.name} -o json`) continue;
      first.done = true;
      west.jobs = [...west.jobs.filter((job) => job !== first.worker), first.own.job];
      west.pods = [...west.pods.filter((p) => p !== first.pod), ...(first.own.pod ? [first.own.pod] : [])];
    }
  };
  // After each call: a worker context read that answered with a first worker Job.
  const firstSeen = (command, args, answer) => {
    if (command !== 'kubectl' || answer.status !== 0 || state.contexts[args[1]] === 'manager') return;
    for (const [role, first] of Object.entries(firstWorkers)) {
      if (args.slice(4).join(' ') === `get job ${first.name} -o json` && JSON.parse(answer.stdout).metadata?.uid === first.worker.metadata.uid) world.replacedSeen[role] += 1;
    }
  };
  firstDispatch('harness');
  // The collect pod's log as kubectl shows it: the real server's stdout, with its final line replaced by collectEnd.
  const collectLog = () => {
    const text = world.server?.run.stdout;
    return collectEnd !== null && text?.endsWith('COLLECT_EXIT 0\n') ? `${text.slice(0, -'COLLECT_EXIT 0\n'.length)}${collectEnd}\n` : text;
  };
  const podLog = (name) => (world.removed.includes(name) ? undefined : name === podName ? west.logs[podName] : name === collectPodName ? collectLog() : undefined);
  // MultiKueue: the manager Job turns Complete (or the condition given); the worker Job, its pod and the pod's log go away
  // (with keep, they stay).
  const complete = (managerJob, workerJobUid, name, condition = 'Complete', keep = false) => {
    managerJob.status = { conditions: [{ type: condition, status: 'True' }] };
    if (keep) return;
    world.finalLogs[name] = podLog(name) ?? '';
    west.jobs = west.jobs.filter((job) => job.metadata.uid !== workerJobUid);
    west.pods = west.pods.filter((pod) => pod.metadata.name !== name);
    delete west.logs[name];
    world.removed.push(name);
  };
  // attempt: the later attempt comes in place of the route Job's pod (and, kind 'worker', its worker Job); see above.
  const startAttempt = (role) => {
    const [name, ownWorkerUid, ownPodName] = role === 'harness' ? [jobName, workerUid, podName] : [collectName, collectWorkerUid, collectPodName];
    world.finalLogs[ownPodName] = podLog(ownPodName) ?? '';
    west.pods = west.pods.filter((pod) => pod.metadata.name !== ownPodName);
    delete west.logs[ownPodName];
    world.removed.push(ownPodName);
    const oldWorker = west.jobs.find((job) => job.metadata.uid === ownWorkerUid);
    const worker = attempt.kind === 'worker' ? structuredClone(oldWorker) : oldWorker;
    if (attempt.kind === 'worker') {
      worker.metadata.uid = replacedUids[role].worker;
      west.jobs = [...west.jobs.filter((job) => job !== oldWorker), worker];
    }
    worker.status = { active: 1 };
    const pod = workerPod({ name: `${name}-a7t3m`, uid: replacedUids[role].pod, owner: worker.metadata.uid, label: worker.metadata.uid });
    Object.assign(pod.metadata.labels, { 'job-name': name, 'batch.kubernetes.io/job-name': name });
    pod.metadata.ownerReferences[0].name = name;
    if (attempt.exit !== undefined) terminate(pod, attempt.exit);
    west.pods.push(pod);
    west.logs[pod.metadata.name] = attempt.canary ? `synthetic ${world.canaryValue}\n` : 'synthetic attempt\n';
    world.attempt = { role, pod: pod.metadata.name, podUid: pod.metadata.uid, workerUid: worker.metadata.uid, poll: world.polls, gone: false, reads: 0 };
  };
  const endAttempt = (managerJob, condition) => {
    managerJob.status = { conditions: [{ type: condition, status: 'True' }] };
    world.finalLogs[world.attempt.pod] = west.logs[world.attempt.pod];
    west.jobs = west.jobs.filter((job) => job.metadata.uid !== world.attempt.workerUid);
    west.pods = west.pods.filter((pod) => pod.metadata.name !== world.attempt.pod);
    delete west.logs[world.attempt.pod];
    world.removed.push(world.attempt.pod);
    world.attempt.gone = true;
  };
  // foreign: objects of the harness Job's name that discovery's checks refuse; see above.
  const foreignUids = { job: 'f0f0f0f0-2d2d-4e3e-8f4f-5a5a5a5a5a5a', pod: 'f0f0f0f0-3e3e-4f4f-8a5a-6b6b6b6b6b6b' };
  world.foreignReads = 0;
  const addForeign = () => {
    const anotherContainer = { ...buildContainer, args: ['another script'] };
    const origin = foreign === 'origin' ? 'another-manager' : 'theorem-multikueue';
    const container = ['container', 'pod-container'].includes(foreign) ? anotherContainer : buildContainer;
    const owner = foreign === 'pod-container' ? workerUid : foreignUids.job;
    const pod = workerPod({ name: `${jobName}-f0r3n`, uid: foreignUids.pod, owner, label: owner });
    pod.spec.containers = [container];
    evict(pod);
    const cluster = ['origin', 'container'].includes(foreign) ? state.clusters.central : west;
    if (cluster === state.clusters.central) {
      cluster.jobs.push({ kind: 'Job', metadata: { name: jobName, namespace: 'builds', uid: foreignUids.job, labels: { 'kueue.x-k8s.io/multikueue-origin': origin } },
        spec: { template: { spec: { containers: [container] } } }, status: { conditions: [{ type: 'Failed', status: 'True' }] } });
    }
    cluster.pods.push(pod);
  };
  const finish = (stream, status) => {
    if (stream.done) return;
    stream.done = true;
    stream.resolve(status);
  };
  // Each open stream gets what its pod printed since; it ends when the container ended or the pod is gone.
  world.flush = () => {
    for (const stream of world.streams.filter((s) => !s.done)) {
      if (world.hold && stream.pod === podName) continue;
      const gone = world.removed.includes(stream.pod);
      const text = gone ? world.finalLogs[stream.pod] : podLog(stream.pod) ?? '';
      if (text.length > stream.written) {
        fs.appendFileSync(stream.file, text.slice(stream.written));
        stream.written = text.length;
      }
      const pod = west.pods.find((p) => p.metadata.name === stream.pod);
      if (gone || stream.cut || pod?.status.containerStatuses?.[0]?.state?.terminated) finish(stream, 0);
    }
  };
  world.follow = ({ context, pod, file }) => {
    world.calls.push({ kind: 'follow', context, pod, file });
    fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
    const first = !world.streams.some((s) => s.pod === podName);
    const stream = { pod, file, written: 0, done: false, cut: pod === podName && (streamCut === 'always' || (streamCut === true && first)) };
    stream.ended = new Promise((resolve) => { stream.resolve = resolve; });
    world.streams.push(stream);
    // A stream on a pod that is gone reads nothing (kubectl logs answers NotFound).
    if (!west.pods.some((p) => p.metadata.name === pod)) finish(stream, 1);
    else world.flush();
    return {
      ended: stream.ended,
      stop: () => {
        if (pod === podName) world.stopClock ??= world.clock;
        finish(stream, null);
      },
    };
  };
  const ok = (value) => ({ status: 0, stdout: typeof value === 'string' ? value : JSON.stringify(value), stderr: '' });
  const runHarnessPod = () => {
    const record = JSON.parse(fs.readFileSync(path.join(world.privateDir, 'input-record.json'), 'utf8'));
    // The pod opens the staged input with its own key.
    const podDir = plainDir('harness-pod');
    fs.writeFileSync(path.join(podDir, 'inputs.p7m'), storage.objects.get(`theorem-build-io/${record.object}`).data);
    execFileSync('openssl', ['cms', '-decrypt', '-binary', '-inform', 'DER', '-in', path.join(podDir, 'inputs.p7m'),
      '-recip', podKey().cert, '-inkey', podKey().key, '-out', path.join(podDir, 'inputs.tar')], { stdio: 'ignore' });
    world.podPlainSha256 = sha256(fs.readFileSync(path.join(podDir, 'inputs.tar')));
    const receipt = {
      route: ROUTE, run: RUN, head: HEAD, target: 'codegraph', mode: 'seal', pod: podName, podUid,
      input: { object: record.object, generation: record.generation, sha256: record.sha256, plainSha256: world.podPlainSha256 },
      harnessExit: 0, failedStep: null, ...harnessReceipt,
    };
    const members = { 'route.log': Buffer.from('route\n'), 'run.log': Buffer.from(`harness printed ${world.canaryValue}\n`), 'observations.tgz': world.observations };
    const { bytes } = podResults({ receipt, members, cert: path.join(world.privateDir, 'collector.pem') });
    const pod = west.pods.find((p) => p.metadata.name === podName);
    if (workerLeak) west.jobs.find((job) => job.metadata.uid === workerUid).metadata.annotations = { 'example.invalid/note': world.canaryValue };
    // A pod whose upload failed (PRIVATE_STEP_FAILED upload) made no output object.
    if (harnessPrints === 'failed') {
      west.logs[podName] += 'PRIVATE_STEP_FAILED upload\nHarness exit: 1\n';
      terminate(pod, 1);
      return;
    }
    const generation = storage.put('theorem-build-io', outputName, bytes);
    world.resultLine = harnessPrints === 'foreign'
      ? `RESULT_OBJECT theorem-build-io out/infra/run-1/${world.canaryValue}/results.p7m ${generation} ${bytes.length} ${sha256(bytes)}`
      : resultLineOf('theorem-build-io', outputName, generation, bytes);
    // 'no-exit': the container was killed after RESULT_OBJECT, before its Harness exit line.
    const ending = `${streamStepFailed ? `PRIVATE_STEP_FAILED ${streamStepFailed}\n` : ''}Harness exit: ${streamExit}\n`;
    west.logs[podName] += harnessPrints === 'no-exit' ? `${world.resultLine}\n` : `${world.resultLine}\n${ending}`;
    const workerJob = west.jobs.find((job) => job.metadata.uid === workerUid);
    if (workerJob) workerJob.status = { conditions: [{ type: workerCondition, status: 'True' }] };
    terminate(pod, harnessPrints === 'no-exit' ? 137 : podExit ?? 0);
    if (phaseOnly === 'harness') evict(pod);
  };
  const completeHarness = () => {
    if (world.attempt?.role === 'harness') endAttempt(harnessJob, managerCondition);
    else complete(harnessJob, workerUid, podName, managerCondition, late.harness !== undefined);
    if (stranger) {
      const strangerJobUid = '99999999-7777-4888-9999-000000000001';
      west.jobs.push({ kind: 'Job', metadata: { name: jobName, namespace: 'builds', uid: strangerJobUid, labels: { 'kueue.x-k8s.io/multikueue-origin': 'theorem-multikueue' } }, spec: { template: { spec: { containers: [buildContainer] } } } });
      west.pods.push(workerPod({ uid: otherUid, owner: strangerJobUid, label: strangerJobUid }));
    }
    if (eventsMode === 'expire') Object.assign(world.events, { manager: { ...world.events.manager, [jobName]: [] }, west: { ...world.events.west, [jobName]: [], [podName]: [] } });
  };
  const startCollect = () => {
    world.collectScratch = plainDir('scratch');
    const job = lib().collectJob({ template: jobTemplate, profile: 'rehearsal', run: RUN, podUid, resultLine: world.resultLine, port, storageUrl: storage.baseUrl, scratch: world.collectScratch });
    world.collectManager = { kind: 'Job', metadata: { name: collectName, namespace: 'builds', uid: collectManagerUid }, spec: { managedBy: MULTIKUEUE, template: { spec: { containers: [buildContainer] } } } };
    manager.jobs.push(world.collectManager);
    west.jobs.push({
      kind: 'Job', metadata: { name: collectName, namespace: 'builds', uid: collectWorkerUid, labels: { 'kueue.x-k8s.io/multikueue-origin': 'theorem-multikueue' } },
      spec: { template: { spec: { containers: [buildContainer] } } },
    });
    world.pausesAtCollect = world.pauses;
    if (!makeCollectPod) return;
    if (outputGone) storage.objects.delete(`theorem-build-io/${outputName}`);
    world.server = { run: collectPrints ? watch(spawn('bash', ['-c', 'printf %s "$0"; exit 1', collectPrints(world)])) : startScript(job, storage), port };
    const pod = workerPod({ name: collectPodName, uid: collectPodUid, owner: collectWorkerUid, label: collectWorkerUid });
    pod.metadata.labels['job-name'] = collectName;
    pod.metadata.labels['batch.kubernetes.io/job-name'] = collectName;
    pod.metadata.ownerReferences[0].name = collectName;
    west.pods.push(pod);
    firstDispatch('collect');
  };
  // The Kubernetes events of each route object, as `kubectl get events -o json` lists them.
  const event = (kind, name, reason) => ({
    apiVersion: 'v1', kind: 'Event', metadata: { name: `${name}.181a2b3c4d5e6f70`, namespace: 'builds' },
    involvedObject: { apiVersion: kind === 'Pod' ? 'v1' : 'batch/v1', kind, name, namespace: 'builds' },
    reason, message: `${kind} ${reason}`, type: 'Normal', count: 1, source: { component: kind === 'Pod' ? 'kubelet' : 'job-controller' },
  });
  world.events = eventsMode === 'none' ? { manager: {}, west: {} } : {
    manager: { [jobName]: [event('Job', jobName, 'Admitted')], [collectName]: [event('Job', collectName, 'Admitted')] },
    west: {
      [jobName]: [event('Job', jobName, 'SuccessfulCreate')], [podName]: [event('Pod', podName, 'Started')],
      [collectName]: [event('Job', collectName, 'SuccessfulCreate')], [collectPodName]: [event('Pod', collectPodName, 'Started')],
    },
  };
  // Every kubectl call first sees the collect pod end once its server exited, and then feeds the open streams.
  world.exec = (command, args, options = {}) => {
    const collectPod = west.pods.find((p) => p.metadata.name === collectPodName);
    if (collectPod && world.server?.run.status !== undefined && !collectPod.status.containerStatuses) {
      terminate(collectPod, collectPodExit ?? world.server.run.status);
      if (phaseOnly === 'collect') evict(collectPod);
      const worker = west.jobs.find((job) => job.metadata.uid === collectWorkerUid);
      if (worker) worker.status = { conditions: [{ type: collectWorkerCondition, status: 'True' }] };
    }
    if (world.summaryChecked) {
      for (const [role, failure] of Object.entries(late)) {
        const [name, jobUid] = role === 'harness' ? [podName, workerUid] : [collectPodName, collectWorkerUid];
        const pod = west.pods.find((p) => p.metadata.name === name);
        const worker = west.jobs.find((job) => job.metadata.uid === jobUid);
        if (failure === 'pod' && pod) terminate(pod, 137);
        if (failure === 'worker' && worker) worker.status = { conditions: [{ type: 'Failed', status: 'True' }] };
      }
    }
    redispatch(command, args);
    const answer = reply(command, args, options);
    world.flush();
    const shown = fault(command, args, flapped(command, args, answer));
    firstSeen(command, args, shown);
    if (command === 'kubectl' && shown.status === 0) {
      if (world.attempt && shown.stdout.includes(world.attempt.podUid)) world.attempt.reads += 1;
      if (Object.values(foreignUids).some((uid) => shown.stdout.includes(uid))) world.foreignReads += 1;
    }
    return shown;
  };
  // collectFlap: the first read of the ended collect worker Job or pod, by the session, shows the status given.
  const flapped = (command, args, answer) => {
    if (command !== 'kubectl' || answer.status !== 0 || world.server?.run.status === undefined || state.contexts[args[1]] === 'manager') return answer;
    const name = { [`get job ${collectName} -o json`]: 'worker', [`get pod ${collectPodName} -o json`]: 'pod' }[args.slice(4).join(' ')];
    if (name === undefined || collectFlap[name] === undefined || world.flapped[name]) return answer;
    world.flapped[name] = true;
    return ok({ ...JSON.parse(answer.stdout), status: collectFlap[name] });
  };
  const fault = (command, args, answer) => {
    if (readFault === null || command !== 'kubectl' || answer.status !== 0) return answer;
    const rest = args.slice(4).join(' ');
    const shapes = [['job', /^get job (\S+) -o json$/], ['list', /^get pods -l job-name=(\S+) -o json$/], ['pod', /^get pod (\S+) -o json$/]];
    const [shape, name] = shapes.map(([form, pattern]) => [form, pattern.exec(rest)?.[1]]).find(([, found]) => found !== undefined) ?? [];
    const role = { [jobName]: 'harness', [podName]: 'harness', [collectName]: 'collect', [collectPodName]: 'collect' }[name];
    if (role === undefined) return answer;
    const object = shape !== 'job' ? 'pod' : state.contexts[args[1]] === 'manager' ? 'manager' : 'worker';
    const step = world.summaryChecked ? 'canary' : !fs.existsSync(path.join(world.privateDir, 'input-record.json')) ? 'pod-cert'
      : world.collectManager === null ? 'wait' : role === 'collect' ? 'collect' : 'delete';
    const key = `${role} ${object} ${shape} ${step}`;
    world.reads[key] = (world.reads[key] ?? 0) + 1;
    const read = { role, object, shape, context: args[1], step, nth: world.reads[key] };
    const change = readFault(read);
    if (change === undefined) return answer;
    const body = JSON.parse(answer.stdout);
    const target = shape === 'list' ? body.items.find((item) => item.metadata.name === (role === 'harness' ? podName : collectPodName)) : body;
    if (target === undefined) return answer;
    const exit = change(target);
    world.planted.push({ ...read, uid: target.metadata.uid });
    // A read that failed (readFault above): it exits with the change's status.
    if (exit !== undefined) return { status: exit.status, stdout: exit.stdout ?? JSON.stringify(body), stderr: exit.stderr ?? '' };
    return ok(body);
  };
  const reply = (command, args, { input } = {}) => {
    const call = { command, args, input };
    world.calls.push(call);
    if (command === process.execPath && path.basename(args[0]) === 'cluster-job.cjs') {
      call.kind = 'generate';
      const job = JSON.parse(input);
      job.metadata.generateName = 'infra-6812-t2b-codegraph-seal-';
      if (deadline !== null) job.spec.activeDeadlineSeconds = deadline;
      return ok(job);
    }
    if (command === process.execPath && path.basename(args[0]) === 'route-canary.cjs') {
      call.kind = args[1];
      // The canary check of the candidate summary (review 7) reads a manifest outside <private>/canary.
      const sources = args[1] === 'canary-check' ? args[args.indexOf('--sources') + 1] : null;
      if (sources && path.basename(path.dirname(sources)) !== 'canary') {
        call.kind = 'summary-check';
        world.summaryChecked = true;
      }
      if (call.kind === 'canary-check') world.manifest = JSON.parse(fs.readFileSync(sources, 'utf8'));
      if (call.kind === 'canary-check' && canaryAnswer) {
        fs.writeFileSync(args[args.indexOf('--out') + 1], '{}\n');
        return canaryAnswer;
      }
      // The real route-canary CLI, as run spawns it.
      const answer = spawnSync(command, args, { encoding: 'utf8' });
      if (args[1] === 'summary' && answer.status === 0) {
        world.summaryFile = args[args.indexOf('--out') + 1];
        if (summaryPlant) {
          // As review 7 saw it: a basename the pod chose (here the canary) copied into the summary.
          const value = JSON.parse(fs.readFileSync(world.summaryFile, 'utf8'));
          value.dropped = [...(value.dropped ?? []), { file: `${world.canaryValue}-stages.json`, key: 'part' }];
          fs.writeFileSync(world.summaryFile, `${JSON.stringify(value, null, 2)}\n`);
        }
        if (summaryAnswer) answer.stdout = answer.stdout.replace(/^SUMMARY [A-Z]+ /, `SUMMARY ${summaryAnswer} `);
      }
      call.stdout = answer.stdout;
      return { status: answer.status, stdout: answer.stdout, stderr: answer.stderr };
    }
    if (command === 'gcloud') {
      call.kind = 'logging';
      const logs = { [podName]: west.logs[podName] ?? world.finalLogs[podName], [collectPodName]: collectLog() ?? '' };
      const pod = /resource\.labels\.pod_name="([^"]+)"/.exec(args[2] ?? '')?.[1];
      world.loggingReads[pod] = (world.loggingReads[pod] ?? 0) + 1;
      // loggingLag: the pod's last line (its end marker) is not in Cloud Logging for that pod's first reads.
      if (world.loggingReads[pod] <= (loggingLag[pod] ?? 0)) logs[pod] = (logs[pod] ?? '').split('\n').filter(Boolean).slice(0, -1).map((line) => `${line}\n`).join('');
      return cloudLogging(args, logs);
    }
    if (command !== 'kubectl') return { status: 127, stdout: '', stderr: 'not faked' };
    if (args[2] === 'delete') {
      call.kind = 'delete-job';
      call.body = JSON.parse(input);
      return ok('');
    }
    const rest = args.slice(4).join(' ');
    const file = args[args.indexOf('-f') + 1];
    if (rest.startsWith('create --dry-run=server ')) {
      call.kind = 'dry-run';
      call.job = JSON.parse(fs.readFileSync(file, 'utf8')).metadata.generateName;
      return ok(dryRunPrints);
    }
    if (rest.startsWith('create -f ')) {
      call.kind = 'create';
      call.job = JSON.parse(fs.readFileSync(file, 'utf8')).metadata.generateName;
      if (call.job === 'infra-6812-t2b-collect-') {
        startCollect();
        return ok({ metadata: { name: collectName, uid: collectManagerUid }, spec: { managedBy: MULTIKUEUE } });
      }
      return ok({ metadata: { name: jobName, uid: managerUid }, spec: { managedBy: MULTIKUEUE } });
    }
    if (args[1] === 'theorem-multikueue' && rest === `get job ${jobName} -o json` && fs.existsSync(path.join(world.privateDir, 'input-record.json'))) {
      call.kind = 'poll';
      // The pod runs on poll harnessRunsOnPoll after stage; the next poll sees the Job complete, and
      // MultiKueue removes its worker Job and pod; with lag the stream's bytes arrive on the poll after that.
      world.polls += 1;
      world.stagedClock ??= world.clock;
      if (foreign !== null && world.ran && world.polls === world.ran + 1) addForeign();
      if (attempt !== null && attempt.role !== 'collect' && !world.attempt && world.polls === (attempt.poll ?? (world.ran ? world.ran + 1 : null))) {
        startAttempt('harness');
      } else if (!world.ran) {
        if (world.polls >= harnessRunsOnPoll && world.clock - world.stagedClock >= harnessRunsAtSeconds * 1000) {
          world.ran = world.polls;
          world.ranClock = world.clock;
          runHarnessPod();
          if (removeAtRun) completeHarness();
        }
      } else if (world.attempt?.role === 'harness' ? !world.attempt.gone : !world.removed.includes(podName)) {
        if (world.polls > world.ran + completeDelay) completeHarness();
      } else {
        world.hold = false;
      }
    }
    // The collect Job completes on the first manager read after its server exited (with collectSeen, that many reads later).
    if (args[1] === 'theorem-multikueue' && rest === `get job ${collectName} -o json` && world.server?.run.status !== undefined
      && (world.attempt?.role === 'collect' ? !world.attempt.gone : !world.removed.includes(collectPodName))) {
      world.collectEndReads += 1;
      if (attempt?.role === 'collect' && !world.attempt && world.collectEndReads === 1) startAttempt('collect');
      if (world.collectEndReads > collectSeen) {
        if (world.attempt?.role === 'collect') endAttempt(world.collectManager, collectCondition);
        else complete(world.collectManager, collectWorkerUid, collectPodName, collectCondition, late.collect !== undefined);
      }
    }
    const logs = /^logs (\S+) (?:-c build|--all-containers=true)$/.exec(rest);
    const firstLog = logs && Object.values(firstWorkers).find((first) => first.pod?.metadata.name === logs[1] && first.given.log === 'canary');
    if (firstLog) {
      world.firstLogReads = (world.firstLogReads ?? 0) + 1;
      return ok(`synthetic ${world.canaryValue}\n`);
    }
    if (logs && [podName, collectPodName].includes(logs[1])) {
      const text = podLog(logs[1]);
      return text === undefined ? { status: 1, stdout: '', stderr: `Error from server (NotFound): pods "${logs[1]}" not found` } : ok(text);
    }
    const events = /^get events --field-selector involvedObject\.name=(\S+) -o json$/.exec(rest);
    if (events) {
      call.kind = 'events';
      call.object = events[1];
      call.cluster = state.contexts[args[1]];
      if (events[1] === eventFail) return { status: 1, stdout: '', stderr: 'Error from server (Forbidden)' };
      const leaked = { pod: [podName, 'west'], true: [podName, 'west'], 'worker-job': [jobName, 'west'] }[eventLeak];
      const items = (world.events[call.cluster]?.[events[1]] ?? []).map((item) => (leaked?.[0] === events[1] && leaked[1] === call.cluster
        ? { ...item, message: `Back-off restarting: ${world.canaryValue}` } : item));
      return ok({ apiVersion: 'v1', kind: 'List', items, metadata: { resourceVersion: '' } });
    }
    return kube.handle(state, args);
  };
  return world;
}

// The collect pod is the real script (python3), so it takes longer to serve or end when the machine is loaded: the
// collect rounds (20 ms each, whatever the interval) allow about 30 s; a test's polls replace them. fast: each pause
// only adds its interval to world.clock and yields, until MultiKueue removed the harness pod (the collect pod is a real
// script, which needs time).
const runCaseFrom = '426559e2'.padEnd(40, '0');
async function runCase(storage, { world: options = {}, deleteJobs = false, polls: given = {}, mode = 'seal', extraFiles = [], onUpload = null, plant = null, sessionPlant = null, fast = false } = {}) {
  const polls = { collect: [5_000, 1_500], collectEnd: [5_000, 1_500], ...given };
  const world = await runWorld(storage, options);
  const data = inputs();
  world.privateDir = privateDir();
  plant?.(world.privateDir);
  world.canaryValue = data.canaryValue;
  const session = plainDir('session');
  // sessionPlant(session, data) puts files of the caller's into the session dir before the run.
  sessionPlant?.(session, data);
  // onUpload sees the bytes of each file the session uploads (the staged envelope), before the fake server takes it.
  const client = storage.client();
  if (onUpload) {
    const upload = client.upload.bind(client);
    client.upload = async (target, file) => {
      onUpload(fs.readFileSync(file));
      return upload(target, file);
    };
  }
  try {
    const record = await lib().run({
      privateDir: world.privateDir, sessionDir: session, profile: 'rehearsal', run: RUN, target: 'codegraph', mode, head: HEAD,
      archiveSha256: 'e'.repeat(64), scratchGiB: 16, template: jobTemplate, files: [...Object.values(data.files), ...extraFiles], canary: data.canary,
      rehearsalFrom: runCaseFrom, deleteJobs, exec: world.exec, storage: client, follow: world.follow, polls,
      forward: async () => ({ url: `http://127.0.0.1:${world.port || boundPort(world.collectScratch)}`, stop() {} }),
      pause: (ms) => {
        world.pauses += 1;
        world.clock += ms;
        return new Promise((resolve) => (fast && !world.removed.includes(podName) ? setImmediate(resolve) : setTimeout(resolve, 20)));
      },
    });
    // The collect pod exits 0 once it proved its generation deleted (also after a refused readback, D2).
    const collected = path.join(session, 'collect.json');
    const deleted = fs.existsSync(collected) && JSON.parse(fs.readFileSync(collected, 'utf8')).output?.status === 'ABSENT';
    if (world.server) assert.equal(await world.server.run.exitWithin(20_000), deleted ? 0 : 1);
    return { world, data, session, record };
  } finally {
    await world.server?.run.stop();
    world.holder?.close();
  }
}

// Every byte under a directory, for the plaintext checks.
const treeBytes = (dir) => fs.readdirSync(dir, { recursive: true }).map((name) => path.join(dir, name))
  .filter((file) => fs.lstatSync(file).isFile()).map((file) => [file, fs.readFileSync(file)]);

// O1 (ruling 212): agent-infra's fixture pins reach the pod only as the encrypted input agent-infra.pins.json, so a run
// without that file is refused before keygen, before any Job is generated or created.
test('run refuses agent-infra without agent-infra.pins.json among its inputs, before keygen or any Job', () => withStorage(async (storage) => {
  const data = inputs();
  const calls = [];
  const exec = (command) => {
    calls.push(command);
    return { status: 1, stdout: '', stderr: 'no cluster in this test' };
  };
  const attempt = (files) => {
    const dir = privateDir();
    const promise = lib().run({
      privateDir: dir, sessionDir: plainDir('session'), profile: 'private', run: RUN, repositoryId: 123456789, target: 'agent-infra',
      mode: 'seal', head: HEAD, archiveSha256: 'e'.repeat(64), scratchGiB: 16, template: jobTemplate, files, canary: data.canary,
      exec, storage: storage.client(),
    });
    return { dir, promise };
  };
  const refused = attempt(Object.values(data.files));
  await assert.rejects(refused.promise, (error) => error instanceof lib().RouteError && error.step === 'run' && error.message.includes('agent-infra.pins.json'));
  assert.deepEqual(calls, []);
  assert.deepEqual(fs.readdirSync(refused.dir), []);
  // Control: the same run with a pins file among its inputs starts: keygen, then the generator is called.
  const pinsFile = path.join(plainDir('pins'), 'agent-infra.pins.json');
  fs.writeFileSync(pinsFile, '{}\n');
  const record = await attempt([...Object.values(data.files), pinsFile]).promise;
  assert.deepEqual(record.steps.slice(0, 2).map((s) => [s.step, s.status]), [['keygen', 'ok'], ['generate', 'failed']]);
  assert.deepEqual(calls, [process.execPath]);
}));

// The agent-infra cases Job takes its case list, agent-infra.cases.json, in place of the pins file (cluster-job.cjs
// stages no pins file for it), so a cases run without its case list is refused before keygen or any Job.
test('run refuses agent-infra cases without agent-infra.cases.json among its inputs, before keygen or any Job', () => withStorage(async (storage) => {
  const data = inputs();
  const calls = [];
  const exec = (command) => {
    calls.push(command);
    return { status: 1, stdout: '', stderr: 'no cluster in this test' };
  };
  const attempt = (files) => {
    const dir = privateDir();
    const promise = lib().run({
      privateDir: dir, sessionDir: plainDir('session'), profile: 'private', run: RUN, repositoryId: 123456789, target: 'agent-infra',
      mode: 'cases', head: HEAD, archiveSha256: 'e'.repeat(64), scratchGiB: 16, template: jobTemplate, files, canary: data.canary,
      exec, storage: storage.client(),
    });
    return { dir, promise };
  };
  const input = (name) => {
    const file = path.join(plainDir(name), name);
    fs.writeFileSync(file, '{}\n');
    return file;
  };
  // A pins file does not stand in for the case list.
  const refused = attempt([...Object.values(data.files), input('agent-infra.pins.json')]);
  await assert.rejects(refused.promise, (error) => error instanceof lib().RouteError && error.step === 'run'
    && error.message.includes('agent-infra.cases.json'));
  assert.deepEqual(calls, []);
  assert.deepEqual(fs.readdirSync(refused.dir), []);
  // Control: the same run with the case list among its inputs, and no pins file, starts: keygen, then the generator.
  const record = await attempt([...Object.values(data.files), input('agent-infra.cases.json')]).promise;
  assert.deepEqual(record.steps.slice(0, 2).map((s) => [s.step, s.status]), [['keygen', 'ok'], ['generate', 'failed']]);
  assert.deepEqual(calls, [process.execPath]);
}));

// The staged inputs of one upload: the pod key opens the envelope; returns the manifest and a reader of each member.
function openStaged(bytes) {
  const out = plainDir('opened');
  fs.writeFileSync(path.join(out, 'inputs.p7m'), bytes);
  execFileSync('openssl', ['cms', '-decrypt', '-binary', '-inform', 'DER', '-in', path.join(out, 'inputs.p7m'),
    '-recip', podKey().cert, '-inkey', podKey().key, '-out', path.join(out, 'inputs.tar')]);
  execFileSync('tar', ['-xf', path.join(out, 'inputs.tar'), '-C', out]);
  return { manifest: JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8')), read: (name) => fs.readFileSync(path.join(out, name)) };
}

// D8: the rehearsal seal takes its public canary commit through the pins path, as agent-infra takes its pair: the
// session writes codegraph.pins.json in its private dir (0600, never over a file) with "from" and "to" equal to
// --rehearsal-from, keyed by the rehearsal's repository, and stages it with the other inputs.
test('the rehearsal seal run stages codegraph.pins.json with "from" and "to" equal to --rehearsal-from (D8)', () => withStorage(async (storage) => {
  const uploads = [];
  const { world, data, record } = await runCase(storage, { onUpload: (bytes) => uploads.push(bytes) });
  assert.equal(record.status, 'PASS', stepsOf(record));
  assert.equal(uploads.length, 1);
  const { manifest, read } = openStaged(uploads[0]);
  assert.deepEqual(Object.keys(manifest.files).sort(), ['canary.txt', 'codegraph.pins.json', ...Object.keys(data.files)].sort());
  const pinsBytes = read('codegraph.pins.json');
  assert.deepEqual(JSON.parse(pinsBytes), { 'github.com/sjawhar/codegraph': { from: runCaseFrom, to: runCaseFrom } });
  assert.deepEqual(manifest.files['codegraph.pins.json'], { size: pinsBytes.length, sha256: sha256(pinsBytes) });
  const kept = path.join(world.privateDir, 'codegraph.pins.json');
  assert.equal(fs.statSync(kept).mode & 0o777, 0o600);
  assert.deepEqual(fs.readFileSync(kept), pinsBytes);
}));

test('the rehearsal seal run writes its pins file only as a new file: one already in the private dir fails the stage step (D8)', () => withStorage(async (storage) => {
  const planted = '{"planted":true}\n';
  const uploads = [];
  const { world, record } = await runCase(storage, {
    plant: (dir) => fs.writeFileSync(path.join(dir, 'codegraph.pins.json'), planted),
    onUpload: (bytes) => uploads.push(bytes),
  });
  assert.equal(record.steps.find((s) => s.step === 'stage')?.status, 'failed', stepsOf(record));
  assert.equal(uploads.length, 0);
  assert.equal(fs.readFileSync(path.join(world.privateDir, 'codegraph.pins.json'), 'utf8'), planted);
}));

// The rehearsal runs the generator's two rehearsal modes. Its cases Job takes its case list, codegraph.cases.json, as
// agent-infra cases takes agent-infra.cases.json, and no pins file; a cases run without its case list, or a mode the
// generator refuses for the rehearsal, is refused before keygen or any Job.
test('run refuses the rehearsal cases without codegraph.cases.json, and any rehearsal mode but seal and cases, before keygen or any Job', () => withStorage(async (storage) => {
  const data = inputs();
  const calls = [];
  const exec = (command) => {
    calls.push(command);
    return { status: 1, stdout: '', stderr: 'no cluster in this test' };
  };
  const attempt = (mode, files) => {
    const dir = privateDir();
    const promise = lib().run({
      privateDir: dir, sessionDir: plainDir('session'), profile: 'rehearsal', run: RUN, target: 'codegraph', mode, head: HEAD,
      archiveSha256: 'e'.repeat(64), scratchGiB: 16, template: jobTemplate, files, canary: data.canary, rehearsalFrom: runCaseFrom,
      exec, storage: storage.client(),
    });
    return { dir, promise };
  };
  const input = (name) => {
    const file = path.join(plainDir(name), name);
    fs.writeFileSync(file, '{}\n');
    return file;
  };
  const refusedBeforeKeygen = async (label, { dir, promise }, text) => {
    await assert.rejects(promise, (error) => error instanceof lib().RouteError && error.step === 'run' && error.message.includes(text), label);
    assert.deepEqual(calls, [], label);
    assert.deepEqual(fs.readdirSync(dir), [], label);
  };
  // Another repository's case list, or a pins file, does not stand in for the case list.
  for (const name of ['agent-infra.cases.json', 'codegraph.pins.json']) {
    await refusedBeforeKeygen(name, attempt('cases', [...Object.values(data.files), input(name)]), 'codegraph.cases.json');
  }
  for (const mode of ['graph', 'performance', 'measure-first', 'c-r2', 'allocation', 'read-timing', 'c-r3']) {
    await refusedBeforeKeygen(mode, attempt(mode, [...Object.values(data.files), input('codegraph.cases.json')]), 'seal or cases');
  }
  // Controls: cases with its case list, and seal, start: keygen, then the generator.
  for (const [mode, files] of [['cases', [...Object.values(data.files), input('codegraph.cases.json')]], ['seal', Object.values(data.files)]]) {
    const record = await attempt(mode, files).promise;
    assert.deepEqual(record.steps.slice(0, 2).map((s) => [s.step, s.status]), [['keygen', 'ok'], ['generate', 'failed']], mode);
  }
  assert.deepEqual(calls, [process.execPath, process.execPath]);
}));

test('the rehearsal cases run stages its case list and writes no pins file', () => withStorage(async (storage) => {
  const caseList = path.join(plainDir('cases'), 'codegraph.cases.json');
  fs.writeFileSync(caseList, '{"version":1}\n');
  const uploads = [];
  const { world, data } = await runCase(storage, { mode: 'cases', extraFiles: [caseList], onUpload: (bytes) => uploads.push(bytes) });
  assert.equal(uploads.length, 1);
  const { manifest, read } = openStaged(uploads[0]);
  assert.deepEqual(Object.keys(manifest.files).sort(), ['canary.txt', 'codegraph.cases.json', ...Object.keys(data.files)].sort());
  assert.deepEqual(read('codegraph.cases.json'), fs.readFileSync(caseList));
  assert.equal(fs.existsSync(path.join(world.privateDir, 'codegraph.pins.json')), false);
}));

// Tester 4: --control leak-stdout makes the pod print the decrypted canary, a test of the canary check that the contract
// (Profiles) admits for the public rehearsal only; anything else is refused before keygen and before any call.
test('run refuses --control for the private profile and any value but leak-stdout, before keygen and before any call', () => withStorage(async (storage) => {
  const data = inputs();
  const pinsFile = path.join(plainDir('pins'), 'agent-infra.pins.json');
  fs.writeFileSync(pinsFile, '{}\n');
  const calls = [];
  const exec = (command, args) => {
    calls.push([command, ...args]);
    return { status: 1, stdout: '', stderr: 'no cluster in this test' };
  };
  const rehearsal = { profile: 'rehearsal', target: 'codegraph', files: Object.values(data.files), rehearsalFrom: '426559e2'.padEnd(40, '0') };
  for (const [settings, control] of [
    [{ profile: 'private', repositoryId: 123456789, target: 'agent-infra', files: [...Object.values(data.files), pinsFile] }, 'leak-stdout'],
    [rehearsal, 'leak-stderr'],
    [rehearsal, ''],
  ]) {
    const [dir, session] = [privateDir(), plainDir('session')];
    await assert.rejects(lib().run({
      privateDir: dir, sessionDir: session, run: RUN, mode: 'seal', head: HEAD, archiveSha256: 'e'.repeat(64), scratchGiB: 16,
      template: jobTemplate, canary: data.canary, exec, storage: storage.client(), ...settings, control,
    }), (error) => error instanceof lib().RouteError && error.step === 'run' && /--control/.test(error.message), `${settings.profile} ${control}`);
    assert.deepEqual(calls, []);
    assert.deepEqual([fs.readdirSync(dir), fs.readdirSync(session)], [[], []]);
    assert.equal(storage.requests.length, 0);
  }
}));

test('the rehearsal run passes --control leak-stdout to cluster-job.cjs, which accepts it and makes the pod print the canary', () => withStorage(async (storage) => {
  const data = inputs();
  const generated = [];
  const exec = (command, args, options) => {
    if (command === process.execPath && path.basename(args[0]) === 'cluster-job.cjs') generated.push({ args, input: options?.input });
    return { status: 1, stdout: '', stderr: 'no cluster in this test' };
  };
  const attempt = async (control) => {
    const dir = privateDir();
    const record = await lib().run({
      privateDir: dir, sessionDir: plainDir('session'), profile: 'rehearsal', run: RUN, target: 'codegraph', mode: 'seal', head: HEAD,
      archiveSha256: 'e'.repeat(64), scratchGiB: 16, template: jobTemplate, files: Object.values(data.files), canary: data.canary,
      rehearsalFrom: '426559e2'.padEnd(40, '0'), control, exec, storage: storage.client(),
    });
    assert.deepEqual(record.steps.slice(0, 2).map((s) => [s.step, s.status]), [['keygen', 'ok'], ['generate', 'failed']]);
    return generated.at(-1);
  };
  const leak = await attempt('leak-stdout');
  const plain = await attempt(undefined);
  assert.deepEqual(leak.args.slice(leak.args.indexOf('--control')), ['--control', 'leak-stdout']);
  assert.equal(plain.args.includes('--control'), false);
  // The real generator beside the module takes the arguments run passed and emits the pod's leak only with the control.
  const script = ({ args, input }) => {
    const answer = spawnSync(process.execPath, args, { input, encoding: 'utf8' });
    assert.equal(answer.status, 0, answer.stderr);
    return scriptOf(JSON.parse(answer.stdout));
  };
  const leakLine = 'cat /scratch/private/inputs/canary.txt';
  assert.deepEqual([script(leak).includes(leakLine), script(plain).includes(leakLine)], [true, false]);
}));

test('the run CLI refuses --control for the private profile before it reads GitHub or any cluster', async () => {
  const data = inputs();
  const bin = plainDir('bin');
  const log = path.join(bin, 'calls.log');
  for (const tool of ['gh', 'kubectl', 'gcloud']) fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\necho "${tool} $*" >> '${log}'\nexit 1\n`, { mode: 0o700 });
  const template = path.join(plainDir('template'), 'template.json');
  fs.writeFileSync(template, JSON.stringify(jobTemplate));
  const pinsFile = path.join(plainDir('pins'), 'agent-infra.pins.json');
  fs.writeFileSync(pinsFile, '{}\n');
  const args = (dir, session) => ['run', '--private', dir, '--session-dir', session, '--profile', 'private', '--run', RUN, '--target', 'agent-infra',
    '--mode', 'seal', '--head', HEAD, '--archive-sha256', 'e'.repeat(64), '--scratch-gib', '16', '--template', template, '--canary', data.canary,
    ...Object.values(data.files), pinsFile];
  const env = { PATH: `${bin}:${process.env.PATH}` };
  const [dir, session] = [privateDir(), plainDir('session')];
  const refused = await cli([...args(dir, session), '--control', 'leak-stdout'], { env });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /^private-route run: .*--control/);
  assert.equal(refused.stdout, '');
  assert.equal(fs.existsSync(log), false);
  assert.deepEqual([fs.readdirSync(dir), fs.readdirSync(session)], [[], []]);
  // Control: the same call without --control reads GitHub first (the private profile's repository ID).
  await cli(args(privateDir(), plainDir('session')), { env });
  assert.match(fs.readFileSync(log, 'utf8'), /^gh api --hostname github\.com repos\/theorem-labs\/agent-infra /);
});

test('run goes keygen, generate, dry-run, create, pod-cert, stage, wait, collect-job, collect, delete, summary, outcome, canary-check, in that order', () => withStorage(async (storage) => {
  const { world, record, session } = await runCase(storage);
  assert.deepEqual(record.steps.map((s) => [s.step, s.status]), [
    'keygen', 'generate', 'dry-run', 'create', 'pod-cert', 'stage', 'wait', 'collect-job', 'collect', 'delete', 'summary', 'outcome', 'canary-check', 'ends',
  ].map((step) => [step, 'ok']));
  assert.equal(record.status, 'PASS');
  // The real canary check read every source and found no canary form.
  assert.deepEqual([record.canaryCheck.verdict, record.canaryCheck.found, record.canaryCheck.unknown], ['PASS', [], []]);
  assert.equal(record.canaryCheck.sources, world.manifest.sources.length);
  const acts = world.calls.filter((c) => ['generate', 'dry-run', 'create', 'summary', 'summary-check', 'canary-check', 'delete-job'].includes(c.kind)).map((c) => [c.kind, c.job ?? null]);
  assert.deepEqual(acts, [
    ['generate', null], ['dry-run', 'infra-6812-t2b-codegraph-seal-'], ['create', 'infra-6812-t2b-codegraph-seal-'],
    ['dry-run', 'infra-6812-t2b-collect-'], ['create', 'infra-6812-t2b-collect-'], ['summary', null], ['summary-check', null], ['canary-check', null],
  ]);
  // The pod opened what stage uploaded; the Job route flags are the contract's rehearsal prefixes.
  assert.equal(world.podPlainSha256, JSON.parse(fs.readFileSync(path.join(world.privateDir, 'input-record.json'), 'utf8')).plainSha256);
  const generate = world.calls.find((c) => c.kind === 'generate').args;
  assert.deepEqual(generate.slice(1, 6), ['codegraph', 'seal', HEAD, 'e'.repeat(64), '16']);
  assert.deepEqual([generate[generate.indexOf('--input') + 1], generate[generate.indexOf('--output') + 1]],
    ['gs://theorem-build-io/in/infra/run-1/', 'gs://theorem-build-io/out/infra/run-1/']);
  // Storage: upload, then the pod's output, then the collect pod's delete, then the session's deletes; nothing is left.
  assert.equal(storage.objects.size, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(session, 'cleanup.json'), 'utf8')).objects.map((o) => o.status), ['ABSENT', 'ABSENT']);
  // The canary check reads both pods' logs and Cloud Logging with their markers, the Job and pod objects, every receipt and both prefixes.
  const sources = Object.fromEntries(world.manifest.sources.map((s) => [s.id, s]));
  assert.deepEqual(sources['harness-pod-log'].marker, [`INPUT_CERT ${podName} ${podUid}`, 'Harness exit:']);
  // D9: the collect pod's end marker, COLLECT_EXIT, is the last line it prints.
  assert.deepEqual(sources['collect-cloud-logging'].marker, ['COLLECT_EXIT ']);
  for (const id of ['harness-job', 'harness-pod', 'harness-pod-events', 'harness-cloud-logging', 'collect-job', 'collect-pod-log', 'receipt-collect.json', 'receipt-summary.json',
    'harness-worker-job', 'harness-worker-job-events', 'harness-worker-job-events-early', 'collect-worker-job', 'collect-worker-job-events', 'collect-worker-job-events-early']) {
    assert.ok(sources[id], id);
  }
  assert.deepEqual([sources['object-names-input'].allowEmpty, sources['object-names-output'].allowEmpty], [true, true]);
  assert.deepEqual(world.calls.filter((c) => c.kind === 'logging').map((c) => c.args[2]), [podName, collectPodName].map((pod) =>
    `resource.type="k8s_container" AND resource.labels.namespace_name="builds" AND resource.labels.pod_name="${pod}"`));
}));

// route-canary's cloud-logging source is a JSON array of entries (its canary-check
// usage), so the saved Cloud Logging reads must parse and show each pod's marker.
test('run reads Cloud Logging as JSON entries that route-canary reads with each pod\'s marker', () => withStorage(async (storage) => {
  const { world, data } = await runCase(storage);
  const canary = require(path.join(path.dirname(modulePath), 'route-canary.cjs'));
  const manifest = path.join(world.privateDir, 'canary', 'sources.json');
  const verdict = canary.canaryCheck({ canary: data.canaryValue, sources: canary.readManifest(manifest) });
  const read = Object.fromEntries(verdict.sources.map((s) => [s.id, [s.status, s.reason]]));
  assert.deepEqual([read['harness-cloud-logging'], read['collect-cloud-logging']], [['READ', null], ['READ', null]]);
}));

// The canary check's verdict lines (route-canary.cjs usage: CANARY_CHECK, FOUND, UNKNOWN_SOURCE) go into
// run.json and the run CLI's output, so a report names each source found or not read.
test('run records the CANARY_CHECK, FOUND and UNKNOWN_SOURCE lines in run.json and its CLI lines', () => withStorage(async (storage) => {
  const printed = ['CANARY_CHECK FAIL sources=21 unknown=1 findings=2', 'FOUND harness-pod-log canary raw,lower 3',
    'FOUND receipt-collect.json sentinel#0 base64-1 1', 'UNKNOWN_SOURCE object-names-output unreadable'];
  const { record, session } = await runCase(storage, { world: { canaryAnswer: { status: 1, stdout: `${printed.join('\n')}\n`, stderr: '' } } });
  const expected = {
    verdict: 'FAIL', exit: 1, sources: 21,
    found: [{ source: 'harness-pod-log', needle: 'canary', forms: ['raw', 'lower'], count: 3 },
      { source: 'receipt-collect.json', needle: 'sentinel#0', forms: ['base64-1'], count: 1 }],
    unknown: [{ source: 'object-names-output', reason: 'unreadable' }],
  };
  assert.deepEqual(record.canaryCheck, expected);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(session, 'run.json'), 'utf8')).canaryCheck, expected);
  assert.equal(record.status, 'FAIL');
  const lines = lib().runLines(record);
  assert.deepEqual(lines.filter((line) => /^(CANARY_CHECK|FOUND|UNKNOWN_SOURCE) /.test(line)), printed);
  assert.equal(lines.at(-1), 'RUN FAIL');
  // A verdict line that disagrees with the exit status, or no verdict line, is ERROR.
  for (const answer of [{ status: 0, stdout: 'CANARY_CHECK FAIL sources=21 unknown=0 findings=1\n' }, { status: 0, stdout: '' }]) {
    const other = await runCase(storage, { world: { canaryAnswer: { ...answer, stderr: '' } } });
    assert.equal(other.record.canaryCheck.verdict, 'ERROR', answer.stdout);
    assert.equal(other.record.status, 'FAIL');
  }
}));

test('run creates no Job when the server dry-run does not answer kueue.x-k8s.io/multikueue', () => withStorage(async (storage) => {
  for (const prints of ['', 'kueue.x-k8s.io/multikueue-other', 'batch.kubernetes.io/job-controller']) {
    const { world, record } = await runCase(storage, { world: { dryRunPrints: prints } });
    assert.deepEqual(record.steps.map((s) => [s.step, s.status]), [['keygen', 'ok'], ['generate', 'ok'], ['dry-run', 'failed']], prints);
    assert.equal(record.status, 'FAIL');
    assert.equal(world.calls.some((c) => c.kind === 'create'), false, prints);
    assert.equal(storage.objects.size, 0);
  }
}));

test('run writes no canary bytes in any form to the session dir, while the private dir holds the plaintext', () => withStorage(async (storage) => {
  const { world, data, session, record } = await runCase(storage);
  assert.equal(record.status, 'PASS');
  // The canary check's own forms (route-canary needleForms: raw, case, base64 and base64url at three offsets,
  // hex, URL-encoded), so this scan is as wide as the check the contract names.
  const { needleForms } = require(path.join(path.dirname(modulePath), 'route-canary.cjs'));
  const forms = needleForms(data.canaryValue);
  assert.equal(forms.flatMap((f) => f.forms).length, 13);
  const scan = (dir) => treeBytes(dir).flatMap(([file, bytes]) => forms.filter((f) => bytes.includes(f.bytes)).map((f) => `${path.relative(dir, file)}:${f.forms.join(',')}`));
  assert.deepEqual(scan(session), []);
  // Controls: the same scan sees the canary in the private dir (results and the pod log), and each form planted alone.
  assert.ok(scan(world.privateDir).length > 0);
  const planted = plainDir('planted');
  forms.forEach((f, index) => fs.writeFileSync(path.join(planted, `form-${index}`), Buffer.concat([Buffer.from('x '), f.bytes, Buffer.from(' y')])));
  assert.equal(new Set(scan(planted).map((hit) => hit.split(':')[0])).size, forms.length);
}));

// D6: Kubernetes events expire after about an hour, so run reads the harness Job's and pod's events right after
// pod-cert (while fresh) and again at the check, and the check searches both reads.
test('run reads the harness events after pod-cert and at the check, and the check searches both (D6)', () => withStorage(async (storage) => {
  const reads = (world) => world.calls.filter((c) => c.kind === 'events').map((c) => c.object);
  const clustered = (world) => world.calls.filter((c) => c.kind === 'events').map((c) => `${c.cluster}/${c.object}`);
  const clean = await runCase(storage, { world: { events: 'expire' } });
  assert.equal(clean.record.status, 'PASS');
  // The first two reads come right after pod-cert, before the harness Job ends.
  assert.deepEqual(reads(clean.world).slice(0, 2), [jobName, podName]);
  const kinds = clean.world.calls.map((c) => c.kind);
  assert(kinds.indexOf('events') < kinds.indexOf('poll'), 'the first event reads come before the Job is polled');
  // Review 5: each worker Job's events through its own cluster too (early and at the check).
  assert.deepEqual([...clustered(clean.world)].sort(), [`manager/${jobName}`, `manager/${jobName}`, `west/${jobName}`, `west/${jobName}`, `west/${podName}`, `west/${podName}`,
    `manager/${collectName}`, `west/${collectName}`, `west/${collectName}`, `west/${collectPodName}`].sort());
  const sources = Object.fromEntries(clean.world.manifest.sources.map((s) => [s.id, s]));
  const text = (id) => JSON.parse(fs.readFileSync(path.join(clean.world.privateDir, 'canary', sources[id].file), 'utf8'));
  // An expired list read with exit 0 is empty and allowed; the early read still holds the events.
  assert.deepEqual([text('harness-pod-events').items.length, sources['harness-pod-events'].allowEmpty], [0, true]);
  assert.equal(text('harness-pod-events-early').items.length, 1);
  // A canary in an event that expired before the check is still found, in the early read.
  const leaked = await runCase(storage, { world: { events: 'expire', eventLeak: true } });
  assert.equal(leaked.record.status, 'FAIL');
  assert.deepEqual(leaked.record.canaryCheck.found.map((f) => [f.source, f.needle]), [['harness-pod-events-early', 'canary']]);
}));

test('an empty event list read with exit 0 is allowed, but a run that read no event at all is UNKNOWN (D6)', () => withStorage(async (storage) => {
  const none = await runCase(storage, { world: { events: 'none' } });
  assert.equal(none.record.status, 'FAIL');
  assert.equal(none.record.canaryCheck.verdict, 'UNKNOWN');
  assert.deepEqual(none.record.canaryCheck.unknown.map((u) => u.source).sort(), ['collect-job-events', 'collect-pod-events', 'collect-worker-job-events',
    'collect-worker-job-events-early', 'harness-job-events', 'harness-job-events-early', 'harness-pod-events', 'harness-pod-events-early',
    'harness-worker-job-events', 'harness-worker-job-events-early']);
  assert(none.record.canaryCheck.unknown.every((u) => u.reason === 'no-entries'));
  // An event read that failed read nothing: UNKNOWN, even when other lists hold events.
  const failed = await runCase(storage, { world: { eventFail: collectPodName } });
  assert.deepEqual([failed.record.canaryCheck.verdict, failed.record.canaryCheck.unknown], ['UNKNOWN', [{ source: 'collect-pod-events', reason: 'unreadable' }]]);
}));

const stepsOf = (record) => JSON.stringify(record.steps.map((s) => [s.step, s.status, s.detail ?? null]));
const verdictOf = (session) => Object.fromEntries(JSON.parse(fs.readFileSync(path.join(session, 'canary-verdict.json'), 'utf8')).sources.map((s) => [s.id, s.status]));
const logLinesOf = (text) => text.split('\n').filter(Boolean);
// result.json's typed object for a RESULT_OBJECT line the fake pod printed (review 6).
function resultObjectOf(line) {
  const [, bucket, object, generation, size, digest] = /^RESULT_OBJECT (\S+) (\S+) (\S+) (\S+) (\S+)$/.exec(line);
  return { bucket, object, generation, size: Number(size), sha256: digest };
}

// D9 (review 4, rehearsal defect 2): MultiKueue removes the worker Job, its pod and the pod's log when the manager
// Job turns Complete, before run can read them. run takes RESULT_OBJECT and Harness exit from the `kubectl logs -f`
// stream it started when pod-cert found the pod, and the wait ends only when the stream has ended AND the manager
// Job is terminal (with lag, the stream's last bytes arrive after the manager Job turned Complete). The collect pod
// goes the same way after its server exits: run reads its stream to COLLECT_EXIT first.
test('run takes the result from the log stream it started at pod-cert when MultiKueue removes the worker Job, pod and log (D9)', () => withStorage(async (storage) => {
  // stranger: objects of the same names and other UIDs after the removal are not the route's, and are not kept.
  // completeDelay: the stream ends polls before the manager Job is terminal, and the wait still takes its condition.
  for (const options of [{}, { lag: true }, { stranger: true }, { completeDelay: 3 }]) {
    const { world, record, session } = await runCase(storage, { world: options });
    const label = JSON.stringify(options);
    assert.equal(record.status, 'PASS', `${label}: ${stepsOf(record)}`);
    const result = JSON.parse(fs.readFileSync(path.join(session, 'result.json'), 'utf8'));
    assert.deepEqual([result.job, result.resultObject, result.harnessExit, result.logStream], ['Complete', resultObjectOf(world.resultLine), 0, 'COMPLETE'], label);
    assert.deepEqual(world.removed, [podName, collectPodName], label);
    // One stream per pod, through the pod's own cluster, into the private dir.
    const follows = world.calls.filter((c) => c.kind === 'follow');
    assert.deepEqual(follows.map((c) => [c.context, c.pod, path.dirname(c.file)]), [['dispatch', podName, path.join(world.privateDir, 'logs')], ['dispatch', collectPodName, path.join(world.privateDir, 'logs')]]);
    assert.equal(fs.readFileSync(follows[0].file, 'utf8'), `${certLine(podKey().cert)}${world.resultLine}\nHarness exit: 0\n`);
    assert.deepEqual(logLinesOf(fs.readFileSync(follows[1].file, 'utf8')).map((line) => line.split(' ')[0]), ['SERVING', 'DELETED', 'COLLECT_EXIT']);
    assert.deepEqual(record.streams, { harness: { follows: 1, complete: true, exit: 0, stopped: false }, collect: { follows: 1, complete: true, exit: 0, stopped: false } });
    // The last reads of the manager Job, the worker Job and the pod, kept in the private dir while they existed.
    const kept = (name) => JSON.parse(fs.readFileSync(path.join(world.privateDir, 'logs', name), 'utf8'));
    assert.deepEqual(kept('harness-job.json').status.conditions.map((c) => c.type), ['Complete']);
    assert.equal(kept('harness-worker-job.json').metadata.uid, workerUid);
    assert.deepEqual([kept('harness-pod.json').metadata.uid, kept('harness-pod.json').status.containerStatuses[0].state.terminated.exitCode], [podUid, 0]);
    assert.deepEqual([kept('collect-worker-job.json').metadata.uid, kept('collect-pod.json').metadata.uid], [collectWorkerUid, collectPodUid]);
    // So the canary check read the streams and the objects, although the pods were gone by then.
    const read = verdictOf(session);
    for (const id of ['harness-pod-log', 'harness-pod', 'harness-worker-job', 'collect-pod-log', 'collect-pod', 'collect-worker-job']) assert.equal(read[id], 'READ', `${id} ${label}`);
  }
}));

test('a log stream that ended without the pod\'s end marker is UNKNOWN: wait fails and no collect Job is made (D9)', () => withStorage(async (storage) => {
  // The container was killed after RESULT_OBJECT; or the stream broke early and the pod was removed before a new one.
  for (const options of [{ harnessPrints: 'no-exit' }, { streamCut: true, removeAtRun: true }]) {
    const { world, record, session } = await runCase(storage, { world: options });
    const wait = record.steps.find((s) => s.step === 'wait');
    assert.equal(wait?.status, 'failed', `${JSON.stringify(options)}: ${stepsOf(record)}`);
    assert.match(wait.detail, /ended without its Harness exit line: UNKNOWN/);
    const result = JSON.parse(fs.readFileSync(path.join(session, 'result.json'), 'utf8'));
    assert.deepEqual([result.logStream, result.resultObject, result.harnessExit], ['UNKNOWN', null, null]);
    assert.equal(world.calls.some((c) => c.kind === 'create' && c.job === 'infra-6812-t2b-collect-'), false);
    assert.equal(record.status, 'FAIL');
    assert.ok(record.canaryCheck.unknown.some((u) => u.source === 'harness-pod-log' && u.reason === 'missing-marker'), JSON.stringify(record.canaryCheck.unknown));
  }
}));

test('run follows the log again when its stream ends early while the pod exists, and the new stream holds the whole log (D9)', () => withStorage(async (storage) => {
  // The first stream breaks after INPUT_CERT. Then either the pod ends and is still there (one more stream reads
  // it whole), or the pod still runs (a new stream is open when the pod ends and MultiKueue removes it at once).
  for (const options of [{ streamCut: true }, { streamCut: true, harnessRunsOnPoll: 2, removeAtRun: true }]) {
    const { world, record, session } = await runCase(storage, { world: options });
    assert.equal(record.status, 'PASS', `${JSON.stringify(options)}: ${stepsOf(record)}`);
    const streams = world.calls.filter((c) => c.kind === 'follow' && c.pod === podName).map((c) => fs.readFileSync(c.file, 'utf8'));
    assert.deepEqual(streams, [certLine(podKey().cert), `${certLine(podKey().cert)}${world.resultLine}\nHarness exit: 0\n`], JSON.stringify(options));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(session, 'result.json'), 'utf8')).resultObject, resultObjectOf(world.resultLine));
    assert.equal(record.streams.harness.follows, 2);
    assert.equal(verdictOf(session)['harness-pod-log'], 'READ');
  }
  // Bounded: a stream that breaks each time while the pod runs is not followed once per round.
  const rounds = 20;
  const { world, record } = await runCase(storage, { world: { streamCut: 'always', harnessRunsOnPoll: Infinity }, polls: { wait: [1, rounds] } });
  const follows = world.calls.filter((c) => c.kind === 'follow' && c.pod === podName).length;
  assert.deepEqual(record.steps.find((s) => s.step === 'wait')?.status, 'failed');
  assert.ok(follows >= 2 && follows <= rounds / 2, `${follows} streams in ${rounds} rounds`);
}));

// Review 5: MultiKueue's worker Job is another object, in another cluster, than the manager Job. The canary check
// reads it (its last read while it existed) and its events, right after pod-cert and again at the check.
test('the canary check reads the worker Job and its events early and at the check, so a canary there alone fails the run (review 5)', () => withStorage(async (storage) => {
  const found = (record) => record.canaryCheck.found.map((f) => [f.source, f.needle]).sort();
  // In the worker Job's events only: both reads find it while the events last; once they expired, the early read.
  const present = await runCase(storage, { world: { eventLeak: 'worker-job' } });
  assert.equal(present.record.status, 'FAIL');
  assert.deepEqual(found(present.record), [['harness-worker-job-events', 'canary'], ['harness-worker-job-events-early', 'canary']]);
  // Those reads name the worker Job in its own cluster; the manager Job's go to the manager cluster.
  assert.deepEqual(present.world.calls.filter((c) => c.kind === 'events' && c.object === jobName).map((c) => c.cluster).sort(), ['manager', 'manager', 'west', 'west']);
  const expired = await runCase(storage, { world: { eventLeak: 'worker-job', events: 'expire' } });
  assert.deepEqual(found(expired.record), [['harness-worker-job-events-early', 'canary']]);
  // In the worker Job object only, which MultiKueue removed before the check: its last read holds it.
  const object = await runCase(storage, { world: { workerLeak: true } });
  assert.deepEqual(found(object.record), [['harness-worker-job', 'canary']]);
  assert.equal(object.record.status, 'FAIL');
}));

test('a collect Job whose pod never appears lists each pod and worker Job source as UNKNOWN, never leaves it out (review 5)', () => withStorage(async (storage) => {
  const { world, record } = await runCase(storage, { world: { collectPod: false }, polls: { collect: [1, 3] } });
  assert.deepEqual(record.steps.find((s) => s.step === 'collect')?.status, 'failed', stepsOf(record));
  assert.equal(world.calls.some((c) => c.kind === 'follow' && c.pod === collectPodName), false);
  // The review's list: the pod object, its log, its Cloud Logging, its events, the worker Job and its events.
  const expected = ['collect-pod', 'collect-pod-log', 'collect-cloud-logging', 'collect-pod-events', 'collect-worker-job', 'collect-worker-job-events', 'collect-worker-job-events-early'];
  assert.deepEqual(record.canaryCheck.unknown.filter((u) => u.source.startsWith('collect-')).map((u) => [u.source, u.reason]).sort(), expected.map((id) => [id, 'unreadable']).sort());
  assert.equal(record.canaryCheck.verdict, 'UNKNOWN');
  assert.equal(record.status, 'FAIL');
}));

test('run keeps the Jobs after a FAIL verdict even when asked to delete them (D4)', () => withStorage(async (storage) => {
  const { world, record } = await runCase(storage, { world: { harnessPrints: 'failed' }, deleteJobs: true });
  assert.equal(record.status, 'FAIL');
  assert.equal(world.calls.some((c) => c.kind === 'delete-job'), false);
  assert.equal(record.steps.some((s) => s.step === 'delete-jobs'), false);
  assert.equal(record.jobsKept, true);
  assert.deepEqual(lib().runLines(record).slice(-2), ['JOBS KEPT', 'RUN FAIL']);
}));

test('run deletes each Job only with its UID as a precondition, and only when asked', () => withStorage(async (storage) => {
  const kept = await runCase(storage);
  assert.equal(kept.world.calls.some((c) => c.kind === 'delete-job'), false);
  const removed = await runCase(storage, { deleteJobs: true });
  assert.equal(removed.record.steps.at(-1).step, 'delete-jobs');
  assert.deepEqual(removed.world.calls.filter((c) => c.kind === 'delete-job').map((c) => [c.args.slice(0, 5), c.body]),
    [[jobName, managerUid], [collectName, collectManagerUid]].map(([name, uid]) => [
      ['--context', 'theorem-multikueue', 'delete', '--raw', `/apis/batch/v1/namespaces/builds/jobs/${name}`],
      { apiVersion: 'v1', kind: 'DeleteOptions', propagationPolicy: 'Foreground', preconditions: { uid } },
    ]));
}));

// Review 3 (D4): a harness that failed is never RUN PASS. Here it exits 1 in its log and in its authenticated receipt,
// its Jobs end Failed and its pod exits 1. The collect, the ciphertext cleanup and the canary check still run, the
// summary says FAIL, the outcome step fails, and --delete-jobs keeps the Jobs.
test('a harness that failed (exit 1 in its log and its authenticated receipt) is RUN FAIL, is still cleaned up, and its Jobs are kept (review 3, D4)', () => withStorage(async (storage) => {
  const { world, record, session } = await runCase(storage, { deleteJobs: true, world: {
    managerCondition: 'Failed', workerCondition: 'Failed', podExit: 1, streamExit: 1, harnessReceipt: { harnessExit: 1 } } });
  assert.deepEqual(record.steps.map((s) => [s.step, s.status]).slice(6), [
    ['wait', 'ok'], ['collect-job', 'ok'], ['collect', 'ok'], ['delete', 'ok'], ['summary', 'ok'], ['outcome', 'failed'], ['canary-check', 'ok'], ['ends', 'failed']]);
  assert.deepEqual([record.status, record.summary], ['FAIL', 'FAIL']);
  assert.deepEqual(record.outcome.failed, ['manager', 'worker', 'pod-exit', 'pod-phase', 'stream-exit', 'summary']);
  assert.equal(record.jobsKept, true);
  assert.equal(world.calls.some((c) => c.kind === 'delete-job'), false);
  assert.equal(storage.objects.size, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(session, 'cleanup.json'), 'utf8')).objects.map((o) => o.status), ['ABSENT', 'ABSENT']);
  assert.deepEqual(lib().runLines(record).slice(-2), ['JOBS KEPT', 'RUN FAIL']);
}));

// Review 3: each signal alone makes the run FAIL; the healthy run shows every signal and passes. summaryAnswer
// 'PASS' keeps the summary's own verdict out of the cases that change the receipt, so each case fails one signal.
// Review 3 finding C: the pod's phase is a signal of its own; a build container that exits non-zero fails its pod too
// (the Job's pod does not restart), so that case fails both, and a pod evicted with no container exit fails pod-phase alone.
test('RUN PASS needs every outcome signal: manager and worker Job Complete, pod exit 0, Harness exit 0 with no PRIVATE_STEP_FAILED, the receipt\'s exit equal to it with no failed step, and summary PASS (review 3)', () => withStorage(async (storage) => {
  const healthy = await runCase(storage);
  assert.equal(healthy.record.status, 'PASS', stepsOf(healthy.record));
  assert.deepEqual(healthy.record.outcome, { manager: 'Complete', worker: 'Complete', podExit: 0, podPhase: 'Succeeded', streamExit: 0, stepFailed: 0,
    readback: 'OK', receiptExit: 0, receiptStep: null, summary: 'PASS', failed: [] });
  for (const [signal, options, failed = [signal]] of [
    ['manager', { managerCondition: 'Failed' }],
    ['worker', { workerCondition: 'Failed' }],
    ['pod-exit', { podExit: 2 }, ['pod-exit', 'pod-phase']],
    ['pod-phase', { phaseOnly: 'harness' }],
    ['stream-exit', { streamExit: 1, harnessReceipt: { harnessExit: 1 }, summaryAnswer: 'PASS' }],
    ['step-failed', { streamStepFailed: 'harness' }],
    ['receipt-exit', { harnessReceipt: { harnessExit: 1 }, summaryAnswer: 'PASS' }],
    ['receipt-step', { harnessReceipt: { failedStep: 'harness' }, summaryAnswer: 'PASS' }],
    ['summary', { observations: false }],
  ]) {
    const { record } = await runCase(storage, { world: options });
    assert.deepEqual([record.status, record.outcome?.failed, record.steps.find((s) => s.step === 'outcome')?.status], ['FAIL', failed, 'failed'], `${signal}: ${stepsOf(record)}`);
  }
  // The rule itself, for what a run cannot reach past its collect step (a readback that is not OK) and for what
  // was not read: no worker Job condition, no terminated pod and no pod phase are not signals against PASS; no manager
  // condition is; a pod phase Failed is, whatever the exit.
  const { failed, ...signals } = healthy.record.outcome;
  assert.deepEqual(failed, []);
  assert.deepEqual(lib().runOutcome({ ...signals, readback: 'REFUSED' }), ['readback']);
  assert.deepEqual(lib().runOutcome({ ...signals, worker: null, podExit: null, podPhase: null }), []);
  assert.deepEqual(lib().runOutcome({ ...signals, podPhase: 'Failed' }), ['pod-phase']);
  assert.deepEqual(lib().runOutcome({ ...signals, manager: null }), ['manager']);
}));

// Review 7 (session part): run writes the candidate summary into the private dir, runs the canary check on it, and
// copies it to the session dir only when that check is PASS.
test('run releases the summary only after the canary check of the candidate in the private dir passes (review 7)', () => withStorage(async (storage) => {
  const clean = await runCase(storage);
  assert.equal(clean.record.status, 'PASS', stepsOf(clean.record));
  assert.equal(path.dirname(clean.world.summaryFile), clean.world.privateDir);
  assert.deepEqual(fs.readFileSync(path.join(clean.session, 'summary.json')), fs.readFileSync(clean.world.summaryFile));
  const planted = await runCase(storage, { world: { summaryPlant: true } });
  // Control: the canary is in the candidate.
  assert.equal(fs.readFileSync(planted.world.summaryFile, 'utf8').includes(planted.world.canaryValue), true);
  assert.equal(fs.existsSync(path.join(planted.session, 'summary.json')), false);
  const summary = planted.record.steps.find((s) => s.step === 'summary');
  assert.deepEqual([summary?.status, planted.record.status], ['failed', 'FAIL'], stepsOf(planted.record));
  assert.match(summary.detail, /canary check of the candidate summary is FAIL/);
  for (const [file, bytes] of treeBytes(planted.session)) assert.equal(bytes.includes(planted.world.canaryValue), false, file);
}));

// SessB's open question 1 (lead decision): Cloud Logging shows a pod's lines later than its log, so the canary check
// reads it again, at most polls.logging rounds, until the pod's end marker is there; missing after that is UNKNOWN.
test('run reads Cloud Logging again until the pod\'s end marker is in its entries, and no more often than the bound', () => withStorage(async (storage) => {
  const late = await runCase(storage, { world: { loggingLag: { [collectPodName]: 2 } } });
  assert.equal(late.record.status, 'PASS', stepsOf(late.record));
  assert.deepEqual(late.world.loggingReads, { [podName]: 1, [collectPodName]: 3 });
  assert.equal(verdictOf(late.session)['collect-cloud-logging'], 'READ');
  const bounded = await runCase(storage, { world: { loggingLag: { [collectPodName]: 5 } }, polls: { logging: [1, 2] } });
  assert.deepEqual(bounded.world.loggingReads, { [podName]: 1, [collectPodName]: 2 });
  assert.deepEqual(bounded.record.canaryCheck.unknown, [{ source: 'collect-cloud-logging', reason: 'missing-marker' }]);
  assert.equal(bounded.record.status, 'FAIL');
}));

// SessA's hand-off 4: a collect pod that failed before it served (COLLECT_FAILED <step>, then COLLECT_EXIT) ends the
// collect step at once, naming only the fixed step word, not after the whole collect deadline.
test('collect stops waiting once the collect pod stream holds COLLECT_FAILED or COLLECT_EXIT, and names only the fixed step word', () => withStorage(async (storage) => {
  const rounds = 1_500;
  const { world, record } = await runCase(storage, { world: { outputGone: true }, polls: { collect: [1, rounds] } });
  const collect = record.steps.find((s) => s.step === 'collect');
  assert.equal(collect?.status, 'failed', stepsOf(record));
  assert.match(collect.detail, / COLLECT_FAILED metadata$/);
  // The pauses after the collect Job was created are the collect step's rounds (the pod needs a few to start).
  const collectPauses = world.pauses - world.pausesAtCollect;
  assert.ok(collectPauses < rounds / 2, `${collectPauses} pauses of at most ${rounds} collect rounds`);
  assert.equal(record.status, 'FAIL');
  // A collect pod that ended with COLLECT_EXIT alone (an uncaught exception: here its port is taken) also ends it.
  const crashed = await runCase(storage, { world: { collectPortTaken: true }, polls: { collect: [1, rounds] } });
  const step = crashed.record.steps.find((s) => s.step === 'collect');
  assert.deepEqual([step?.status, step?.detail], ['failed', 'collect: the collect pod ended before it served (COLLECT_EXIT)'], stepsOf(crashed.record));
  assert.ok(crashed.world.server.run.stdout.startsWith('COLLECT_EXIT 1\n'), crashed.world.server.run.stdout);
  const crashedPauses = crashed.world.pauses - crashed.world.pausesAtCollect;
  assert.ok(crashedPauses < rounds / 2, `${crashedPauses} pauses of at most ${rounds} collect rounds`);
  // A step word the collect server does not print (here the canary) is not copied: the detail says unknown.
  const foreign = await runCase(storage, { world: { collectPrints: (w) => `COLLECT_FAILED ${w.canaryValue}\nCOLLECT_EXIT 1\n` }, polls: { collect: [1, rounds] } });
  const refused = foreign.record.steps.find((s) => s.step === 'collect');
  assert.deepEqual([refused?.status, refused?.detail], ['failed', 'collect: the collect pod ended before it served: COLLECT_FAILED unknown'], stepsOf(foreign.record));
  assert.equal(JSON.stringify(foreign.record).includes(foreign.world.canaryValue), false);
}));

test('run still deletes the input copy and runs the canary check when the harness pod gives no result', () => withStorage(async (storage) => {
  const { world, record, session } = await runCase(storage, { world: { harnessPrints: 'failed' } });
  // No output object was made or proven absent: its empty listing is not a read (D3), so the check is UNKNOWN.
  // The pod exited 1, so the ends step fails too (review 3 finding C).
  assert.deepEqual(record.steps.map((s) => [s.step, s.status]).slice(6), [['wait', 'failed'], ['delete', 'ok'], ['canary-check', 'failed'], ['ends', 'failed']]);
  assert.equal(record.status, 'FAIL');
  assert.deepEqual([record.canaryCheck.verdict, record.canaryCheck.unknown], ['UNKNOWN', [{ source: 'object-names-output', reason: 'no-entries' }]]);
  const sources = Object.fromEntries(world.manifest.sources.map((s) => [s.id, s]));
  assert.deepEqual([sources['object-names-input'].allowEmpty, sources['object-names-output'].allowEmpty], [true, undefined]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(session, 'result.json'), 'utf8')).privateStepFailed, ['upload']);
  assert.equal([...storage.objects.keys()].some((key) => key.includes('/in/') || key.startsWith('theorem-build-io/in/')), false);
  assert.equal(world.calls.some((c) => c.kind === 'create' && c.job === 'infra-6812-t2b-collect-'), false);
}));

// Review 6: result.json holds typed fields only; the RESULT_OBJECT line stays in memory, and its object is recorded
// only after it names this pod's output object. A line that names another object (the canary in its name) fails
// wait and reaches no receipt; the canary check still finds it in the harness pod's log, which printed it.
test('run writes result.json with typed fields only, and records the RESULT_OBJECT only after it names this pod\'s output object (review 6)', () => withStorage(async (storage) => {
  const good = await runCase(storage);
  const [, bucket, object, generation, size, digest] = /^RESULT_OBJECT (\S+) (\S+) (\S+) (\S+) (\S+)$/.exec(good.world.resultLine);
  assert.equal(object, outputName);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(good.session, 'result.json'), 'utf8')), {
    job: 'Complete', logStream: 'COMPLETE', resultLines: 1, harnessExit: 0, privateStepFailed: [], otherStepFailed: 0,
    resultObject: { bucket, object, generation, size: Number(size), sha256: digest },
  });
  assert.equal(good.record.status, 'PASS');
  const foreign = await runCase(storage, { world: { harnessPrints: 'foreign' } });
  const text = fs.readFileSync(path.join(foreign.session, 'result.json'), 'utf8');
  assert.equal(text.includes(foreign.world.canaryValue), false);
  assert.deepEqual(JSON.parse(text), { job: 'Complete', logStream: 'COMPLETE', resultLines: 1, harnessExit: 0, privateStepFailed: [], otherStepFailed: 0, resultObject: null });
  assert.deepEqual(foreign.record.steps.map((s) => [s.step, s.status]).slice(6, 8), [['wait', 'failed'], ['delete', 'ok']]);
  assert.equal(foreign.world.calls.some((c) => c.kind === 'create' && c.job === 'infra-6812-t2b-collect-'), false);
  for (const [file, bytes] of treeBytes(foreign.session)) assert.equal(bytes.includes(foreign.world.canaryValue), false, file);
  const found = foreign.record.canaryCheck.found.map((f) => f.source);
  assert.ok(found.includes('harness-pod-log'), found.join());
  assert.equal(found.some((source) => source.startsWith('receipt-')), false, found.join());
}));

test('run deletes the output generation after a refused readback, writes no summary, and fails (D2)', () => withStorage(async (storage) => {
  const { world, record, session } = await runCase(storage, { world: { harnessReceipt: { podUid: otherUid } } });
  assert.deepEqual(record.steps.map((s) => [s.step, s.status]).slice(8), [['collect', 'failed'], ['delete', 'ok'], ['canary-check', 'ok'], ['ends', 'ok']]);
  assert.equal(record.status, 'FAIL');
  const collected = JSON.parse(fs.readFileSync(path.join(session, 'collect.json'), 'utf8'));
  assert.deepEqual([collected.readback, collected.refusal, collected.output.status, collected.output.http], ['REFUSED', 'receipt-identity', 'ABSENT', 404]);
  assert.equal(storage.objects.size, 0);
  assert.equal(fs.existsSync(path.join(session, 'summary.json')), false);
  assert.equal(fs.existsSync(path.join(world.privateDir, 'results')), false);
}));

// High 4: the stage step's detail reaches run.json, which run writes after its canary check; a refusal there is the
// fixed code, never the caller's basename (here a synthetic canary, as a directory among the inputs).
test('a run whose stage refuses an input records only the fixed code in run.json and names the input in the private dir alone (high 4)', () => withStorage(async (storage) => {
  const plantedName = `cgcanary-${randomBytes(16).toString('hex')}`;
  const planted = path.join(plainDir('planted'), plantedName);
  fs.mkdirSync(planted);
  const { world, record, session } = await runCase(storage, { extraFiles: [planted] });
  const stage = record.steps.find((s) => s.step === 'stage');
  assert.equal(stage?.status, 'failed', stepsOf(record));
  assert.match(stage.detail, /\(input-not-file\)$/);
  assert.equal(record.status, 'FAIL');
  assert.equal(storage.requests.some((r) => r.method === 'POST'), false);
  const runJson = fs.readFileSync(path.join(session, 'run.json'), 'utf8');
  assert.equal(runJson.includes(plantedName), false);
  for (const [file, bytes] of treeBytes(session)) assert.equal(bytes.includes(plantedName), false, file);
  assert.equal(JSON.parse(fs.readFileSync(path.join(world.privateDir, 'stage-refusal.json'), 'utf8')).input, plantedName);
}));

// Review 2 finding 4 (round-1 review 6): the caller chooses --session-dir, so a file there that run did not write has a
// name the route does not own. It is still a canary source, under a fixed id (receipt-other-<n>), and its name (here a
// synthetic canary basename) reaches no output: not the run CLI's lines, run.json, the canary verdict, nor the canary
// dir. The route's own receipts keep their fixed ids. One planted file is empty (UNKNOWN_SOURCE), one holds the canary.
test('a session-dir file that run did not write is a canary source under a fixed id, and its name reaches no output (review 2 finding 4)', () => withStorage(async (storage) => {
  const emptyName = `cgcanary-${randomBytes(16).toString('hex')}`;
  const leakName = `cgcanary-${randomBytes(16).toString('hex')}`;
  const { world, record, session } = await runCase(storage, { sessionPlant: (dir, data) => {
    fs.writeFileSync(path.join(dir, emptyName), '');
    fs.writeFileSync(path.join(dir, leakName), `note ${data.canaryValue}\n`);
  } });
  const other = /^receipt-other-[0-9]+$/;
  // The contents are still read: the empty file is UNKNOWN (empty), the other one FOUND with the canary.
  const unknown = record.canaryCheck.unknown.filter((u) => other.test(u.source));
  const found = record.canaryCheck.found.filter((f) => other.test(f.source) && f.needle === 'canary');
  assert.deepEqual([unknown.length, unknown[0]?.reason, found.length], [1, 'empty', 1], JSON.stringify(record.canaryCheck));
  assert.notEqual(unknown[0].source, found[0].source);
  assert.equal(record.status, 'FAIL');
  // The route's own receipts keep their fixed ids; the two planted files are the only others.
  const receipts = world.manifest.sources.filter((s) => s.kind === 'receipt').map((s) => s.id).sort();
  assert.deepEqual(receipts, ['receipt-cleanup.json', 'receipt-collect-job.json', 'receipt-collect.json', 'receipt-harness-job.json', 'receipt-input.pem',
    'receipt-jobs.json', 'receipt-other-1', 'receipt-other-2', 'receipt-pod-cert.json', 'receipt-result.json', 'receipt-stage.json', 'receipt-summary.json']);
  // Neither name is in the run CLI's lines, in any session file's bytes (run.json and canary-verdict.json among them),
  // nor in the canary dir's file names or bytes.
  const lines = lib().runLines(record).join('\n');
  const canaryDir = path.join(world.privateDir, 'canary');
  for (const name of [emptyName, leakName]) {
    assert.equal(lines.includes(name), false, 'run lines');
    for (const [file, bytes] of treeBytes(session)) assert.equal(bytes.includes(name), false, path.basename(file));
    assert.equal(fs.readdirSync(canaryDir).some((file) => file.includes(name)), false, 'canary dir names');
    for (const [file, bytes] of treeBytes(canaryDir)) assert.equal(bytes.includes(name), false, path.basename(file));
  }
  // Control: the verdict file and run.json were written, and they name the planted files by their fixed ids.
  const verdict = verdictOf(session);
  assert.deepEqual([unknown[0].source, found[0].source].map((id) => typeof verdict[id]), ['string', 'string']);
  assert.ok(fs.readFileSync(path.join(session, 'run.json'), 'utf8').includes(`"${found[0].source}"`));
}));

// High 2 (review finding 2): the wait covers the harness Job's own activeDeadlineSeconds, as the generated Job carries
// it, plus a bounded margin (at most an hour here) for the pod to end, MultiKueue to copy the Job's end and the log
// stream to end. The clock is virtual: world.clock is the sum of the intervals run paused for.
test('run waits for a harness Job that ends after 10 hours when the generated Job\'s deadline is 12 hours, as the cases Job\'s is (high 2)', () => withStorage(async (storage) => {
  const { world, record } = await runCase(storage, { world: { deadline: 43_200, harnessRunsAtSeconds: 36_000 }, fast: true });
  assert.equal(record.status, 'PASS', stepsOf(record));
  // Control: the harness pod ended only after 36,000 s of virtual time, more than the 28,800 s that bounded every wait.
  assert.ok(world.ranClock - world.stagedClock >= 36_000_000, `${world.ranClock - world.stagedClock} ms`);
}));

test('run stops waiting within a bounded margin after the generated Job\'s own deadline, and a caller\'s polls.wait still decides (high 2)', async () => {
  // [label, world options, polls, lowest and highest virtual seconds the wait may take]
  const cases = [
    ['deadline 43200', { deadline: 43_200 }, {}, 43_200, 43_200 + 3_600],
    ['deadline 10800', { deadline: 10_800 }, {}, 10_800, 10_800 + 3_600],
    ['deadline 43200, polls.wait [30 s, 10]', { deadline: 43_200 }, { wait: [30_000, 10] }, 270, 300],
  ];
  const waits = {};
  // Each case in its own bucket: the input copy stays while the pod runs (D11).
  for (const [label, options, polls] of cases) {
    await withStorage(async (storage) => {
      const { world, record } = await runCase(storage, { world: { ...options, harnessRunsAtSeconds: Infinity }, polls, fast: true });
      assert.equal(record.steps.find((s) => s.step === 'wait')?.status, 'failed', `${label}: ${stepsOf(record)}`);
      waits[label] = (world.stopClock - world.stagedClock) / 1000;
    });
  }
  assert.deepEqual(Object.fromEntries(cases.map(([label, , , low, high]) => [label, waits[label] >= low && waits[label] <= high])),
    Object.fromEntries(cases.map(([label]) => [label, true])), `waited (virtual s): ${JSON.stringify(waits)}`);
});

test('run refuses a generated Job without activeDeadlineSeconds at generate, before any Job is made (high 2)', () => withStorage(async (storage) => {
  const { world, record } = await runCase(storage, { world: { deadline: null } });
  assert.deepEqual(record.steps.slice(0, 2).map((s) => [s.step, s.status]), [['keygen', 'ok'], ['generate', 'failed']], stepsOf(record));
  assert.equal(world.calls.some((c) => ['dry-run', 'create'].includes(c.kind)), false);
  assert.equal(record.status, 'FAIL');
}));

// High 5 (review finding 5): the collect step needs the collect pod's one end marker to be exactly COLLECT_EXIT 0, and
// no Failed collect Job. The real collect pod serves the readback and proves the delete each time; only its end line
// as the log shows it (collectEnd) or the collect Jobs' end condition changes. D4 then keeps the Jobs.
test('collect fails, and the run keeps its Jobs, when the collect pod log does not end with exactly one COLLECT_EXIT 0 (high 5, D4)', () => withStorage(async (storage) => {
  const healthy = await runCase(storage, { deleteJobs: true });
  assert.equal(healthy.record.status, 'PASS', stepsOf(healthy.record));
  assert.equal(healthy.record.steps.at(-1).step, 'delete-jobs');
  const ends = ['COLLECT_EXIT 143', 'COLLECT_EXIT 1', 'COLLECT_EXIT zero', 'COLLECT_EXIT 0 0', 'COLLECT_EXIT 0\nCOLLECT_EXIT 143'];
  const outcomes = {};
  for (const collectEnd of ends) {
    const { world, record, session } = await runCase(storage, { world: { collectEnd }, deleteJobs: true });
    // Control: the readback and the delete succeeded, and the stream run read ends with the planted line.
    const collected = JSON.parse(fs.readFileSync(path.join(session, 'collect.json'), 'utf8'));
    assert.deepEqual([collected.readback, collected.output.status], ['OK', 'ABSENT'], collectEnd);
    const stream = world.calls.filter((c) => c.kind === 'follow' && c.pod === collectPodName).at(-1);
    assert.ok(fs.readFileSync(stream.file, 'utf8').endsWith(`\n${collectEnd}\n`), collectEnd);
    outcomes[collectEnd] = { collect: record.steps.find((s) => s.step === 'collect')?.status, run: record.status, jobsKept: record.jobsKept ?? false,
      deleteJobs: world.calls.some((c) => c.kind === 'delete-job') };
  }
  assert.deepEqual(outcomes, Object.fromEntries(ends.map((end) => [end, { collect: 'failed', run: 'FAIL', jobsKept: true, deleteJobs: false }])));
}));

test('collect fails, and the run keeps its Jobs, when the collect pod printed COLLECT_EXIT 0 but its Job ended Failed (high 5, D4)', () => withStorage(async (storage) => {
  const { world, record, session } = await runCase(storage, { world: { collectCondition: 'Failed' }, deleteJobs: true });
  const collected = JSON.parse(fs.readFileSync(path.join(session, 'collect.json'), 'utf8'));
  assert.deepEqual([collected.readback, collected.output.status], ['OK', 'ABSENT']);
  const stream = world.calls.filter((c) => c.kind === 'follow' && c.pod === collectPodName).at(-1);
  assert.ok(fs.readFileSync(stream.file, 'utf8').endsWith('\nCOLLECT_EXIT 0\n'));
  assert.equal(record.steps.find((s) => s.step === 'collect')?.status, 'failed', stepsOf(record));
  assert.equal(record.status, 'FAIL');
  assert.equal(record.jobsKept, true);
  assert.equal(world.calls.some((c) => c.kind === 'delete-job'), false);
}));

// Review 2 finding 3 (the rest of high 5, D4): the session's own last read of the collect worker Job and of its pod (each
// by UID) is a signal too, as it is for the harness in the outcome step. A worker Job it saw Failed, or a pod whose build
// container it saw exit non-zero, fails the collect step although the readback, the delete, the end line and the
// manager Job are all good. A worker Job and pod that MultiKueue removed before the session read their end ('gone') are
// not a failure by themselves.
test('collect fails, and the run keeps its Jobs, when the session saw the collect worker Job Failed or the collect pod exit non-zero while the manager Job is Complete (review 2 finding 3, D4)', () => withStorage(async (storage) => {
  const keptOf = (world, name) => JSON.parse(fs.readFileSync(path.join(world.privateDir, 'logs', `collect-${name}.json`), 'utf8'));
  const endOf = (job) => (job?.status?.conditions ?? []).find((c) => ['Complete', 'Failed'].includes(c.type) && c.status === 'True')?.type ?? null;
  const exitOf = (pod) => (pod?.status?.containerStatuses ?? []).find((c) => c.name === 'build')?.state?.terminated?.exitCode ?? null;
  const outcomes = {};
  const details = {};
  for (const [label, options] of [
    ['gone', {}],
    ['seen-complete', { collectSeen: 1 }],
    ['worker-failed', { collectSeen: 1, collectWorkerCondition: 'Failed' }],
    ['pod-exit-137', { collectSeen: 1, collectPodExit: 137 }],
  ]) {
    const { world, record, session } = await runCase(storage, { world: options, deleteJobs: true });
    const collected = JSON.parse(fs.readFileSync(path.join(session, 'collect.json'), 'utf8'));
    const stream = world.calls.filter((c) => c.kind === 'follow' && c.pod === collectPodName).at(-1);
    const collect = record.steps.find((s) => s.step === 'collect');
    details[label] = collect?.detail ?? null;
    outcomes[label] = {
      // Controls: the readback and the 404 proof passed, the stream ends with COLLECT_EXIT 0, the manager Job is Complete.
      readback: collected.readback, output: collected.output.status, end: fs.readFileSync(stream.file, 'utf8').endsWith('\nCOLLECT_EXIT 0\n'),
      manager: endOf(world.collectManager),
      // What the session kept of the worker Job and the pod: the signal under test was seen (or, for 'gone', never was).
      worker: endOf(keptOf(world, 'worker-job')), podExit: exitOf(keptOf(world, 'pod')),
      collect: collect?.status, run: record.status, jobsKept: lib().runLines(record).includes('JOBS KEPT'),
      deleteJobs: world.calls.some((c) => c.kind === 'delete-job'),
    };
  }
  const good = { readback: 'OK', output: 'ABSENT', end: true, manager: 'Complete' };
  assert.deepEqual(outcomes, {
    gone: { ...good, worker: null, podExit: null, collect: 'ok', run: 'PASS', jobsKept: false, deleteJobs: true },
    'seen-complete': { ...good, worker: 'Complete', podExit: 0, collect: 'ok', run: 'PASS', jobsKept: false, deleteJobs: true },
    'worker-failed': { ...good, worker: 'Failed', podExit: 0, collect: 'failed', run: 'FAIL', jobsKept: true, deleteJobs: false },
    'pod-exit-137': { ...good, worker: 'Complete', podExit: 137, collect: 'failed', run: 'FAIL', jobsKept: true, deleteJobs: false },
  }, JSON.stringify(details));
  // The step names the signal in fixed words and the exit number alone.
  assert.match(details['worker-failed'], /worker Job .*ended Failed/);
  assert.match(details['pod-exit-137'], /pod\b.*exited 137/);
}));

// Review 3 finding C (D4): the canary check makes the session's last reads of each route pod's worker Job and pod. A
// failure that only those reads see fails the run and keeps its Jobs, although the collect and outcome steps, the
// readback, the 404 proof and the canary check's own verdict are all good. late keeps both worker Jobs and pods until the
// canary check, and the failure comes after the candidate summary's canary check; 'clean' is the same world with no
// failure, and its Jobs are deleted.
test('a worker Job that ended Failed or a build container that exited non-zero, first seen by the canary check\'s final reads, is RUN FAIL and keeps the Jobs; the same run with no failure deletes them (review 3 finding C, D4)', () => withStorage(async (storage) => {
  const endOf = (job) => (job?.status?.conditions ?? []).find((c) => ['Complete', 'Failed'].includes(c.type) && c.status === 'True')?.type ?? null;
  const exitOf = (pod) => (pod?.status?.containerStatuses ?? []).find((c) => c.name === 'build')?.state?.terminated?.exitCode ?? null;
  const outcomes = {};
  for (const [label, late] of [
    ['clean', { harness: 'clean', collect: 'clean' }],
    ['collect-worker', { harness: 'clean', collect: 'worker' }],
    ['collect-pod', { harness: 'clean', collect: 'pod' }],
    ['harness-worker', { harness: 'worker', collect: 'clean' }],
    ['harness-pod', { harness: 'pod', collect: 'clean' }],
  ]) {
    const { world, record, session } = await runCase(storage, { world: { late }, deleteJobs: true });
    const final = (id) => JSON.parse(fs.readFileSync(path.join(world.privateDir, 'canary', `${id}.txt`), 'utf8'));
    const collected = JSON.parse(fs.readFileSync(path.join(session, 'collect.json'), 'utf8'));
    const status = (name) => record.steps.find((s) => s.step === name)?.status ?? null;
    outcomes[label] = {
      // What the canary check's final reads saw of each worker Job and pod: the failure under test (or none).
      final: ['harness', 'collect'].map((role) => [endOf(final(`${role}-worker-job`)), exitOf(final(`${role}-pod`))]),
      // Controls: every check before the final reads passed.
      readback: collected.readback, output: collected.output.status, collect: status('collect'), outcome: status('outcome'),
      check: record.canaryCheck.verdict, ends: status('ends'),
      detail: record.steps.find((s) => s.step === 'ends')?.detail ?? null,
      run: record.status, jobsKept: lib().runLines(record).includes('JOBS KEPT'), deleteJobs: world.calls.some((c) => c.kind === 'delete-job'),
    };
  }
  const good = { readback: 'OK', output: 'ABSENT', collect: 'ok', outcome: 'ok', check: 'PASS' };
  const kept = { ...good, ends: 'failed', run: 'FAIL', jobsKept: true, deleteJobs: false };
  assert.deepEqual(outcomes, {
    clean: { ...good, final: [['Complete', 0], ['Complete', 0]], ends: 'ok', detail: null, run: 'PASS', jobsKept: false, deleteJobs: true },
    // The ends step names the role and the signal in fixed words, and the exit number alone.
    'collect-worker': { ...kept, final: [['Complete', 0], ['Failed', 0]], detail: 'ends: the collect worker Job ended Failed' },
    'collect-pod': { ...kept, final: [['Complete', 0], ['Complete', 137]], detail: 'ends: the collect pod\'s build container exited 137; the collect pod\'s phase is Failed' },
    'harness-worker': { ...kept, final: [['Failed', 0], ['Complete', 0]], detail: 'ends: the harness worker Job ended Failed' },
    'harness-pod': { ...kept, final: [['Complete', 137], ['Complete', 0]], detail: 'ends: the harness pod\'s build container exited 137; the harness pod\'s phase is Failed' },
  });
}));

// Review 3 finding C (D4): a pod's phase is read apart from its build container's exit. A pod the session saw in phase
// Failed with no container status (an eviction) fails its step: the collect step for the collect pod, the outcome step
// (signal pod-phase) for the harness pod. The worker and manager Jobs, the readback, the 404 proof and COLLECT_EXIT 0 are
// all good; 'clean' is the same run, and its Jobs are deleted.
test('a route pod the session saw in phase Failed with no container exit is RUN FAIL and keeps the Jobs (review 3 finding C, D4)', () => withStorage(async (storage) => {
  const endOf = (job) => (job?.status?.conditions ?? []).find((c) => ['Complete', 'Failed'].includes(c.type) && c.status === 'True')?.type ?? null;
  const outcomes = {};
  for (const [label, options] of [
    ['clean', { collectSeen: 1 }],
    ['collect', { collectSeen: 1, phaseOnly: 'collect' }],
    ['harness', { collectSeen: 1, phaseOnly: 'harness' }],
  ]) {
    const { world, record, session } = await runCase(storage, { world: options, deleteJobs: true });
    const kept = (role, name) => JSON.parse(fs.readFileSync(path.join(world.privateDir, 'logs', `${role}-${name}.json`), 'utf8'));
    const collected = JSON.parse(fs.readFileSync(path.join(session, 'collect.json'), 'utf8'));
    const stream = world.calls.filter((c) => c.kind === 'follow' && c.pod === collectPodName).at(-1);
    const status = (name) => record.steps.find((s) => s.step === name)?.status ?? null;
    outcomes[label] = {
      // What the session kept of each pod (its phase, and whether it had any container status) and of each worker Job.
      pods: ['harness', 'collect'].map((role) => [kept(role, 'pod').status.phase, kept(role, 'pod').status.containerStatuses !== undefined]),
      workers: ['harness', 'collect'].map((role) => endOf(kept(role, 'worker-job'))),
      managers: [endOf(kept('harness', 'job')), endOf(world.collectManager)],
      readback: collected.readback, output: collected.output.status, end: fs.readFileSync(stream.file, 'utf8').endsWith('\nCOLLECT_EXIT 0\n'),
      collect: status('collect'), outcome: status('outcome'), failed: record.outcome?.failed ?? null,
      run: record.status, jobsKept: lib().runLines(record).includes('JOBS KEPT'), deleteJobs: world.calls.some((c) => c.kind === 'delete-job'),
    };
  }
  const good = { workers: ['Complete', 'Complete'], managers: ['Complete', 'Complete'], readback: 'OK', output: 'ABSENT', end: true };
  const kept = { run: 'FAIL', jobsKept: true, deleteJobs: false };
  assert.deepEqual(outcomes, {
    clean: { ...good, pods: [['Succeeded', true], ['Succeeded', true]], collect: 'ok', outcome: 'ok', failed: [], run: 'PASS', jobsKept: false, deleteJobs: true },
    collect: { ...good, ...kept, pods: [['Succeeded', true], ['Failed', false]], collect: 'failed', outcome: 'ok', failed: [] },
    harness: { ...good, ...kept, pods: [['Failed', false], ['Succeeded', true]], collect: 'ok', outcome: 'failed', failed: ['pod-phase'] },
  });
}));

// Review 3 finding C (D4): a failure one read showed stays seen. collectFlap gives the first read of the ended collect
// worker Job or pod a failure: the worker Job Failed; the build container terminated with exit 137 while the pod is still
// Running (as before a restart); the pod in phase Failed with no container status. Each later read of the same UID, the
// last one the session kept among them, shows the good end. The failure still fails the collect step and keeps the Jobs;
// 'steady' is the same run with no flap, and its Jobs are deleted.
test('a failure that one read of the collect worker Job or pod showed stays a failure when a later read of the same UID shows a good end (review 3 finding C, D4)', () => withStorage(async (storage) => {
  const endOf = (job) => (job?.status?.conditions ?? []).find((c) => ['Complete', 'Failed'].includes(c.type) && c.status === 'True')?.type ?? null;
  const exitOf = (pod) => (pod?.status?.containerStatuses ?? []).find((c) => c.name === 'build')?.state?.terminated?.exitCode ?? null;
  const outcomes = {};
  for (const [label, collectFlap] of [
    ['steady', {}],
    ['worker', { worker: { conditions: [{ type: 'Failed', status: 'True' }] } }],
    ['pod-exit', { pod: { phase: 'Running', containerStatuses: [{ name: 'build', restartCount: 0, state: { terminated: { exitCode: 137 } } }] } }],
    ['pod-phase', { pod: { phase: 'Failed', reason: 'Evicted' } }],
  ]) {
    const { world, record } = await runCase(storage, { world: { collectSeen: 2, collectFlap }, deleteJobs: true });
    const kept = (name) => JSON.parse(fs.readFileSync(path.join(world.privateDir, 'logs', `collect-${name}.json`), 'utf8'));
    outcomes[label] = {
      flapped: Object.keys(world.flapped),
      // The last read the session kept of the worker Job and of the pod shows the good end.
      last: [endOf(kept('worker-job')), exitOf(kept('pod')), kept('pod').status.phase],
      collect: record.steps.find((s) => s.step === 'collect')?.status ?? null,
      run: record.status, jobsKept: lib().runLines(record).includes('JOBS KEPT'), deleteJobs: world.calls.some((c) => c.kind === 'delete-job'),
    };
  }
  const last = ['Complete', 0, 'Succeeded'];
  const kept = { last, collect: 'failed', run: 'FAIL', jobsKept: true, deleteJobs: false };
  assert.deepEqual(outcomes, {
    steady: { flapped: [], last, collect: 'ok', run: 'PASS', jobsKept: false, deleteJobs: true },
    worker: { ...kept, flapped: ['worker'] },
    'pod-exit': { ...kept, flapped: ['pod'] },
    'pod-phase': { ...kept, flapped: ['pod'] },
  });
}));

// Review 4 finding C (D4): what a planted read shows, and a plant on the first read that matches (readFault).
const jobStatus = (...types) => (object) => { object.status = { conditions: types.map((type) => ({ type, status: 'True' })) }; };
const podStatus = (status) => (object) => { object.status = status; };
const evicted = podStatus({ phase: 'Failed', reason: 'Evicted', conditions: [{ type: 'Ready', status: 'False' }] });
const killed = podStatus({ phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }],
  containerStatuses: [{ name: 'build', restartCount: 0, state: { terminated: { exitCode: 137 } } }] });
const firstRead = (when, change) => {
  let done = false;
  return (read) => (!done && when(read) ? ((done = true), change) : undefined);
};
const managerAlias = 'gke_theorem-agent-infra_us-central1_theorem-multikueue';
// One run with deleteJobs: what was planted (step, context, object, shape, nth, UID) and what the run did with it.
async function faultRun(storage, world) {
  const { world: seen, record, session } = await runCase(storage, { world, deleteJobs: true });
  const status = (name) => record.steps.find((s) => s.step === name)?.status ?? null;
  const collected = JSON.parse(fs.readFileSync(path.join(session, 'collect.json'), 'utf8'));
  return {
    world: seen, record,
    result: {
      planted: seen.planted.map((p) => [p.step, p.context, p.object, p.shape, p.nth, p.uid]),
      // Controls: the readback and the 404 proof passed, and the canary check's own verdict is PASS.
      readback: collected.readback, output: collected.output.status, check: record.canaryCheck?.verdict ?? null,
      collect: status('collect'), outcome: status('outcome'), failed: record.outcome?.failed ?? null, ends: status('ends'),
      detail: record.steps.find((s) => s.step === 'ends')?.detail ?? null,
      run: record.status, kept: lib().runLines(record).includes('JOBS KEPT'), deleted: seen.calls.some((c) => c.kind === 'delete-job'),
    },
  };
}
const ranClean = { readback: 'OK', output: 'ABSENT', check: 'PASS' };
const passed = { ...ranClean, collect: 'ok', outcome: 'ok', failed: [], ends: 'ok', detail: null, run: 'PASS', kept: false, deleted: true };
const keptBy = (step, failed, detail) => ({
  ...ranClean, collect: step === 'collect' ? 'failed' : 'ok', outcome: step === 'outcome' ? 'failed' : 'ok', failed, ends: 'failed',
  detail, run: 'FAIL', kept: true, deleted: false,
});

// Review 4 finding C (D4), the reviewer's loopback probe: the collect discovery (in the collect step, before the watch)
// lists the pods and reads the worker Job, and the canary check reads the manager Job. Each plant makes that one answer
// show the route object, by its own UID, failed: the pod in phase Failed with no container status, the worker Job Failed,
// the manager Job Failed. Every other read shows the world's good end; the readback, the 404 proof and the canary check
// pass. Each is RUN FAIL and keeps the Jobs; 'none' is the same run, and its Jobs are deleted.
test('review discovery: a failed collect pod phase or worker Job observed on discovery, or a failed manager Job on the final read, keeps the Jobs (review 4 finding C, D4)', () => withStorage(async (storage) => {
  const plants = {
    none: null,
    'pod-phase': firstRead((read) => read.role === 'collect' && read.shape === 'list' && read.step === 'collect', evicted),
    worker: firstRead((read) => read.role === 'collect' && read.object === 'worker' && read.step === 'collect', jobStatus('Failed')),
    'manager-final': firstRead((read) => read.role === 'collect' && read.object === 'manager' && read.step === 'canary', jobStatus('Failed')),
  };
  const answers = {};
  for (const [label, readFault] of Object.entries(plants)) {
    const { world, result } = await faultRun(storage, { readFault, collectSeen: 1 });
    const kept = (name) => JSON.parse(fs.readFileSync(path.join(world.privateDir, 'logs', `collect-${name}.json`), 'utf8'));
    assert.deepEqual([kept('pod').metadata.uid, kept('worker-job').metadata.uid], [collectPodUid, collectWorkerUid], label);
    answers[label] = result;
  }
  assert.deepEqual(answers, {
    none: { ...passed, planted: [] },
    'pod-phase': { ...keptBy('collect', [], 'ends: the collect pod\'s phase is Failed'),
      planted: [['collect', 'dispatch', 'pod', 'list', 1, collectPodUid]] },
    worker: { ...keptBy('collect', [], 'ends: the collect worker Job ended Failed'),
      planted: [['collect', 'dispatch', 'worker', 'job', 1, collectWorkerUid]] },
    'manager-final': { ...keptBy(null, [], 'ends: the collect manager Job ended Failed'),
      planted: [['canary', 'theorem-multikueue', 'manager', 'job', 1, collectManagerUid]] },
  });
}));

// Review 4 finding C (D4): collect's readiness read of its pod (after the watch's poll: the second read of the collect pod
// in the collect step) checks the pod's UID; what it shows of the pod's end is an observation like any other. A pod in phase
// Failed, or a build container that exited 137, that only this read showed fails the collect step and keeps the Jobs.
test('a failure that only the collect readiness read of the pod showed fails the collect step and keeps the Jobs (review 4 finding C, D4)', () => withStorage(async (storage) => {
  const readiness = (read) => read.role === 'collect' && read.shape === 'pod' && read.step === 'collect' && read.nth === 2;
  const outcomes = {};
  for (const [label, change] of [['clean', null], ['phase', evicted], ['exit', killed]]) {
    outcomes[label] = (await faultRun(storage, { readFault: change && firstRead(readiness, change), collectSeen: 1 })).result;
  }
  const planted = [['collect', 'dispatch', 'pod', 'pod', 2, collectPodUid]];
  assert.deepEqual(outcomes, {
    clean: { ...passed, planted: [] },
    phase: { ...keptBy('collect', [], 'ends: the collect pod\'s phase is Failed'), planted },
    exit: { ...keptBy('collect', [], 'ends: the collect pod\'s build container exited 137'), planted },
  });
}));

// Review 4 finding C (D4): every other read run makes of a route Job's manager Job, worker Job or pod, each by the plant of
// one answer alone: pod-cert's discovery (the manager Job through the manager context and through an alias of it, the
// worker Job, the pod list) and its second read of the pod; the D11 check in the delete step (the manager Job, and the pod
// when the manager Job is not terminal); the canary check's final reads; the collect discovery's manager Job reads. The
// kinds of end: a Job Failed, FailureTarget, both Complete and Failed, or counting a failed pod; a pod in phase Failed, or
// a build container that exited non-zero now or before a restart. A harness failure fails the outcome step (when it
// precedes it) and the ends step, a collect failure the collect step (when it precedes it) and the ends step; each keeps
// the Jobs. Controls: the clean run deletes them; a manager Job read as not terminal in the delete step, with a good pod;
// a failed object of another UID under the route's names (the manager Job in the D11 check, MultiKueue's next pod at the
// canary check) is not the route's. A Failed manager Job of another UID at the canary check is not the route's end
// either, and it is no read of the route Job: that canary source is UNKNOWN, so the run is RUN FAIL and keeps the Jobs.
test('a failure that any status read of a route manager Job, worker Job or pod showed, by its UID, is RUN FAIL and keeps the Jobs (review 4 finding C, D4)', () => withStorage(async (storage) => {
  const at = (role, object, shape, step, more = () => true) => (read) => read.role === role && read.object === object && read.shape === shape
    && read.step === step && more(read);
  const failedPod = (object) => { object.status = { failed: 1 }; };
  const restarted = podStatus({ phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }],
    containerStatuses: [{ name: 'build', restartCount: 1, state: { running: {} }, lastState: { terminated: { exitCode: 1 } } }] });
  const active = (object) => { object.status = { active: 1 }; };
  const otherManagerUid = '44444444-5555-4666-8777-888888888888';
  const foreign = (object) => {
    object.metadata.uid = otherManagerUid;
    jobStatus('Failed')(object);
  };
  const held = (change) => (read) => (read.role === 'harness' && read.step === 'delete' && read.nth === 1
    ? (read.object === 'manager' ? active : read.shape === 'pod' ? change ?? undefined : undefined) : undefined);
  const cases = {
    clean: {},
    'pod-cert manager': { readFault: firstRead(at('harness', 'manager', 'job', 'pod-cert'), jobStatus('Failed')) },
    'pod-cert manager alias': { readFault: firstRead(at('harness', 'manager', 'job', 'pod-cert', (r) => r.context === managerAlias), jobStatus('Failed')) },
    'pod-cert worker': { readFault: firstRead(at('harness', 'worker', 'job', 'pod-cert'), jobStatus('Failed')) },
    'pod-cert worker failed pod': { readFault: firstRead(at('harness', 'worker', 'job', 'pod-cert'), failedPod) },
    'pod-cert list phase': { readFault: firstRead(at('harness', 'pod', 'list', 'pod-cert'), evicted) },
    'pod-cert list exit': { readFault: firstRead(at('harness', 'pod', 'list', 'pod-cert'), killed) },
    'pod-cert pod phase': { readFault: firstRead(at('harness', 'pod', 'pod', 'pod-cert'), evicted) },
    'pod-cert pod exit': { readFault: firstRead(at('harness', 'pod', 'pod', 'pod-cert'), killed) },
    'delete manager': { readFault: firstRead(at('harness', 'manager', 'job', 'delete'), jobStatus('Failed')) },
    'delete pod': { late: { harness: 'clean' }, readFault: held(evicted) },
    'delete active': { late: { harness: 'clean' }, readFault: held(null) },
    'canary manager': { readFault: firstRead(at('harness', 'manager', 'job', 'canary'), jobStatus('Failed')) },
    'canary manager both': { readFault: firstRead(at('harness', 'manager', 'job', 'canary'), jobStatus('Complete', 'Failed')) },
    'canary pod phase': { late: { harness: 'clean' }, readFault: firstRead(at('harness', 'pod', 'pod', 'canary'), evicted) },
    'collect manager': { collectSeen: 1, readFault: firstRead(at('collect', 'manager', 'job', 'collect'), jobStatus('Failed')) },
    'collect manager alias': { collectSeen: 1, readFault: firstRead(at('collect', 'manager', 'job', 'collect', (r) => r.context === managerAlias), jobStatus('Failed')) },
    'collect worker target': { collectSeen: 1, readFault: firstRead(at('collect', 'worker', 'job', 'collect'), jobStatus('FailureTarget')) },
    'collect readiness restart': { collectSeen: 1, readFault: firstRead(at('collect', 'pod', 'pod', 'collect', (r) => r.nth === 2), restarted) },
    'collect canary pod phase': { late: { collect: 'clean' }, readFault: firstRead(at('collect', 'pod', 'pod', 'canary'), evicted) },
    'foreign manager': { readFault: firstRead(at('harness', 'manager', 'job', 'canary'), foreign) },
    'delete foreign manager': { readFault: firstRead(at('harness', 'manager', 'job', 'delete'), foreign) },
    'stranger pod': { stranger: true, readFault: firstRead(at('harness', 'pod', 'pod', 'canary'), evicted) },
  };
  const outcomes = {};
  const shapes = new Set();
  for (const [label, options] of Object.entries(cases)) {
    const { world, result } = await faultRun(storage, options);
    outcomes[label] = result;
    if (label === 'delete pod' || label === 'delete active') outcomes[label].deleteReads = world.reads['harness pod pod delete'] ?? 0;
    if (label !== 'clean') continue;
    // Every kubectl call form the route makes: the status reads are the three `get` forms of a Job or pod.
    const forms = [[collectPodName, 'POD'], [podName, 'POD'], [collectName, 'JOB'], [jobName, 'JOB']];
    for (const call of world.calls.filter((c) => c.command === 'kubectl')) {
      const words = call.args[0] === '--context' && call.args[2] === '-n' ? call.args.slice(4) : call.args[0] === '--context' ? call.args.slice(2) : call.args;
      const text = words.map((word) => (word.startsWith('/') && !word.startsWith('/apis/') ? 'FILE' : word)).join(' ');
      shapes.add(forms.reduce((line, [name, word]) => line.replaceAll(name, word), text));
    }
  }
  assert.deepEqual([...shapes].sort(), [
    'config get-contexts -o name',
    'create --dry-run=server -f FILE -o jsonpath={.spec.managedBy}',
    'create -f FILE -o json',
    'delete --raw /apis/batch/v1/namespaces/builds/jobs/JOB -f -',
    'get events --field-selector involvedObject.name=JOB -o json',
    'get events --field-selector involvedObject.name=POD -o json',
    'get job JOB -o json',
    'get pod POD -o json',
    'get pods -l job-name=JOB -o json',
    'logs POD -c build',
  ]);
  const harnessPlant = (step, context, object, shape, uid) => [[step, context, object, shape, 1, uid]];
  assert.deepEqual(outcomes, {
    clean: { ...passed, planted: [] },
    'pod-cert manager': { ...keptBy('outcome', ['manager'], 'ends: the harness manager Job ended Failed'),
      planted: harnessPlant('pod-cert', 'theorem-multikueue', 'manager', 'job', managerUid) },
    'pod-cert manager alias': { ...keptBy('outcome', ['manager'], 'ends: the harness manager Job ended Failed'),
      planted: [['pod-cert', managerAlias, 'manager', 'job', 3, managerUid]] },
    'pod-cert worker': { ...keptBy('outcome', ['worker'], 'ends: the harness worker Job ended Failed'),
      planted: harnessPlant('pod-cert', 'dispatch', 'worker', 'job', workerUid) },
    'pod-cert worker failed pod': { ...keptBy('outcome', ['worker'], 'ends: the harness worker Job ended Failed'),
      planted: harnessPlant('pod-cert', 'dispatch', 'worker', 'job', workerUid) },
    'pod-cert list phase': { ...keptBy('outcome', ['pod-phase'], 'ends: the harness pod\'s phase is Failed'),
      planted: harnessPlant('pod-cert', 'dispatch', 'pod', 'list', podUid) },
    'pod-cert list exit': { ...keptBy('outcome', ['pod-exit'], 'ends: the harness pod\'s build container exited 137'),
      planted: harnessPlant('pod-cert', 'dispatch', 'pod', 'list', podUid) },
    'pod-cert pod phase': { ...keptBy('outcome', ['pod-phase'], 'ends: the harness pod\'s phase is Failed'),
      planted: harnessPlant('pod-cert', 'dispatch', 'pod', 'pod', podUid) },
    'pod-cert pod exit': { ...keptBy('outcome', ['pod-exit'], 'ends: the harness pod\'s build container exited 137'),
      planted: harnessPlant('pod-cert', 'dispatch', 'pod', 'pod', podUid) },
    'delete manager': { ...keptBy('outcome', ['manager'], 'ends: the harness manager Job ended Failed'),
      planted: harnessPlant('delete', 'theorem-multikueue', 'manager', 'job', managerUid) },
    'delete pod': { ...keptBy('outcome', ['pod-phase'], 'ends: the harness pod\'s phase is Failed'), deleteReads: 1,
      planted: [...harnessPlant('delete', 'theorem-multikueue', 'manager', 'job', managerUid), ...harnessPlant('delete', 'dispatch', 'pod', 'pod', podUid)] },
    'delete active': { ...passed, deleteReads: 1, planted: harnessPlant('delete', 'theorem-multikueue', 'manager', 'job', managerUid) },
    'canary manager': { ...keptBy(null, [], 'ends: the harness manager Job ended Failed'),
      planted: harnessPlant('canary', 'theorem-multikueue', 'manager', 'job', managerUid) },
    'canary manager both': { ...keptBy(null, [], 'ends: the harness manager Job ended Failed'),
      planted: harnessPlant('canary', 'theorem-multikueue', 'manager', 'job', managerUid) },
    'canary pod phase': { ...keptBy(null, [], 'ends: the harness pod\'s phase is Failed'),
      planted: harnessPlant('canary', 'dispatch', 'pod', 'pod', podUid) },
    'collect manager': { ...keptBy('collect', [], 'ends: the collect manager Job ended Failed'),
      planted: harnessPlant('collect', 'theorem-multikueue', 'manager', 'job', collectManagerUid) },
    'collect manager alias': { ...keptBy('collect', [], 'ends: the collect manager Job ended Failed'),
      planted: [['collect', managerAlias, 'manager', 'job', 3, collectManagerUid]] },
    'collect worker target': { ...keptBy('collect', [], 'ends: the collect worker Job ended Failed'),
      planted: harnessPlant('collect', 'dispatch', 'worker', 'job', collectWorkerUid) },
    'collect readiness restart': { ...keptBy('collect', [], 'ends: the collect pod\'s build container exited 1'),
      planted: [['collect', 'dispatch', 'pod', 'pod', 2, collectPodUid]] },
    'collect canary pod phase': { ...keptBy(null, [], 'ends: the collect pod\'s phase is Failed'),
      planted: harnessPlant('canary', 'dispatch', 'pod', 'pod', collectPodUid) },
    'foreign manager': { ...passed, check: 'UNKNOWN', run: 'FAIL', kept: true, deleted: false,
      planted: harnessPlant('canary', 'theorem-multikueue', 'manager', 'job', otherManagerUid) },
    'delete foreign manager': { ...passed, planted: harnessPlant('delete', 'theorem-multikueue', 'manager', 'job', otherManagerUid) },
    'stranger pod': { ...passed, planted: harnessPlant('canary', 'dispatch', 'pod', 'pod', otherUid) },
  });
}));

// Rulings 102/145 (the canary check is the instrument), D4: the canary check's source of each route Job (<role>-job) is its
// read of that manager Job, saved only when the read exited 0 and shows the route Job's UID. A read that failed (it printed
// the route Job and exited 1, or printed nothing) or that answered with another Job of that name is no read of the route
// Job: the source is UNKNOWN (unreadable), the canary check is UNKNOWN, the run is not PASS and the Jobs stay. Control: the
// clean run, whose sources are read, is RUN PASS and deletes them.
test('the canary check takes a route Job\'s own source only from a read that exited 0 and shows that Job\'s UID, else UNKNOWN, and the Jobs stay (D4)', () => withStorage(async (storage) => {
  const canaryRead = (role) => (read) => read.role === role && read.object === 'manager' && read.shape === 'job' && read.step === 'canary';
  const otherJobUid = '55555555-6666-4777-8888-999999999999';
  const another = (object) => { object.metadata.uid = otherJobUid; };
  const exits = (stdout) => () => ({ status: 1, stdout, stderr: 'Unable to connect to the server: dial tcp: i/o timeout' });
  const cases = {
    clean: {},
    'harness read failed': { readFault: firstRead(canaryRead('harness'), exits()) },
    'harness read failed empty': { readFault: firstRead(canaryRead('harness'), exits('')) },
    'harness another UID': { readFault: firstRead(canaryRead('harness'), another) },
    'collect read failed': { readFault: firstRead(canaryRead('collect'), exits()) },
    'collect another UID': { readFault: firstRead(canaryRead('collect'), another) },
  };
  const outcomes = {};
  for (const [label, options] of Object.entries(cases)) {
    const { world, record, result } = await faultRun(storage, options);
    const saved = ['harness', 'collect'].map((role) => fs.existsSync(path.join(world.privateDir, 'canary', `${role}-job.txt`)));
    outcomes[label] = { ...result, unknown: record.canaryCheck?.unknown ?? null, saved };
  }
  const unknownBy = (role, uid) => ({
    ...passed, check: 'UNKNOWN', run: 'FAIL', kept: true, deleted: false, unknown: [{ source: `${role}-job`, reason: 'unreadable' }],
    saved: [role !== 'harness', role !== 'collect'], planted: [['canary', 'theorem-multikueue', 'manager', 'job', 1, uid]],
  });
  assert.deepEqual(outcomes, {
    clean: { ...passed, unknown: [], saved: [true, true], planted: [] },
    'harness read failed': unknownBy('harness', managerUid),
    'harness read failed empty': unknownBy('harness', managerUid),
    'harness another UID': unknownBy('harness', otherJobUid),
    'collect read failed': unknownBy('collect', collectManagerUid),
    'collect another UID': unknownBy('collect', otherJobUid),
  });
}));

// Review 5 (C, replaced UIDs; D4): discovery polls until it finds the route Job's pod, and MultiKueue may replace the worker
// Job between two polls. A worker Job that an earlier poll validated (no pod yet, or a pod that printed nothing) and saw
// Failed (a Failed condition, FailureTarget or a failed pod counted), or a pod of it that poll saw failed, is the route
// Job's failure although the next poll finds another worker Job whose pod runs to a good end: the harness's fails the
// outcome and ends steps, the collect Job's the collect and ends steps, each naming its own role alone, and the Jobs are
// kept. Controls: 'delayed' is the same first worker Job of each route Job, active, and its Jobs are deleted; 'stranger'
// is a Job of the harness Job's name that discovery never validated (another UID, not dispatched from the manager, with
// another build container) and a pod of its, each failed at the canary check's reads, and its Jobs are deleted too.
test('a worker Job or pod that an earlier discovery poll validated and saw failed, before MultiKueue replaced it, is RUN FAIL and keeps the Jobs (review 5 C, D4)', () => withStorage(async (storage) => {
  const strangerJobUid = '99999999-7777-4888-9999-000000000001';
  const strangers = (read) => {
    if (read.role !== 'harness' || read.step !== 'canary' || read.nth !== 1) return undefined;
    if (read.object === 'pod') return evicted;
    if (read.object !== 'worker') return undefined;
    return (object) => {
      object.metadata.labels = { 'kueue.x-k8s.io/multikueue-origin': 'another-manager' };
      object.spec.template.spec.containers = [{ ...buildContainer, args: ['another script'] }];
      jobStatus('Failed')(object);
    };
  };
  const cases = {
    delayed: { replaced: { harness: { worker: 'active' }, collect: { worker: 'active' } } },
    'harness failed': { replaced: { harness: { worker: 'failed' } } },
    'harness target': { replaced: { harness: { worker: 'target' } } },
    'harness counted': { replaced: { harness: { worker: 'counted' } } },
    'harness pod evicted': { replaced: { harness: { worker: 'active', pod: 'evicted' } } },
    'harness pod killed': { replaced: { harness: { worker: 'active', pod: 'killed' } } },
    'collect failed': { replaced: { collect: { worker: 'failed' } } },
    'collect target': { replaced: { collect: { worker: 'target' } } },
    'collect counted': { replaced: { collect: { worker: 'counted' } } },
    stranger: { stranger: true, readFault: strangers },
  };
  const outcomes = {};
  for (const [label, options] of Object.entries(cases)) {
    const { world, result } = await faultRun(storage, options);
    outcomes[label] = { ...result, seen: world.replacedSeen };
  }
  const harnessWorker = { ...keptBy('outcome', ['worker'], 'ends: the harness worker Job ended Failed'), planted: [], seen: { harness: 2 } };
  const collectWorker = { ...keptBy('collect', [], 'ends: the collect worker Job ended Failed'), planted: [], seen: { collect: 2 } };
  assert.deepEqual(outcomes, {
    delayed: { ...passed, planted: [], seen: { harness: 2, collect: 2 } },
    'harness failed': harnessWorker,
    'harness target': harnessWorker,
    'harness counted': harnessWorker,
    // Review 6 M2: no source holds the replaced pod's stdout, so the canary check is UNKNOWN too.
    'harness pod evicted': { ...keptBy('outcome', ['pod-phase'], 'ends: the harness pod\'s phase is Failed'), check: 'UNKNOWN', planted: [], seen: { harness: 2 } },
    'harness pod killed': { ...keptBy('outcome', ['pod-exit', 'pod-phase'], 'ends: the harness pod\'s build container exited 137; the harness pod\'s phase is Failed'),
      check: 'UNKNOWN', planted: [], seen: { harness: 2 } },
    'collect failed': collectWorker,
    'collect target': collectWorker,
    'collect counted': collectWorker,
    stranger: { ...passed, seen: {},
      planted: [['canary', 'dispatch', 'pod', 'pod', 1, otherUid], ['canary', 'dispatch', 'worker', 'job', 1, strangerJobUid]] },
  });
}));

// Review 6 M2 (rulings 102/145, D4): a harness pod that discovery validated ran its build container, and MultiKueue may
// replace it before run selects the pod it watches. No canary source holds that pod's stdout, so it is a source the check
// could not read: the canary check is UNKNOWN, the run RUN FAIL and the Jobs kept, though the pod showed no failure (the
// ends pass) and though the log discovery read from it held the run's canary. The control is a replaced worker Job that
// had no pod: it ran nothing, and the canary check passes with the run's 32 sources.
test('a harness pod that discovery validated and MultiKueue then replaced leaves the canary check UNKNOWN and keeps the Jobs (review 6 M2, D4)', () => withStorage(async (storage) => {
  const cases = {
    'a pending pod': { replaced: { harness: { worker: 'active', pod: 'pending' } } },
    'a pending pod whose log held the canary': { replaced: { harness: { worker: 'active', pod: 'pending', log: 'canary' } } },
    'no pod': { replaced: { harness: { worker: 'active' } } },
  };
  const outcomes = {};
  for (const [label, options] of Object.entries(cases)) {
    const { world, record, result } = await faultRun(storage, options);
    outcomes[label] = { ...result, seen: world.replacedSeen, logReads: world.firstLogReads ?? 0,
      sources: record.canaryCheck?.sources ?? null, unknown: record.canaryCheck?.unknown ?? null };
  }
  const unscanned = { ...passed, check: 'UNKNOWN', run: 'FAIL', kept: true, deleted: false, planted: [], seen: { harness: 2 },
    sources: 33, unknown: [{ source: 'harness-replaced-pod-1-log', reason: 'unreadable' }] };
  assert.deepEqual(outcomes, {
    'a pending pod': { ...unscanned, logReads: 0 },
    'a pending pod whose log held the canary': { ...unscanned, logReads: 1 },
    'no pod': { ...passed, planted: [], seen: { harness: 2 }, logReads: 0, sources: 32, unknown: [] },
  });
}));

// Review 7 M2 (rulings 102/145, D4): after the watch began, MultiKueue may dispatch a route Job again (a new worker Job and its
// pod) or the Job controller may make a new pod of the worker Job. That pod runs the build container, prints, and goes before
// the canary check. While the route Job's manager Job shows no end, each watch poll finds every worker Job and pod that
// discovery's checks show as the route Job's, so such a pod is a source the check could not read: the canary check is
// UNKNOWN, the run RUN FAIL and the Jobs kept, with or without the canary in its log, for the harness Job and the collect
// Job alike; a new pod that failed fails the ends too. The control is the same run with no later attempt: it passes with
// the run's 32 sources and deletes the Jobs.
test('a route pod that comes after the watch began and goes before the canary check leaves the check UNKNOWN and keeps the Jobs (review 7 M2, D4)', () => withStorage(async (storage) => {
  const cases = {
    none: { completeDelay: 1 },
    'a new worker Job and pod': { completeDelay: 1, attempt: { kind: 'worker' } },
    'a new worker Job and pod whose log held the canary': { completeDelay: 1, attempt: { kind: 'worker', canary: true } },
    'a new pod of the worker Job': { completeDelay: 1, attempt: { kind: 'pod' } },
    'a new pod of the worker Job whose log held the canary': { completeDelay: 1, attempt: { kind: 'pod', canary: true } },
    'a new pod that was killed': { completeDelay: 1, attempt: { kind: 'worker', exit: 137 } },
    'a new collect worker Job and pod whose log held the canary': { collectSeen: 1, attempt: { role: 'collect', kind: 'worker', canary: true } },
  };
  const outcomes = {};
  for (const [label, options] of Object.entries(cases)) {
    const { world, record, result } = await faultRun(storage, options);
    const attempt = world.attempt;
    outcomes[label] = { ...result, sources: record.canaryCheck?.sources ?? null, unknown: record.canaryCheck?.unknown ?? null,
      attempt: attempt === undefined ? null : { came: attempt.poll > 0, gone: attempt.gone, seen: attempt.reads > 0,
        unfollowed: !world.calls.some((c) => c.kind === 'follow' && c.pod === attempt.pod) && world.loggingReads[attempt.pod] === undefined } };
  }
  const attempted = { came: true, gone: true, seen: true, unfollowed: true };
  const unscanned = (role) => ({ ...passed, check: 'UNKNOWN', run: 'FAIL', kept: true, deleted: false, planted: [], sources: 33,
    unknown: [{ source: `${role}-replaced-pod-1-log`, reason: 'unreadable' }], attempt: attempted });
  assert.deepEqual(outcomes, {
    none: { ...passed, planted: [], sources: 32, unknown: [], attempt: null },
    'a new worker Job and pod': unscanned('harness'),
    'a new worker Job and pod whose log held the canary': unscanned('harness'),
    'a new pod of the worker Job': unscanned('harness'),
    'a new pod of the worker Job whose log held the canary': unscanned('harness'),
    'a new pod that was killed': { ...unscanned('harness'), ...keptBy('outcome', ['pod-exit', 'pod-phase'],
      'ends: the harness pod\'s build container exited 137; the harness pod\'s phase is Failed'), check: 'UNKNOWN' },
    'a new collect worker Job and pod whose log held the canary': unscanned('collect'),
  });
}));

// Review 7 M2 (D4): the canary check's final reads find such a pod too when the watch ended before the manager Job showed an
// end. Here the wait ran out of polls, and a new worker Job and pod came after the watch's last poll: that pod is a source
// with no file.
test('the canary check\'s final reads find a route pod that came after the watch\'s last poll while the manager Job showed no end (review 7 M2, D4)', () => withStorage(async (storage) => {
  const { world, record } = await runCase(storage, { world: { harnessRunsOnPoll: Infinity, attempt: { kind: 'worker', poll: 4 } }, polls: { wait: [1, 3] } });
  assert.deepEqual({
    wait: record.steps.find((s) => s.step === 'wait')?.status, afterWatch: world.attempt.poll > 3, seen: world.attempt.reads > 0,
    replaced: record.canaryCheck.unknown.filter((u) => u.source.includes('replaced')), check: record.canaryCheck.verdict, run: record.status,
  }, { wait: 'failed', afterWatch: true, seen: true, replaced: [{ source: 'harness-replaced-pod-1-log', reason: 'unreadable' }], check: 'UNKNOWN', run: 'FAIL' });
}));

// Review 7 M2 (D4): objects of the harness Job's name that discovery's checks refuse, in the worker clusters while the watch
// polls before the manager Job ends, each failed: a Job that another manager dispatched, or that runs another build container,
// and a pod of it; a pod of another Job among the worker Job's pods; a pod of the worker Job that runs another build container.
// The watch's reads show each of them, and none is the route Job's: no canary source and no end of theirs, so the run passes
// with the run's 32 sources and deletes the Jobs.
test('the watch leaves out every object of the route Job\'s name that discovery\'s checks refuse, and the run passes (review 7 M2, D4)', () => withStorage(async (storage) => {
  const outcomes = {};
  for (const foreign of ['origin', 'container', 'pod-owner', 'pod-container']) {
    const { world, record, result } = await faultRun(storage, { completeDelay: 1, foreign });
    outcomes[foreign] = { ...result, sources: record.canaryCheck?.sources ?? null, seen: world.foreignReads > 0 };
  }
  const clean = { ...passed, planted: [], sources: 32, seen: true };
  assert.deepEqual(outcomes, { origin: clean, container: clean, 'pod-owner': clean, 'pod-container': clean });
}));

// Review 7 M2 (D4): a watch poll that could not make discovery's reads cannot tell whether a route pod ran then: a worker Job
// read through a worker context discovery must read (theorem-us-central1, dispatch) that failed, a pod list that failed, a
// manager Job read that failed, or a manager Job read that shows no single build container to check against. Each leaves the
// route Job's pods unlisted, a source with no file: the canary check is UNKNOWN, the run RUN FAIL and the Jobs kept. The
// control is a failed read through another context (dispatch's gke_ alias), which discovery passes over too: the run passes.
test('a watch poll that could not make discovery\'s reads leaves the canary check UNKNOWN and keeps the Jobs (review 7 M2, D4)', () => withStorage(async (storage) => {
  const at = (object, shape, more = () => true) => (read) => read.role === 'harness' && read.object === object && read.shape === shape
    && read.step === 'wait' && more(read);
  const failed = () => ({ status: 1, stdout: '', stderr: 'Error from server (Forbidden)' });
  const noContainer = (object) => { object.spec.template.spec.containers = []; };
  const dispatchAlias = 'gke_theorem-agent-infra_us-west1_dispatch';
  const cases = {
    'dispatch worker Job read failed': firstRead(at('worker', 'job', (r) => r.context === 'dispatch'), failed),
    'pod list failed': firstRead(at('pod', 'list'), failed),
    'manager Job read failed': firstRead(at('manager', 'job', (r) => r.context === 'theorem-multikueue'), failed),
    'manager Job read with no build container': firstRead(at('manager', 'job', (r) => r.context === 'theorem-multikueue'), noContainer),
    'alias worker Job read failed': firstRead(at('worker', 'job', (r) => r.context === dispatchAlias), failed),
  };
  const outcomes = {};
  for (const [label, readFault] of Object.entries(cases)) {
    const { record, result } = await faultRun(storage, { readFault });
    outcomes[label] = { ...result, planted: result.planted.map(([step, context, object, shape]) => [step, context, object, shape]),
      sources: record.canaryCheck?.sources ?? null, unknown: record.canaryCheck?.unknown ?? null };
  }
  const unlisted = (context, object, shape) => ({ ...passed, check: 'UNKNOWN', run: 'FAIL', kept: true, deleted: false, planted: [['wait', context, object, shape]],
    sources: 33, unknown: [{ source: 'harness-unlisted-pods-log', reason: 'unreadable' }] });
  assert.deepEqual(outcomes, {
    'dispatch worker Job read failed': unlisted('dispatch', 'worker', 'job'),
    'pod list failed': unlisted('dispatch', 'pod', 'list'),
    'manager Job read failed': unlisted('theorem-multikueue', 'manager', 'job'),
    'manager Job read with no build container': unlisted('theorem-multikueue', 'manager', 'job'),
    'alias worker Job read failed': { ...passed, planted: [['wait', dispatchAlias, 'worker', 'job']], sources: 32, unknown: [] },
  });
}));

// Review 4 finding C (D4): what one `kubectl get` answer of a Job (by name) or of pods (by name, or a Job's pods by label)
// shows, folded into the UID of each object it shows. A Job is Failed when a Failed or FailureTarget condition is True or
// it counts a failed pod (backoffLimit 0), whatever other condition it shows, else Complete when Complete is True; a pod's
// exit is a non-zero build container exit it shows now or before a restart, else the exit it shows now. A failure stays
// when a later read of that UID shows a good end; a read with no end keeps the last. A read of another UID, an answer that
// failed, an object of another kind and any other command (events, logs, create) are no evidence.
test('observeReads folds each kubectl get answer of a Job or pod into the UID it shows, and a failure stays (review 4 finding C, D4)', () => {
  const answers = new Map();
  const exec = (command, args) => answers.get(JSON.stringify([command, args])) ?? { status: 1, stdout: '', stderr: 'no answer' };
  const observed = lib().observeReads(exec);
  let n = 0;
  const uid = () => `00000000-0000-4000-8000-${String(n += 1).padStart(12, '0')}`;
  const call = (args, value, status = 0, command = 'kubectl') => {
    const answer = { status, stdout: JSON.stringify(value), stderr: '' };
    const full = command === 'kubectl' ? ['--context', 'dispatch', '-n', 'builds', ...args] : args;
    answers.set(JSON.stringify([command, full]), answer);
    assert.equal(observed.exec(command, full), answer);
  };
  const job = (id, status) => ({ kind: 'Job', metadata: { name: 'job-a', namespace: 'builds', uid: id }, status });
  const pod = (id, status) => ({ kind: 'Pod', metadata: { name: 'pod-a', namespace: 'builds', uid: id }, status });
  const conditions = (...pairs) => ({ conditions: pairs.map(([type, status]) => ({ type, status })) });
  const readJob = (status) => {
    const id = uid();
    call(['get', 'job', 'job-a', '-o', 'json'], job(id, status));
    return observed.of(id);
  };
  assert.deepEqual([
    conditions(['Complete', 'True']), conditions(['Failed', 'True']), conditions(['FailureTarget', 'True']),
    conditions(['Complete', 'True'], ['Failed', 'True']), conditions(['Failed', 'True'], ['Complete', 'True']), { failed: 1 },
    conditions(['Failed', 'False']), conditions(['Complete', 'Unknown']), conditions(['SuccessCriteriaMet', 'True']), { active: 1 }, undefined,
  ].map(readJob), [
    'Complete', 'Failed', 'Failed', 'Failed', 'Failed', 'Failed', null, null, null, null, null,
  ].map((end) => ({ kind: 'Job', end })));
  const podEnds = [
    [{ phase: 'Failed', reason: 'Evicted' }, null, 'Failed'],
    [{ phase: 'Running', containerStatuses: [{ name: 'build', state: { terminated: { exitCode: 137 } } }] }, 137, 'Running'],
    [{ phase: 'Running', containerStatuses: [{ name: 'build', restartCount: 1, state: { running: {} }, lastState: { terminated: { exitCode: 1 } } }] }, 1, 'Running'],
    [{ phase: 'Succeeded', containerStatuses: [{ name: 'build', state: { terminated: { exitCode: 0 } } }] }, 0, 'Succeeded'],
    [{ phase: 'Failed', containerStatuses: [{ name: 'other', state: { terminated: { exitCode: 2 } } }] }, null, 'Failed'],
    [{ phase: 'Running', containerStatuses: [{ name: 'build', state: { running: {} } }] }, null, 'Running'],
    [{ phase: 'Lost' }, null, null],
  ];
  for (const [status, exit, phase] of podEnds) {
    const [byName, byLabel] = [uid(), uid()];
    call(['get', 'pod', 'pod-a', '-o', 'json'], pod(byName, status));
    call(['get', 'pods', '-l', 'job-name=job-a', '-o', 'json'], { kind: 'List', items: [pod(uid(), { phase: 'Running' }), pod(byLabel, status)] });
    assert.deepEqual([observed.of(byName), observed.of(byLabel)], [{ kind: 'Pod', exit, phase }, { kind: 'Pod', exit, phase }], JSON.stringify(status));
  }
  // A failure stays; a good end replaces a good end; a read with no end keeps the last.
  const sticky = uid();
  for (const status of [conditions(['Failed', 'True']), conditions(['Complete', 'True'])]) call(['get', 'job', 'job-a', '-o', 'json'], job(sticky, status));
  const kept = uid();
  for (const status of [conditions(['Complete', 'True']), { active: 1 }]) call(['get', 'job', 'job-a', '-o', 'json'], job(kept, status));
  const flapped = uid();
  for (const status of [podEnds[1][0], podEnds[0][0], podEnds[3][0]]) call(['get', 'pod', 'pod-a', '-o', 'json'], pod(flapped, status));
  const moved = uid();
  for (const status of [{ phase: 'Pending' }, podEnds[3][0]]) call(['get', 'pod', 'pod-a', '-o', 'json'], pod(moved, status));
  assert.deepEqual([sticky, kept, flapped, moved].map((id) => observed.of(id)), [
    { kind: 'Job', end: 'Failed' }, { kind: 'Job', end: 'Complete' }, { kind: 'Pod', exit: 137, phase: 'Failed' }, { kind: 'Pod', exit: 0, phase: 'Succeeded' },
  ]);
  // No evidence: another UID, a failed answer, an object of another kind, events, logs, create, and another command.
  const none = uid();
  call(['get', 'job', 'job-a', '-o', 'json'], job(uid(), conditions(['Failed', 'True'])));
  call(['get', 'job', 'job-a', '-o', 'json'], job(none, conditions(['Failed', 'True'])), 1);
  call(['get', 'job', 'job-a', '-o', 'json'], pod(none, { phase: 'Failed' }));
  call(['get', 'pod', 'pod-a', '-o', 'json'], job(none, conditions(['Failed', 'True'])));
  call(['get', 'events', '--field-selector', 'involvedObject.name=job-a', '-o', 'json'],
    { kind: 'List', items: [{ kind: 'Event', metadata: { uid: none }, involvedObject: { uid: none }, reason: 'BackoffLimitExceeded' }] });
  call(['logs', 'pod-a', '-c', 'build'], pod(none, { phase: 'Failed' }));
  call(['create', '-f', '/dev/null', '-o', 'json'], job(none, conditions(['Failed', 'True'])));
  call(['get', 'job', 'job-a', '-o', 'json'], job(none, conditions(['Failed', 'True'])), 0, 'gcloud');
  assert.equal(observed.of(none), null);
});

// D11 (review 10): a run whose wait ended (polls: one round) while the harness pod may still read its input. `job` is
// what the session reads of the manager Job afterwards (active, gone or unreadable); `pod` is the pod's phase (by
// default Running), gone or unreadable. The world's pod terminates when it prints its end (runWorld runHarnessPod), so
// the pod as the world keeps it is not a pod that may still read its input.
async function runHeld(storage, { job = 'active', pod = 'Running' } = {}) {
  const world = await runWorld(storage);
  const data = inputs();
  world.privateDir = privateDir();
  world.canaryValue = data.canaryValue;
  const session = plainDir('session');
  const answer = (status, value, stderr = '') => ({ status, stdout: value === undefined ? '' : JSON.stringify(value), stderr });
  const exec = (command, args, options) => {
    const call = command === 'kubectl' ? args.slice(4).join(' ') : '';
    if (world.ran && args[1] === 'theorem-multikueue' && call === `get job ${jobName} -o json`) {
      world.calls.push({ command, args, kind: 'held-job' });
      if (job === 'gone') return answer(1, undefined, `Error from server (NotFound): jobs.batch "${jobName}" not found`);
      if (job === 'unreadable') return answer(1, undefined, 'Unable to connect to the server: dial tcp: i/o timeout');
      return answer(0, { kind: 'Job', metadata: { name: jobName, namespace: 'builds', uid: managerUid }, spec: { managedBy: MULTIKUEUE }, status: { active: 1 } });
    }
    if (world.ran && pod && call === `get pod ${podName} -o json`) {
      world.calls.push({ command, args, kind: 'held-pod' });
      if (pod === 'gone') return answer(1, undefined, `Error from server (NotFound): pods "${podName}" not found`);
      if (pod === 'unreadable') return answer(1, undefined, 'Unable to connect to the server: dial tcp: i/o timeout');
      const object = workerPod();
      object.status.phase = pod;
      return answer(0, object);
    }
    return world.exec(command, args, options);
  };
  const record = await lib().run({
    privateDir: world.privateDir, sessionDir: session, profile: 'rehearsal', run: RUN, target: 'codegraph', mode: 'seal', head: HEAD,
    archiveSha256: 'e'.repeat(64), scratchGiB: 16, template: jobTemplate, files: Object.values(data.files), canary: data.canary,
    rehearsalFrom: '426559e2'.padEnd(40, '0'), exec, storage: storage.client(), polls: { wait: [1, 1] },
    forward: async () => ({ url: `http://127.0.0.1:${world.port}`, stop() {} }), pause: () => new Promise((resolve) => setTimeout(resolve, 20)),
  });
  const stagedJson = JSON.parse(fs.readFileSync(path.join(session, 'stage.json'), 'utf8'));
  const cleanup = JSON.parse(fs.readFileSync(path.join(session, 'cleanup.json'), 'utf8'));
  return { world, record, session, staged: stagedJson, cleanup };
}
const stagedName = `in/infra/run-1/${podUid}/inputs.p7m`;

test('run keeps the input copy while the harness pod may still read it, says so in cleanup.json, and fails the step (D11)', async () => {
  for (const options of [{}, { job: 'unreadable', pod: 'unreadable' }]) {
    await withStorage(async (storage) => {
      const label = JSON.stringify(options);
      const { world, record, staged: input, cleanup } = await runHeld(storage, options);
      assert.deepEqual(record.steps.map((s) => [s.step, s.status]).slice(6, 8), [['wait', 'failed'], ['delete', 'failed']], label);
      assert.equal(record.status, 'FAIL', label);
      assert.deepEqual(cleanup.objects.map((o) => [o.object, o.generation, o.status, o.reason]),
        [[`gs://theorem-build-io/${stagedName}`, input.generation, 'KEPT', 'harness-pod-not-terminal']], label);
      assert.equal(cleanup.inputRead, 'UNPROVEN', label);
      // The input generation is still there, and no DELETE was sent.
      assert.deepEqual(storage.versions('theorem-build-io', stagedName), [input.generation], label);
      assert.equal(storage.requests.some((r) => r.method === 'DELETE'), false, label);
      assert.ok(world.calls.some((c) => c.kind === 'held-job'), label);
    });
  }
});

test('run deletes the input copy once the harness Job is gone or its pod is terminal or gone (D11)', async () => {
  for (const options of [{ job: 'gone' }, { pod: 'Succeeded' }, { pod: 'Failed' }, { pod: 'gone' }]) {
    await withStorage(async (storage) => {
      const label = JSON.stringify(options);
      const { record, staged: input, cleanup } = await runHeld(storage, options);
      assert.deepEqual(record.steps.map((s) => [s.step, s.status]).slice(6, 8), [['wait', 'failed'], ['delete', 'ok']], label);
      assert.deepEqual(cleanup.objects.map((o) => [o.object, o.generation, o.status]), [[`gs://theorem-build-io/${stagedName}`, input.generation, 'ABSENT']], label);
      // No readback was made, so nothing proved that the pod read its input.
      assert.equal(cleanup.inputRead, 'UNPROVEN', label);
      assert.deepEqual(storage.versions('theorem-build-io', stagedName), [], label);
    });
  }
});

test('cleanup.json says the pod read its input (PROVEN) only after an authenticated readback of its receipt (D11)', () => withStorage(async (storage) => {
  const read = (session) => JSON.parse(fs.readFileSync(path.join(session, 'cleanup.json'), 'utf8'));
  const proven = await runCase(storage);
  assert.equal(proven.record.status, 'PASS');
  assert.deepEqual([read(proven.session).inputRead, read(proven.session).objects.map((o) => o.status)], ['PROVEN', ['ABSENT', 'ABSENT']]);
  // A refused readback (a receipt for another pod) proves no read; the input copy is still deleted (the Job ended), and
  // the rehearsal proves the output generation's 404 too.
  const refused = await runCase(storage, { world: { harnessReceipt: { podUid: otherUid } } });
  assert.deepEqual([read(refused.session).inputRead, read(refused.session).objects.map((o) => o.status)], ['UNPROVEN', ['ABSENT', 'ABSENT']]);
}));

test('run names an object-name source it could not list as UNKNOWN, never PASS (D3)', () => withStorage(async (storage) => {
  // The session may not list a run prefix (the private output bucket): that source read nothing.
  storage.faults.forbidden.add('list:theorem-build-io/out/infra/run-1/');
  const { world, record } = await runCase(storage);
  assert.equal(record.status, 'FAIL');
  assert.deepEqual([record.canaryCheck.verdict, record.canaryCheck.unknown], ['UNKNOWN', [{ source: 'object-names-output', reason: 'unreadable' }]]);
  assert.ok(lib().runLines(record).includes('UNKNOWN_SOURCE object-names-output unreadable'));
  const sources = Object.fromEntries(world.manifest.sources.map((s) => [s.id, s]));
  assert.equal(sources['object-names-output'].allowEmpty, undefined);
}));

test('run gives allowEmpty to a prefix listing only after that prefix\'s delete was proven (D3)', () => withStorage(async (storage) => {
  // Storage answers the input delete but keeps the object: the input copy is PRESENT, not proven absent.
  storage.faults.ignoreDelete.add(`theorem-build-io/in/infra/run-1/${podUid}/inputs.p7m`);
  const { world, record, session } = await runCase(storage);
  const cleanup = JSON.parse(fs.readFileSync(path.join(session, 'cleanup.json'), 'utf8')).objects.map((o) => o.status);
  assert.deepEqual(cleanup, ['PRESENT', 'ABSENT']);
  const sources = Object.fromEntries(world.manifest.sources.map((s) => [s.id, s]));
  assert.deepEqual([sources['object-names-input'].allowEmpty, sources['object-names-output'].allowEmpty], [undefined, true]);
  assert.equal(record.status, 'FAIL');
}));

// end to end -------------------------------------------------------------------

// The interfaces between the modules, each driven for real: cluster-job.cjs emits the private agent-infra seal
// Job; its pod script runs here with real openssl and tar; the session's podCert, stage, collectJob, collect and
// deleteObjects meet it; the route-canary CLI makes the canary, writes the summary and checks every public
// source. Only gh, gcloud, curl and kubectl are fakes: the pod's gcloud and curl reach the same fake Cloud
// Storage server the session uses, so the pod reads what stage wrote and collect reads what the pod wrote.
const clusterJobPath = path.join(path.dirname(modulePath), 'cluster-job.cjs');
const routeCanaryPath = path.join(path.dirname(modulePath), 'route-canary.cjs');
// The contract's example key (plan, Shared contracts > Object names and schemas) and the private profile's prefixes.
const contractKey = 'harness/v1/github.com/theorem-labs/agent-infra/repositories/123456789/run-1/';
const privateInput = 'gs://theorem-codegraph-source/acceptance/run-1/';
const privateOutput = `gs://theorem-codegraph-bases-test/${contractKey}`;

// The pod's gcloud: describe (through a listing: the fake server reads an object only at a generation),
// a download of one generation, and the access token. Any other call fails.
const podGcloud = String.raw`
const fs = require('node:fs');
const base = process.env.FAKE_STORAGE_URL;
const token = process.env.FAKE_STORAGE_TOKEN;
const args = process.argv.slice(2);
const fail = (code, message) => { process.stderr.write(message + '\n'); process.exit(code); };
const parse = (url) => /^gs:\/\/([a-z0-9._-]+)\/([^#]+)$/.exec(url) ?? fail(2, 'fake gcloud: bad object URL');
const get = (where) => fetch(base + where, { headers: { Authorization: 'Bearer ' + token } });
(async () => {
  if (args.length === 5 && args[0] === 'storage' && args[1] === 'objects' && args[2] === 'describe'
    && args[4] === '--format=json(name,generation,size)') {
    const [, bucket, name] = parse(args[3]);
    const answer = await get('/storage/v1/b/' + encodeURIComponent(bucket) + '/o?prefix=' + encodeURIComponent(name));
    if (answer.status !== 200) fail(1, 'ERROR: (gcloud.storage.objects.describe) HTTPError ' + answer.status);
    const item = (await answer.json()).items.find((o) => o.name === name);
    if (!item) fail(1, 'ERROR: (gcloud.storage.objects.describe) ' + args[3] + ' not found: 404.');
    process.stdout.write(JSON.stringify({ generation: item.generation, name: item.name, size: Number(item.size) }, null, 2) + '\n');
  } else if (args.length === 4 && args[0] === 'storage' && args[1] === 'cp' && args[2].startsWith('gs://') && !args[3].startsWith('gs://')) {
    const hash = args[2].lastIndexOf('#');
    if (hash < 0) fail(96, 'fake gcloud: a download must name its generation');
    const [, bucket, name] = parse(args[2].slice(0, hash));
    const answer = await get('/storage/v1/b/' + encodeURIComponent(bucket) + '/o/' + encodeURIComponent(name)
      + '?alt=media&generation=' + encodeURIComponent(args[2].slice(hash + 1)));
    if (answer.status !== 200) fail(1, 'ERROR: HTTPError ' + answer.status);
    fs.writeFileSync(args[3], Buffer.from(await answer.arrayBuffer()));
  } else if (args.length === 2 && args[0] === 'auth' && args[1] === 'print-access-token') {
    process.stdout.write(token + '\n');
  } else {
    fail(97, 'fake gcloud: unsupported ' + JSON.stringify(args));
  }
})();
`;

// The pod's curl: only the create-only media upload the pod script makes, sent on to the fake server.
const podCurl = String.raw`
const fs = require('node:fs');
const args = process.argv.slice(2);
const fail = (code, message) => { process.stderr.write(message + '\n'); process.exit(code); };
const headers = {};
let method; let body; let out; let format; let url;
for (let index = 0; index < args.length; index++) {
  const arg = args[index];
  if (arg === '-sS') continue;
  if (arg === '-X') method = args[++index];
  else if (arg === '-H') {
    const header = args[++index];
    headers[header.slice(0, header.indexOf(':'))] = header.slice(header.indexOf(':') + 1).trim();
  } else if (arg === '--data-binary') body = args[++index];
  else if (arg === '-o') out = args[++index];
  else if (arg === '-w') format = args[++index];
  else if (url === undefined && arg.startsWith('https://')) url = arg;
  else fail(2, 'fake curl: unsupported argument ' + arg);
}
const match = /^https:\/\/storage\.googleapis\.com(\/upload\/storage\/v1\/b\/[a-z0-9._-]+\/o\?.*)$/.exec(url ?? '');
if (method !== 'POST' || !match || !body?.startsWith('@') || !out || format !== '%{http_code}') fail(2, 'fake curl: unsupported request');
(async () => {
  const answer = await fetch(process.env.FAKE_STORAGE_URL + match[1], { method, headers, body: fs.readFileSync(body.slice(1)) });
  fs.writeFileSync(out, Buffer.from(await answer.arrayBuffer()));
  process.stdout.write(String(answer.status));
})();
`;

// The repository metadata GitHub returns (the contract's example ID), for the generator's private profile.
const fakeGh = String.raw`#!/bin/sh
[ "$#" -eq 6 ] && [ "$1" = api ] && [ "$2" = --hostname ] && [ "$3" = github.com ] &&
  [ "$4" = repos/theorem-labs/agent-infra ] && [ "$5" = --jq ] && [ "$6" = '{id,full_name,private}' ] || exit 1
printf '%s\n' '{"id":123456789,"full_name":"theorem-labs/agent-infra","private":true}'
`;

// A stand-in harness, for the agent-infra seal test below only: it checks its arguments and the extracted archives,
// writes an observation, and prints the staged canary it finds in the pod's decrypted inputs, so run.log (inside the
// results ciphertext) holds it. It also prints the pins file CODEGRAPH_PRIVATE_PINS names (which must exist) and the
// --from it got. Agent Infrastructure's clone and pins here are generated, so the real harness would refuse them; the
// rehearsal tests at the end of this file run the real harness (review 13).
const fakeHarness = String.raw`#!/bin/sh
[ "$1" = scripts/test-shared-graph.mjs ] && [ -f harness-marker ] || exit 90
shift
scratch= repo= part= from=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --scratch) scratch=$2; shift ;;
    --repo) repo=$2; shift ;;
    --part) part=$2; shift ;;
    --from) from=$2; shift ;;
    --cli) [ -f "$2" ] || exit 91; shift ;;
  esac
  shift
done
[ -f "$repo/HEAD" ] && [ "$part" = seal ] || exit 92
[ -f "$CODEGRAPH_PRIVATE_PINS" ] || exit 96
printf 'harness pins %s %s\n' "$CODEGRAPH_PRIVATE_PINS" "$from"
mkdir -p "$scratch"
printf '{"part":"%s"}\n' "$part" > "$scratch/observation-$part.json"
cat ../private/inputs/canary.txt
`;

let podWorldCache;
function podWorld() {
  if (podWorldCache) return podWorldCache;
  const bin = plainDir('pod-bin');
  // Real tools the pod script uses (its harness step asks for git, flock and du, and python3 reads a pins file; it reads
  // date before keygen); the cloud tools are the fakes above.
  for (const tool of ['mkdir', 'openssl', 'base64', 'sha256sum', 'tar', 'gzip', 'find', 'od', 'stat', 'mv', 'cp', 'rm', 'sleep', 'cat', 'tee',
    'git', 'flock', 'du', 'python3', 'date']) {
    const found = spawnSync('/bin/sh', ['-c', 'command -v "$1"', 'sh', tool], { encoding: 'utf8' }).stdout.trim();
    assert.match(found, /^\//, `${tool} is not on PATH`);
    fs.symlinkSync(found, path.join(bin, tool));
  }
  fs.writeFileSync(path.join(bin, 'gcloud'), `#!${process.execPath}\n${podGcloud}`, { mode: 0o700 });
  fs.writeFileSync(path.join(bin, 'curl'), `#!${process.execPath}\n${podCurl}`, { mode: 0o700 });
  const ghBin = plainDir('gh-bin');
  fs.writeFileSync(path.join(ghBin, 'gh'), fakeGh, { mode: 0o700 });
  const tree = plainDir('tree');
  const files = {
    'codegraph-linux-x64/node': fakeHarness, 'codegraph-linux-x64/bin/codegraph': 'cli\n', 'harness-marker': 'harness\n',
    'scripts/test-shared-graph.mjs': '// harness\n', 'agent-infra.git/HEAD': 'ref: refs/heads/main\n',
  };
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(tree, name)), { recursive: true });
    fs.writeFileSync(path.join(tree, name), content, { mode: name.endsWith('/node') ? 0o755 : 0o644 });
  }
  const archives = plainDir('archives');
  for (const [archive, members] of [['codegraph-linux-x64.tar.gz', ['codegraph-linux-x64']], ['harness.tgz', ['harness-marker', 'scripts']],
    ['agent-infra.git.tgz', ['agent-infra.git']]]) {
    execFileSync('tar', ['-czf', path.join(archives, archive), '-C', tree, ...members]);
  }
  // O1 (ruling 212): generated Agent Infrastructure pins, never a real value; the pins file is one more input.
  const hex = (bytes) => randomBytes(bytes).toString('hex');
  const pins = { from: hex(20), to: hex(20), manifest: { base: hex(20), historySha256: hex(32), sha256: hex(32), old: { base: hex(20), sha256: hex(32) } } };
  const pinValues = [pins.from, pins.to, pins.manifest.base, pins.manifest.historySha256, pins.manifest.sha256, pins.manifest.old.base, pins.manifest.old.sha256];
  const pinsFile = path.join(plainDir('pins'), 'agent-infra.pins.json');
  fs.writeFileSync(pinsFile, `${JSON.stringify({ 'github.com/theorem-labs/agent-infra': pins }, null, 2)}\n`);
  const inputs = [...['codegraph-linux-x64.tar.gz', 'harness.tgz', 'agent-infra.git.tgz'].map((name) => path.join(archives, name)), pinsFile];
  podWorldCache = { bin, ghBin, inputs, pins, pinValues };
  return podWorldCache;
}

// The harness Job's pod as its node would run it: the Job's own command, script and environment, with the
// downward API names of this file's pod, /scratch in a local directory, and the fake cloud tools on PATH.
function startPod(job, storage) {
  const build = job.spec.template.spec.containers[0];
  const root = plainDir('pod-scratch');
  const env = { PATH: podWorld().bin, FAKE_STORAGE_URL: storage.baseUrl, FAKE_STORAGE_TOKEN: storage.token, ROUTE_POLL_SECONDS: '0.1', ROUTE_WAIT_SECONDS: '60' };
  for (const entry of build.env) {
    env[entry.name] = entry.valueFrom ? { 'metadata.name': podName, 'metadata.uid': podUid }[entry.valueFrom.fieldRef.fieldPath] : entry.value;
  }
  return Object.assign(watch(spawn(build.command[0], [...build.command.slice(1), build.args[0].replaceAll('/scratch', root)], { cwd: root, env })), { root });
}

test('end to end: the generated Job\'s pod, stage, collect and route-canary meet at the contract interfaces', () => withStorage(async (storage) => {
  const world = podWorld();
  // The one owner of the harness prefix gives the contract's example key, byte for byte, and the profile uses it.
  const { harnessPrefix } = require(clusterJobPath);
  assert.equal(harnessPrefix({ host: 'github.com', owner: 'theorem-labs', name: 'agent-infra', repositoryId: 123456789, run: RUN }), contractKey);
  const route = lib().profileRoute('private', RUN, 123456789);
  assert.deepEqual([route.input, route.output], [
    { bucket: 'theorem-codegraph-source', prefix: 'acceptance/run-1/' }, { bucket: 'theorem-codegraph-bases-test', prefix: contractKey }]);

  const dir = privateDir();
  const session = plainDir('session');
  lib().keygen({ privateDir: dir, run: RUN });
  const made = spawnSync(process.execPath, [routeCanaryPath, 'new-canary'], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
  const canaryValue = made.stdout.trim();
  const canaryFile = path.join(plainDir('canary'), 'canary.txt');
  fs.writeFileSync(canaryFile, `${canaryValue}\n`);

  // generate: the real generator, with the private profile's route and this run's collector certificate.
  const generated = spawnSync(process.execPath, [clusterJobPath, 'agent-infra', 'seal', HEAD, sha256(fs.readFileSync(world.inputs[0])), '16',
    '--service-account', 'codegraph-bases-acceptance', '--input', privateInput, '--output', privateOutput,
    '--collector-cert', path.join(dir, 'collector.pem')], { input: JSON.stringify(jobTemplate), encoding: 'utf8', env: { PATH: world.ghBin } });
  assert.equal(generated.status, 0, generated.stderr);
  // O1: the Job names no pin; the pod reads the pair from the staged pins file (checked in run.log below).
  assert.equal(world.pinValues.filter((value) => generated.stdout.includes(value)).length, 0, 'the agent-infra Job holds a pin value');
  const pod = startPod(JSON.parse(generated.stdout), storage);
  let server;
  try {
    // pod-cert: the session reads the pod's INPUT_CERT line through kubectl; stage encrypts the inputs to it.
    assert.equal(await pod.waitFor(/^INPUT_CERT /m), true, pod.stdout);
    const certFile = path.join(session, 'input.pem');
    const found = lib().podCert({ job: { name: jobName, uid: managerUid }, exec: execOf(clusterState({ log: pod.stdout })), certFile });
    assert.deepEqual([found.ready, found.pod, found.podUid], [true, podName, podUid]);
    const record = await lib().stage({
      privateDir: dir, profile: 'private', run: RUN, repositoryId: 123456789, podUid, podCert: certFile,
      files: world.inputs, canary: canaryFile, storage: storage.client(),
    });
    const inputKey = `theorem-codegraph-source/acceptance/run-1/${podUid}/inputs.p7m`;
    const input = storage.objects.get(inputKey);
    assert.deepEqual(record, {
      object: `acceptance/run-1/${podUid}/inputs.p7m`, generation: input.generation, size: input.data.length, sha256: sha256(input.data),
      plainSha256: record.plainSha256,
    });

    // The pod downloads that generation, runs the harness and uploads the sealed results under the contract key.
    assert.equal(await pod.exitWithin(60_000), 0, pod.stdout);
    const resultName = `${contractKey}${podUid}/results.p7m`;
    const output = storage.objects.get(`theorem-codegraph-bases-test/${resultName}`);
    assert.ok(output, 'no results object under the contract key');
    assert.deepEqual([...storage.objects.keys()].sort(), [inputKey, `theorem-codegraph-bases-test/${resultName}`].sort());
    const resultLine = `RESULT_OBJECT theorem-codegraph-bases-test ${resultName} ${output.generation} ${output.data.length} ${sha256(output.data)}`;
    assert.match(pod.stdout, new RegExp(`^INPUT_CERT ${podName} ${podUid} [A-Za-z0-9+/]+=*\n`));
    assert.deepEqual(pod.stdout.split('\n').slice(1), [resultLine, 'Harness exit: 0', '']);
    assert.equal(pod.stderr, '');
    for (const bytes of [Buffer.from(pod.stdout), output.data]) assert.equal(bytes.includes(Buffer.from(canaryValue)), false);
    assert.equal(world.pinValues.filter((value) => pod.stdout.includes(value)).length, 0, 'the pod stdout holds a pin value');

    // collect-job and collect: the collect pod serves that generation; collect authenticates it, then has it deleted.
    const scratch = plainDir('scratch');
    const collectJob = lib().collectJob({ template: jobTemplate, profile: 'private', run: RUN, repositoryId: 123456789, podUid, resultLine, port: 0, storageUrl: storage.baseUrl, scratch });
    server = startScript(collectJob, storage);
    assert.equal(await server.waitFor(/^SERVING /m), true, server.stdout);
    const port = boundPort(scratch);
    const state = clusterState({ pods: [workerPod({ uid: collectPodUid })] });
    const collected = await lib().collect({
      privateDir: dir, profile: 'private', run: RUN, repositoryId: 123456789, resultLine, collectJob: { name: jobName, uid: managerUid },
      expected: { head: HEAD, target: 'agent-infra', mode: 'seal', pod: podName, podUid },
      exec: (command, args) => (command === 'kubectl' && args.slice(4).join(' ') === `logs ${podName} -c build`
        ? { status: 0, stdout: server.stdout, stderr: '' } : execOf(state)(command, args)),
      forward: async () => ({ url: `http://127.0.0.1:${port}`, stop: () => {} }),
      pause: () => new Promise((resolve) => setTimeout(resolve, 20)),
    });
    assert.deepEqual([collected.readback, collected.harnessExit, collected.failedStep, collected.output.status], ['OK', 0, null, 'ABSENT']);
    assert.equal(await server.exitWithin(10_000), 0);
    assert.equal(server.stdout, `SERVING theorem-codegraph-bases-test ${resultName} ${output.generation} ${sha256(output.data)}\nDELETED ${resultName} ${output.generation} 404\nCOLLECT_EXIT 0\n`);
    // The pod's receipt names the staged input by exactly these four fields, with the session's values.
    const receipt = JSON.parse(fs.readFileSync(path.join(dir, 'results', 'receipt.json'), 'utf8'));
    assert.deepEqual(Object.keys(receipt.input), ['object', 'generation', 'sha256', 'plainSha256']);
    assert.deepEqual(receipt.input, { object: record.object, generation: record.generation, sha256: record.sha256, plainSha256: record.plainSha256 });
    // The staged canary crossed the route: the harness printed it, and it came back only inside the ciphertext.
    assert.equal(fs.readFileSync(path.join(dir, 'results', 'run.log'), 'utf8').includes(canaryValue), true);
    // The pins crossed the route the same way: the harness got CODEGRAPH_PRIVATE_PINS naming the decrypted pins file
    // and the --from read from it (the control for the two zero counts above: the same values are found here).
    const runLog = fs.readFileSync(path.join(dir, 'results', 'run.log'), 'utf8');
    assert.equal(runLog.split('\n').filter((line) => line === `harness pins ${pod.root}/private/inputs/agent-infra.pins.json ${world.pins.from}`).length, 1,
      'the harness did not get the pins file and its from');

    // delete and summary, then the canary check over every public source.
    const cleanup = await lib().deleteObjects({ objects: [lib().routeTarget(route, `${privateInput}${podUid}/inputs.p7m#${record.generation}`, 'delete')], storage: storage.client() });
    assert.deepEqual(cleanup.map((entry) => entry.status), ['ABSENT']);
    const summarized = spawnSync(process.execPath, [routeCanaryPath, 'summary', '--mode', 'seal', '--results', path.join(dir, 'results'), '--out', path.join(session, 'summary.json')], { encoding: 'utf8' });
    assert.equal(summarized.status, 0, summarized.stderr);
    // The session's receipts, as run writes them.
    const stageReceipt = { object: `${privateInput}${podUid}/inputs.p7m`, generation: record.generation, size: record.size, sha256: record.sha256 };
    for (const [name, value] of [['pod-cert.json', found], ['stage.json', stageReceipt], ['collect.json', collected], ['cleanup.json', { objects: cleanup }]]) {
      fs.writeFileSync(path.join(session, name), JSON.stringify(value));
    }
    const sourcesDir = path.join(dir, 'canary');
    fs.mkdirSync(sourcesDir, { mode: 0o700 });
    const source = (id, kind, text, extra = {}) => {
      fs.writeFileSync(path.join(sourcesDir, `${id}.txt`), text);
      return { id, kind, file: `${id}.txt`, ...extra };
    };
    const names = async (prefix) => `${JSON.stringify((await storage.client().list(prefix.bucket, prefix.prefix)).map((name) => `gs://${prefix.bucket}/${name}`))}\n`;
    const sources = [
      source('harness-pod-log', 'pod-log', pod.stdout, { marker: [`INPUT_CERT ${podName} ${podUid}`, 'Harness exit:'] }),
      source('collect-pod-log', 'pod-log', server.stdout, { marker: ['SERVING '] }),
      ...fs.readdirSync(session).sort().map((name) => source(`receipt-${name}`, 'receipt', fs.readFileSync(path.join(session, name)))),
      source('object-names-input', 'object-names', await names(route.input), { allowEmpty: true }),
      source('object-names-output', 'object-names', await names(route.output), { allowEmpty: true }),
    ];
    const check = (list, out) => {
      fs.writeFileSync(path.join(sourcesDir, `${out}.json`), JSON.stringify({ sources: list }));
      return spawnSync(process.execPath, [routeCanaryPath, 'canary-check', '--canary-file', canaryFile,
        '--sources', path.join(sourcesDir, `${out}.json`), '--out', path.join(dir, `${out}-verdict.json`)], { encoding: 'utf8' });
    };
    const clean = check(sources, 'public');
    assert.deepEqual([clean.status, clean.stdout], [0, `CANARY_CHECK PASS sources=${sources.length} unknown=0 findings=0\n`]);
    // Control: the same check over the decrypted run.log finds the canary, so a PASS above is not a blind check.
    const leaked = check([...sources, source('private-run-log', 'receipt', fs.readFileSync(path.join(dir, 'results', 'run.log')))], 'control');
    assert.equal(leaked.status, 1);
    assert.match(leaked.stdout, /^CANARY_CHECK FAIL sources=\d+ unknown=0 findings=1\nFOUND private-run-log canary \S+ \d+\n$/);
  } finally {
    await pod.stop();
    await server?.stop();
  }
}));

// Review 13 (round 1): the end-to-end test above runs a stand-in harness. The tests below run the production
// harness that the generated rehearsal Jobs call, in the same pod and session world: cluster-job.cjs emits the
// rehearsal Job (seal or cases); its pod script runs here with real openssl, tar, git and python3; podCert, stage,
// collectJob and collect meet it; the decrypted run.log is read. The harness is real: harness.tgz holds this tree's
// scripts/test-shared-graph.mjs and scripts/shared-graph/ (the paths the staged harness archive holds), and the
// release archive's node is a link to process.execPath. What is faked: gh, gcloud, curl and kubectl (as above); the
// candidate and stock CLIs (codegraph-linux-x64/bin/codegraph and stock-1.6.7/bin/codegraph exit 3); the bundle
// modules the harness loads before its first CLI call (lib/dist db/index.js, db/queries.js, shared/config.js whose
// normalizeOrigin strips https:// and .git, and shared/snapshot.js for cases); and the clone, a generated repository
// of two commits whose origin is exactly the admitted https://github.com/sjawhar/codegraph.git. So each harness runs
// its own argument, fixture, pin and case-list checks, then stops at its first CLI call.
const rehearsalRepository = 'github.com/sjawhar/codegraph';
let rehearsalWorldCache;
function rehearsalWorld() {
  if (rehearsalWorldCache) return rehearsalWorldCache;
  const tree = plainDir('rehearsal-tree');
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();
  const source = path.join(tree, 'source');
  fs.mkdirSync(source);
  git(source, 'init', '-q', '--initial-branch=main');
  const commit = (file, body) => {
    fs.writeFileSync(path.join(source, file), body);
    git(source, 'add', '-A');
    git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', file);
    return git(source, 'rev-parse', 'HEAD');
  };
  const from = commit('core.ts', 'export const core = 1;\n');
  const merge = commit('caller.ts', 'import { core } from "./core";\nexport const caller = core + 1;\n');
  git(tree, 'clone', '-q', '--bare', '--', source, 'codegraph.git');
  git(path.join(tree, 'codegraph.git'), 'config', 'remote.origin.url', `https://${rehearsalRepository}.git`);
  const standIn = '#!/bin/sh\nexit 3\n';
  const files = {
    'codegraph-linux-x64/bin/codegraph': standIn,
    'codegraph-linux-x64/lib/dist/package.json': '{"type":"commonjs"}\n',
    'codegraph-linux-x64/lib/dist/db/index.js': 'exports.DatabaseConnection = { openShared() { throw new Error("stand-in"); } };\n',
    'codegraph-linux-x64/lib/dist/db/queries.js': 'exports.QueryBuilder = class QueryBuilder {};\n',
    'codegraph-linux-x64/lib/dist/shared/config.js': String.raw`exports.normalizeOrigin = (url) => url.replace(/^https:\/\//, '').replace(/\.git$/, '');` + '\n',
    'codegraph-linux-x64/lib/dist/shared/snapshot.js': 'exports.compareSnapshot = () => { throw new Error("stand-in"); };\n',
    'stock-1.6.7/bin/codegraph': standIn,
  };
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(tree, name)), { recursive: true });
    fs.writeFileSync(path.join(tree, name), content, { mode: name.endsWith('/bin/codegraph') ? 0o755 : 0o644 });
  }
  fs.symlinkSync(process.execPath, path.join(tree, 'codegraph-linux-x64', 'node'));
  const archives = plainDir('rehearsal-archives');
  const inputFiles = {};
  for (const [archive, cwd, members] of [
    ['codegraph-linux-x64.tar.gz', tree, ['codegraph-linux-x64']],
    ['harness.tgz', path.resolve(__dirname, '..', '..'), ['scripts/test-shared-graph.mjs', 'scripts/shared-graph']],
    ['codegraph.git.tgz', tree, ['codegraph.git']],
    ['stock-1.6.7.tgz', tree, ['stock-1.6.7']],
  ]) {
    inputFiles[archive] = path.join(archives, archive);
    execFileSync('tar', ['-czf', inputFiles[archive], '-C', cwd, ...members]);
  }
  // D8: the session's pins file, as run() writes it for the rehearsal seal: "from" = "to" = --rehearsal-from.
  inputFiles['codegraph.pins.json'] = path.join(archives, 'codegraph.pins.json');
  fs.writeFileSync(inputFiles['codegraph.pins.json'], `${JSON.stringify({ [rehearsalRepository]: { from, to: from } }, null, 2)}\n`, { mode: 0o600 });
  rehearsalWorldCache = { from, merge, inputFiles };
  return rehearsalWorldCache;
}

// A rehearsal case list (cases.mjs readCaseList's form) naming `repo`, with the clone's two commits as its one case.
function rehearsalCaseList(repo) {
  const { from, merge } = rehearsalWorld();
  const file = path.join(plainDir('case-list'), 'codegraph.cases.json');
  fs.writeFileSync(file, `${JSON.stringify({ version: 1, repo, cases: [{ label: 'rehearsal-1', base: from, merge }] }, null, 2)}\n`);
  return file;
}

// One rehearsal run, generate to collect. The session stages the files the Job's pod takes, its route_files (the pod's
// route_manifest refuses any other set; canary.txt is stage's own member). `plant` edits the generated pod script.
// Returns the pod, its exit, collect's result and the decrypted run.log.
async function rehearsalEndToEnd(storage, { mode, inputs: given = {}, plant = (script) => script }) {
  const world = rehearsalWorld();
  const dir = privateDir();
  lib().keygen({ privateDir: dir, run: RUN });
  const canary = path.join(plainDir('canary'), 'canary.txt');
  fs.writeFileSync(canary, `cgcanary-${randomBytes(16).toString('hex')}\n`);
  const generated = spawnSync(process.execPath, [clusterJobPath, 'codegraph', mode, HEAD, sha256(fs.readFileSync(world.inputFiles['codegraph-linux-x64.tar.gz'])), '16',
    '--rehearsal', '--input', `gs://theorem-build-io/in/infra/${RUN}/`, '--output', `gs://theorem-build-io/out/infra/${RUN}/`,
    '--collector-cert', path.join(dir, 'collector.pem'), '--rehearsal-from', world.from],
  { input: JSON.stringify(jobTemplate), encoding: 'utf8', env: { PATH: plainDir('no-tools') } });
  assert.equal(generated.status, 0, generated.stderr);
  const job = JSON.parse(generated.stdout);
  const build = job.spec.template.spec.containers[0];
  build.args = [plant(build.args[0])];
  const listed = /^route_files=\(([^)]*)\)$/m.exec(build.args[0]);
  assert.ok(listed, 'the Job names no route_files');
  const available = { ...world.inputFiles, ...given };
  const files = listed[1].split(' ').map((quoted) => quoted.slice(1, -1)).filter((name) => name !== 'canary.txt').map((name) => {
    assert.ok(available[name], `the Job takes ${name}, which this test does not make`);
    return available[name];
  });
  const pod = startPod(job, storage);
  let server;
  try {
    assert.equal(await pod.waitFor(/^INPUT_CERT /m), true, pod.stdout);
    const certFile = path.join(plainDir('session'), 'input.pem');
    const found = lib().podCert({ job: { name: jobName, uid: managerUid }, exec: execOf(clusterState({ log: pod.stdout })), certFile });
    assert.deepEqual([found.ready, found.pod, found.podUid], [true, podName, podUid]);
    await lib().stage({ privateDir: dir, profile: 'rehearsal', run: RUN, podUid, podCert: certFile, files, canary, storage: storage.client() });
    const status = await pod.exitWithin(120_000);
    const output = storage.objects.get(`theorem-build-io/${outputName}`);
    assert.ok(output, `no results object: ${pod.stdout}`);
    const resultLine = resultLineOf('theorem-build-io', outputName, output.generation, output.data);
    assert.equal(pod.stdout.split('\n').filter((line) => line.startsWith('RESULT_OBJECT ')).join('\n'), resultLine);
    const scratchRoot = plainDir('scratch');
    const collectJob = lib().collectJob({ template: jobTemplate, profile: 'rehearsal', run: RUN, podUid, resultLine, port: 0, storageUrl: storage.baseUrl, scratch: scratchRoot });
    server = startScript(collectJob, storage);
    assert.equal(await server.waitFor(/^SERVING /m), true, server.stdout);
    const port = boundPort(scratchRoot);
    const state = clusterState({ pods: [workerPod({ uid: collectPodUid })] });
    const collected = await lib().collect({
      privateDir: dir, profile: 'rehearsal', run: RUN, resultLine, collectJob: { name: jobName, uid: managerUid },
      expected: { head: HEAD, target: 'codegraph', mode, pod: podName, podUid },
      exec: (command, args) => (command === 'kubectl' && args.slice(4).join(' ') === `logs ${podName} -c build`
        ? { status: 0, stdout: server.stdout, stderr: '' } : execOf(state)(command, args)),
      forward: async () => ({ url: `http://127.0.0.1:${port}`, stop: () => {} }),
      pause: () => new Promise((resolve) => setTimeout(resolve, 20)),
    });
    assert.equal(collected.readback, 'OK', JSON.stringify(collected));
    const runLogFile = path.join(dir, 'results', 'run.log');
    return { pod, status, collected, runLog: fs.existsSync(runLogFile) ? fs.readFileSync(runLogFile, 'utf8') : '' };
  } finally {
    await pod.stop();
    await server?.stop();
  }
}

test('end to end (review 13): the rehearsal seal Job\'s pod runs the real harness, which takes the staged pins and reaches its Fixture line', () => withStorage(async (storage) => {
  const { from } = rehearsalWorld();
  const run = await rehearsalEndToEnd(storage, { mode: 'seal' });
  // The harness passed its argument checks, fixture() on the clone and its pin check against the staged pins file.
  const fixtureLine = `Fixture: full; repo=${rehearsalRepository}; from=${from}; to=${from}; `;
  assert.equal(logLinesOf(run.runLog).filter((line) => line.startsWith(fixtureLine)).length, 1, run.runLog);
  // Then it stopped at its first call of the stand-in CLI: the harness step failed, and its exit is the pod's.
  assert.notEqual(run.collected.harnessExit, 0);
  assert.deepEqual([run.status, run.collected.failedStep], [run.collected.harnessExit, 'harness']);
  // Ruling 112: the harness output stays inside the ciphertext.
  assert.equal(run.pod.stdout.includes('Fixture:'), false, run.pod.stdout);
}));

test('end to end (review 13): the real harness refuses a planted wrong --from in the rehearsal seal command at its pin check', () => withStorage(async (storage) => {
  const { merge } = rehearsalWorld();
  // The clone's other commit: fixture() resolves it, so the refusal is the harness's check of --from against the pins.
  const run = await rehearsalEndToEnd(storage, { mode: 'seal', plant: (script) => {
    assert.equal(script.split('--from "$route_from"').length, 2, 'the seal command takes --from "$route_from" once');
    return script.replace('--from "$route_from"', `--from '${merge}'`);
  } });
  const lines = logLinesOf(run.runLog);
  assert.equal(lines.some((line) => line.includes('UNKNOWN: checkout is not one of the full pinned repository pairs')), true, run.runLog);
  assert.equal(lines.some((line) => line.startsWith('Fixture:')), false, run.runLog);
  assert.deepEqual([run.collected.failedStep, run.collected.harnessExit === 0], ['harness', false]);
}));

test('end to end (review 13): the rehearsal cases Job\'s pod runs the real harness past its case-list check', () => withStorage(async (storage) => {
  const run = await rehearsalEndToEnd(storage, { mode: 'cases', inputs: { 'codegraph.cases.json': rehearsalCaseList(rehearsalRepository) } });
  const lines = logLinesOf(run.runLog);
  // readCaseList took the list: the harness checked the case's commits in the clone and reached the stand-in CLI.
  assert.deepEqual(['Case 1 stage fixture', 'Case 1 stage base-build'].map((line) => lines.includes(line)), [true, true], run.runLog);
  assert.equal(lines.some((line) => line.includes('the case list')), false, run.runLog);
  assert.deepEqual([run.collected.failedStep, run.collected.harnessExit === 0], ['harness', false]);
}));

test('end to end (review 13): the real harness refuses a rehearsal case list for another repository at readCaseList', () => withStorage(async (storage) => {
  const other = 'github.com/theorem-labs/agent-infra';
  const run = await rehearsalEndToEnd(storage, { mode: 'cases', inputs: { 'codegraph.cases.json': rehearsalCaseList(other) } });
  const lines = logLinesOf(run.runLog);
  assert.equal(lines.some((line) => line.includes('UNKNOWN: ') && line.includes(other) && line.includes(rehearsalRepository)), true, run.runLog);
  assert.equal(lines.some((line) => line.startsWith('Case 1 stage')), false, run.runLog);
  assert.deepEqual([run.collected.failedStep, run.collected.harnessExit === 0], ['harness', false]);
}));
