// Session side of the t2b private data route (INFRA-6812; rulings 102, 112, 145).
// Library and CLI. Private repository data crosses a shared bucket only as CMS
// AuthEnvelopedData (AES-256-GCM): inputs to a key made inside the one worker
// pod, outputs to the collector key in the session's private dir. Plaintext is
// written only under --private (mode 0700, outside any repository); nothing
// private is printed, and an error names a step and object names, never content.
'use strict';

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const ROUTE = 't2b-private-route-v1';
// id-smime-ct-authEnvelopedData (1.2.840.113549.1.9.16.1.23), DER encoded.
// OpenSSL also decrypts plain EnvelopedData, which authenticates nothing.
const AUTH_ENVELOPED_OID = Buffer.from('060b2a864886f70d0109100117', 'hex');
const STORAGE_URL = 'https://storage.googleapis.com';
const RUN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const UID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const GENERATION = /^[1-9][0-9]{0,19}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const MEMBER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const BUCKET = /^[a-z0-9][a-z0-9._-]{1,221}$/;
// The pod's fixed failure steps (contract, Pod side 5, plus input-key for a keygen failure: lead decision D5).
const STEPS = ['input-key', 'input-wait', 'input-download', 'input-envelope', 'input-decrypt', 'input-manifest', 'extract',
  'harness', 'package', 'encrypt', 'upload'];
const REPOSITORY_ROOT = path.resolve(__dirname, '..', '..');

class RouteError extends Error {
  constructor(step, detail) {
    super(`${step}: ${detail}`);
    this.step = step;
  }
}

function need(condition, step, detail) {
  if (!condition) throw new RouteError(step, detail);
}

// Profiles ---------------------------------------------------------------------

function profileRoute(profile, run, repositoryId) {
  need(typeof run === 'string' && RUN.test(run), 'route', 'run must match ^[a-z0-9][a-z0-9-]{0,62}$');
  if (profile === 'rehearsal') {
    return {
      profile, run, account: null,
      input: { bucket: 'theorem-build-io', prefix: `in/infra/${run}/` },
      output: { bucket: 'theorem-build-io', prefix: `out/infra/${run}/` },
    };
  }
  need(profile === 'private', 'route', 'profile must be private or rehearsal');
  need(Number.isSafeInteger(repositoryId) && repositoryId > 0, 'route', 'the private profile needs the repository ID');
  // One owner of the harness prefix: cluster-job.cjs (contract, Profiles).
  const { harnessPrefix } = require('./cluster-job.cjs');
  return {
    profile, run, account: 'codegraph-bases-acceptance',
    input: { bucket: 'theorem-codegraph-source', prefix: `acceptance/${run}/` },
    output: {
      bucket: 'theorem-codegraph-bases-test',
      prefix: harnessPrefix({ host: 'github.com', owner: 'theorem-labs', name: 'agent-infra', repositoryId, run }),
    },
  };
}

const inputObject = (route, podUid) => ({ bucket: route.input.bucket, object: `${route.input.prefix}${podUid}/inputs.p7m` });
const outputObject = (route, podUid) => ({ bucket: route.output.bucket, object: `${route.output.prefix}${podUid}/results.p7m` });
const gsUrl = ({ bucket, object }) => `gs://${bucket}/${object}`;
const sameObject = (a, b) => a.bucket === b.bucket && a.object === b.object;

function parseGs(url, step) {
  const match = /^gs:\/\/([^/]+)\/(\S+)$/.exec(url ?? '');
  need(match && BUCKET.test(match[1]), step, 'not a gs://<bucket>/<object> URL');
  return { bucket: match[1], object: match[2] };
}

// Private directory --------------------------------------------------------------

function within(child, parent) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function checkPrivateDir(dir) {
  need(typeof dir === 'string' && dir !== '', 'private-dir', 'give --private <dir>');
  let stat;
  try {
    stat = fs.lstatSync(dir);
  } catch {
    throw new RouteError('private-dir', 'the private dir does not exist');
  }
  need(stat.isDirectory(), 'private-dir', 'the private dir must be a directory, not a link or a file');
  need(stat.uid === process.getuid(), 'private-dir', 'the private dir must be owned by this user');
  need((stat.mode & 0o777) === 0o700, 'private-dir', 'the private dir must have mode 0700');
  const real = fs.realpathSync(dir);
  need(!within(real, fs.realpathSync(REPOSITORY_ROOT)), 'private-dir', 'the private dir must not be inside the repository tree');
  for (let current = real; ; current = path.dirname(current)) {
    need(!fs.existsSync(path.join(current, '.git')), 'private-dir', 'the private dir must not be inside a repository tree');
    if (current === path.dirname(current)) break;
  }
  return real;
}

// Crypto -------------------------------------------------------------------------

function quiet(command, args, step) {
  try {
    return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    throw new RouteError(step, `${command} ${args[0]} failed`);
  }
}

function keygen({ privateDir, run }) {
  const dir = checkPrivateDir(privateDir);
  need(typeof run === 'string' && RUN.test(run), 'keygen', 'run must match ^[a-z0-9][a-z0-9-]{0,62}$');
  const key = path.join(dir, 'collector.key');
  const cert = path.join(dir, 'collector.pem');
  need(!fs.existsSync(key) && !fs.existsSync(cert), 'keygen', 'a collector key already exists in the private dir');
  quiet('openssl', ['req', '-x509', '-newkey', 'rsa:3072', '-noenc', '-days', '2', '-subj', `/CN=collector-${run}`,
    '-keyout', key, '-out', cert], 'keygen');
  fs.chmodSync(key, 0o600);
  return { key, cert };
}

// DER: outer SEQUENCE whose length covers the whole file, then the OID.
function authEnveloped(file) {
  const size = fs.statSync(file).size;
  const header = Buffer.alloc(32);
  const fd = fs.openSync(file, 'r');
  let read;
  try {
    read = fs.readSync(fd, header, 0, header.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (read < 2 || header[0] !== 0x30) return false;
  let offset = 2;
  let length = header[1];
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count < 1 || count > 6 || read < 2 + count) return false;
    length = 0;
    for (let i = 0; i < count; i += 1) length = length * 256 + header[2 + i];
    offset += count;
  }
  if (offset + length !== size || read < offset + AUTH_ENVELOPED_OID.length) return false;
  return header.subarray(offset, offset + AUTH_ENVELOPED_OID.length).equals(AUTH_ENVELOPED_OID);
}

function encrypt(plain, cert, out, step) {
  quiet('openssl', ['cms', '-encrypt', '-binary', '-aes-256-gcm', '-outform', 'DER', '-in', plain, '-out', out, cert], step);
  need(authEnveloped(out), step, 'openssl did not produce AuthEnvelopedData');
}

function decrypt(envelope, cert, key, out, step) {
  need(authEnveloped(envelope), step, `${path.basename(envelope)} is not CMS AuthEnvelopedData`);
  const part = `${out}.part`;
  try {
    quiet('openssl', ['cms', '-decrypt', '-binary', '-inform', 'DER', '-in', envelope, '-recip', cert, '-inkey', key, '-out', part], step);
    fs.renameSync(part, out);
  } catch (error) {
    fs.rmSync(part, { force: true });
    throw error instanceof RouteError ? new RouteError(step, `authenticated decryption of ${path.basename(envelope)} failed`) : error;
  }
}

function certificateSubject(file, step) {
  const text = fs.readFileSync(file, 'utf8');
  need(!text.includes('PRIVATE KEY'), step, 'the certificate file holds a private key');
  const blocks = text.match(/-----BEGIN CERTIFICATE-----/g) ?? [];
  need(blocks.length === 1 && /^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\r?\n?$/.test(text),
    step, 'the certificate file must hold exactly one PEM certificate');
  return quiet('openssl', ['x509', '-in', file, '-noout', '-subject', '-nameopt', 'RFC2253'], step).trim();
}

// Files --------------------------------------------------------------------------

async function digestFile(file) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(file)) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { size, sha256: hash.digest('hex') };
}

function readJson(file, step) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new RouteError(step, `could not read ${path.basename(file)}`);
  }
}

function writeJson(file, value, flag = 'w') {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag });
}

// Tar members: [{ name, type, size, offset }] for GNU, ustar and v7 headers.
function tarEntries(file) {
  const fd = fs.openSync(file, 'r');
  const entries = [];
  try {
    const total = fs.fstatSync(fd).size;
    const header = Buffer.alloc(512);
    let position = 0;
    for (;;) {
      need(position + 512 <= total, 'tar', 'archive ends inside a header');
      fs.readSync(fd, header, 0, 512, position);
      if (header.every((byte) => byte === 0)) break;
      const field = (start, length) => {
        const raw = header.subarray(start, start + length);
        const end = raw.indexOf(0);
        return raw.subarray(0, end === -1 ? length : end).toString('latin1');
      };
      let size;
      if (header[124] & 0x80) {
        size = 0;
        for (let i = 125; i < 136; i += 1) size = size * 256 + header[i];
      } else {
        size = Number.parseInt(field(124, 12).trim() || '0', 8);
      }
      need(Number.isSafeInteger(size) && size >= 0, 'tar', 'member size unreadable');
      const sum = header.reduce((acc, byte, i) => acc + (i >= 148 && i < 156 ? 32 : byte), 0);
      need(sum === Number.parseInt(field(148, 8).trim(), 8), 'tar', 'header checksum mismatch');
      const magic = field(257, 6);
      const prefix = magic === 'ustar' ? field(345, 155) : '';
      const name = prefix ? `${prefix}/${field(0, 100)}` : field(0, 100);
      const type = String.fromCharCode(header[156] || 0x30);
      entries.push({ name, type, size, offset: position + 512 });
      position += 512 + Math.ceil(size / 512) * 512;
      need(position <= total, 'tar', 'archive ends inside a member');
    }
  } finally {
    fs.closeSync(fd);
  }
  return entries;
}

// Only top-level regular files with plain names, each once.
function checkMembers(entries, step) {
  const seen = new Set();
  for (const entry of entries) {
    need(entry.type === '0' && MEMBER.test(entry.name) && !seen.has(entry.name), step,
      'archive members must be top-level regular files with distinct plain names');
    seen.add(entry.name);
  }
  return seen;
}

// Cloud Storage JSON API ---------------------------------------------------------

function gcloudToken() {
  return quiet('gcloud', ['auth', 'print-access-token'], 'token').trim();
}

function createStorage({ baseUrl = STORAGE_URL, token = async () => gcloudToken() } = {}) {
  const base = baseUrl.replace(/\/+$/, '');
  const objectUrl = (bucket, object, query) => `${base}/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(object)}?${new URLSearchParams(query)}`;
  const authorization = async () => ({ Authorization: `Bearer ${await token()}` });
  async function failure(step, response, target) {
    await response.body?.cancel();
    return new RouteError(step, `HTTP ${response.status} for ${gsUrl(target)}`);
  }
  async function reason(response) {
    try {
      const body = await response.json();
      return (body?.error?.errors ?? []).map((e) => e?.reason);
    } catch {
      return [];
    }
  }
  return {
    // Create-only upload; returns the new generation. A lost reply (the request threw), a 5xx, or a 2xx whose body
    // is unreadable or does not name this exact object with a generation and the size sent (null, {}, another
    // object's metadata) leaves it unknown which generation, if any, holds the bytes: that error is `ambiguous`
    // (review 12, review finding 7), and stage reconciles it from the versions of the exact name.
    async upload(target, file) {
      const { size } = fs.statSync(file);
      const ambiguous = (detail) => Object.assign(new RouteError('upload', `${detail} for ${gsUrl(target)}`), { ambiguous: true });
      const headers = { ...await authorization(), 'Content-Type': 'application/octet-stream', 'Content-Length': String(size) };
      let response;
      try {
        response = await fetch(`${base}/upload/storage/v1/b/${encodeURIComponent(target.bucket)}/o?${new URLSearchParams({
          uploadType: 'media', name: target.object, ifGenerationMatch: '0',
        })}`, { method: 'POST', headers, body: Readable.toWeb(fs.createReadStream(file)), duplex: 'half' });
      } catch {
        throw ambiguous('the upload reply was lost');
      }
      if (response.status === 412) {
        await response.body?.cancel();
        throw new RouteError('upload', `${gsUrl(target)} already exists`);
      }
      if (response.status >= 500) {
        await response.body?.cancel();
        throw ambiguous(`HTTP ${response.status}`);
      }
      if (!response.ok) throw await failure('upload', response, target);
      let object;
      try {
        object = await response.json();
      } catch {
        throw ambiguous('the upload reply was unreadable');
      }
      const usable = object !== null && typeof object === 'object' && object.bucket === target.bucket && object.name === target.object
        && typeof object.generation === 'string' && GENERATION.test(object.generation) && Number(object.size) === size;
      if (!usable) throw ambiguous('the upload reply does not describe the created object');
      return { generation: object.generation, size };
    },
    // Review 12: every generation that one exact name holds (all versions), with its size.
    async versions(target) {
      const found = [];
      let pageToken;
      do {
        const query = { prefix: target.object, versions: 'true', fields: 'items(name,generation,size),nextPageToken', ...(pageToken ? { pageToken } : {}) };
        const response = await fetch(`${base}/storage/v1/b/${encodeURIComponent(target.bucket)}/o?${new URLSearchParams(query)}`, { headers: await authorization() });
        if (!response.ok) throw await failure('upload', response, target);
        const page = await response.json();
        for (const item of page.items ?? []) {
          if (item.name === target.object && GENERATION.test(item.generation ?? '')) found.push({ generation: item.generation, size: Number(item.size) });
        }
        pageToken = page.nextPageToken;
      } while (pageToken);
      return found;
    },
    // Review 12: the sha256 of one generation's bytes, read to at most `size` bytes; null for any other size.
    async digest(target, generation, size) {
      const response = await fetch(objectUrl(target.bucket, target.object, { generation, alt: 'media' }), { headers: await authorization() });
      if (!response.ok) throw await failure('upload', response, target);
      const hash = createHash('sha256');
      let read = 0;
      for await (const chunk of Readable.fromWeb(response.body)) {
        read += chunk.length;
        if (read > size) return null;
        hash.update(chunk);
      }
      return read === size ? hash.digest('hex') : null;
    },
    // Every object name under a prefix (all pages, every version: D10), for the canary check's object-names
    // source. On a versioned bucket a noncurrent version keeps its name; a listing without versions=true hides it.
    async list(bucket, prefix) {
      const names = [];
      let pageToken;
      do {
        const query = { prefix, versions: 'true', fields: 'items(name,generation),nextPageToken', ...(pageToken ? { pageToken } : {}) };
        const response = await fetch(`${base}/storage/v1/b/${encodeURIComponent(bucket)}/o?${new URLSearchParams(query)}`, { headers: await authorization() });
        if (!response.ok) throw await failure('list', response, { bucket, object: prefix });
        const page = await response.json();
        for (const item of page.items ?? []) names.push(item.name);
        pageToken = page.nextPageToken;
      } while (pageToken);
      return names;
    },
    // D10: `generation` selects the exact generation (without it the DELETE acts on the live version, and on a
    // versioned bucket only makes it noncurrent); ifGenerationMatch is the precondition on that generation.
    async remove(target, generation) {
      const response = await fetch(objectUrl(target.bucket, target.object, { generation, ifGenerationMatch: generation }), {
        method: 'DELETE', headers: await authorization(),
      });
      await response.body?.cancel();
      return response.status;
    },
    // Absence proof of one generation: only 404 with reason notFound is ABSENT;
    // 403 is UNKNOWN; any 2xx is PRESENT; anything else FAILED.
    async probe(target, generation) {
      const response = await fetch(objectUrl(target.bucket, target.object, { generation, alt: 'json' }), { headers: await authorization() });
      const http = response.status;
      if (http === 404) return { http, status: (await reason(response)).includes('notFound') ? 'ABSENT' : 'FAILED' };
      await response.body?.cancel();
      if (http === 403) return { http, status: 'UNKNOWN' };
      if (http >= 200 && http < 300) return { http, status: 'PRESENT' };
      return { http, status: 'FAILED' };
    },
  };
}

// stage --------------------------------------------------------------------------

// Review 12: after an ambiguous upload reply (lost, a 5xx, or a 2xx that names no usable generation), the staged
// generation is the one at the exact name whose bytes are the intent's (size, then sha256). Exactly one is accepted.
// None (nothing was committed, or other bytes are there) or more than one is a refusal; input-intent.json stays in the
// private dir.
async function reconcileUpload(storage, target, intent) {
  const matches = [];
  for (const version of await storage.versions(target)) {
    if (version.size === intent.size && await storage.digest(target, version.generation, intent.size) === intent.sha256) matches.push(version.generation);
  }
  need(matches.length === 1, 'upload', `the upload reply was ambiguous and ${matches.length} generations of ${gsUrl(target)} hold the staged ciphertext`);
  return matches[0];
}

async function stage({ privateDir, profile, run, repositoryId, podUid, podCert, files, canary, storage }) {
  const dir = checkPrivateDir(privateDir);
  const route = profileRoute(profile, run, repositoryId);
  need(typeof podUid === 'string' && UID.test(podUid), 'stage', 'the pod UID is not a Kubernetes UID');
  need(certificateSubject(podCert, 'stage') === `subject=CN=${podUid}`, 'stage', 'the pod certificate CN is not the pod UID');
  const recordFile = path.join(dir, 'input-record.json');
  need(!fs.existsSync(recordFile), 'stage', 'input-record.json already exists in the private dir');
  const intentFile = path.join(dir, 'input-intent.json');
  need(!fs.existsSync(intentFile), 'stage', 'input-intent.json already exists in the private dir');
  const members = new Map([['canary.txt', canary]]);
  for (const file of files) {
    const name = path.basename(file);
    need(MEMBER.test(name) && name !== 'manifest.json' && !members.has(name), 'stage',
      'input names must be distinct plain file names other than manifest.json and canary.txt');
    members.set(name, file);
  }
  const work = fs.mkdtempSync(path.join(dir, 'stage-'));
  try {
    const manifest = { route: ROUTE, run, podUid, files: {} };
    for (const [name, file] of members) {
      if (!fs.statSync(file).isFile()) {
        // Review finding 4 (round-one review 6): the refusal reaches stderr and run.json, so it is a fixed code; the
        // caller's basename is kept only in the private dir.
        writeJson(path.join(dir, 'stage-refusal.json'), { refusal: 'input-not-file', input: name });
        throw new RouteError('stage', 'an input is not a regular file (input-not-file)');
      }
      fs.symlinkSync(path.resolve(file), path.join(work, name));
      const { size, sha256 } = await digestFile(file);
      manifest.files[name] = { size, sha256 };
    }
    fs.writeFileSync(path.join(work, 'manifest.json'), `${JSON.stringify(manifest)}\n`, { mode: 0o600 });
    const tar = path.join(work, 'inputs.tar');
    quiet('tar', ['--create', '--file', tar, '--dereference', '--format=ustar', '--owner=0', '--group=0', '--numeric-owner',
      '--mode=u=rw,go=', '--directory', work, '--', 'manifest.json', ...members.keys()], 'stage');
    const entries = tarEntries(tar);
    const names = checkMembers(entries, 'stage');
    need(names.size === members.size + 1 && entries.every((e) => e.name === 'manifest.json' || manifest.files[e.name]?.size === e.size),
      'stage', 'inputs.tar does not hold exactly the manifest and its files');
    const plain = await digestFile(tar);
    const envelope = path.join(dir, 'inputs.p7m');
    need(!fs.existsSync(envelope), 'stage', 'inputs.p7m already exists in the private dir');
    encrypt(tar, podCert, envelope, 'stage-encrypt');
    fs.rmSync(tar);
    const cipher = await digestFile(envelope);
    const target = inputObject(route, podUid);
    // Review 12: the intent is on disk before the create is sent, so a lost reply is reconciled against it.
    const intent = { object: target.object, size: cipher.size, sha256: cipher.sha256, plainSha256: plain.sha256 };
    writeJson(intentFile, intent, 'wx');
    let generation;
    try {
      ({ generation } = await storage.upload(target, envelope));
    } catch (error) {
      if (!error?.ambiguous) throw error;
      generation = await reconcileUpload(storage, target, intent);
    }
    const record = { object: target.object, generation, size: cipher.size, sha256: cipher.sha256, plainSha256: plain.sha256 };
    writeJson(recordFile, record, 'wx');
    return record;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

// collect ------------------------------------------------------------------------

const COLLECT_PORT = 18755;

// RESULT_OBJECT <bucket> <object> <generation> <size> <sha256> (contract, Pod side 7).
function parseResultLine(line) {
  const match = /^RESULT_OBJECT (\S+) (\S+) ([1-9][0-9]{0,19}) ([0-9]{1,15}) ([0-9a-f]{64})$/.exec(line ?? '');
  need(match && BUCKET.test(match[1]), 'collect', 'the RESULT_OBJECT line is malformed');
  return { bucket: match[1], object: match[2], generation: match[3], size: Number(match[4]), sha256: match[5] };
}

const logLines = (text) => text.split('\n').map((line) => line.replace(/\r$/, ''));

function extract(tar, destination, step) {
  const entries = tarEntries(tar);
  checkMembers(entries, step);
  fs.mkdirSync(destination, { mode: 0o700 });
  const source = fs.openSync(tar, 'r');
  const buffer = Buffer.alloc(1 << 20);
  try {
    for (const entry of entries) {
      const target = fs.openSync(path.join(destination, entry.name), 'wx', 0o600);
      try {
        for (let done = 0; done < entry.size;) {
          const read = fs.readSync(source, buffer, 0, Math.min(buffer.length, entry.size - done), entry.offset + done);
          need(read > 0, step, 'archive ends inside a member');
          fs.writeSync(target, buffer, 0, read);
          done += read;
        }
      } finally {
        fs.closeSync(target);
      }
    }
  } finally {
    fs.closeSync(source);
  }
  return entries;
}

async function saveBody(response, file) {
  const hash = createHash('sha256');
  let size = 0;
  const source = Readable.fromWeb(response.body);
  source.on('data', (chunk) => {
    hash.update(chunk);
    size += chunk.length;
  });
  await pipeline(source, fs.createWriteStream(file, { flags: 'wx', mode: 0o600 }));
  return { size, sha256: hash.digest('hex') };
}

// `kubectl port-forward pod/<pod> :<port> --address 127.0.0.1`; resolves { url, stop }.
function portForward({ context, pod, port }) {
  const { spawn } = require('node:child_process');
  return new Promise((resolve, reject) => {
    const child = spawn('kubectl', ['--context', context, '-n', 'builds', 'port-forward', `pod/${pod}`, `:${port}`,
      '--address', '127.0.0.1', '--pod-running-timeout=30s'], { stdio: ['ignore', 'pipe', 'ignore'] });
    const listening = new RegExp(`Forwarding from 127\\.0\\.0\\.1:([0-9]+) -> ${port}\\b`);
    let text = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new RouteError('collect', 'kubectl port-forward did not report a loopback listener'));
    }, 30_000);
    child.stdout.on('data', (chunk) => {
      text += chunk;
      const match = listening.exec(text);
      if (match) {
        clearTimeout(timer);
        resolve({ url: `http://127.0.0.1:${match[1]}`, stop: () => child.kill() });
      }
    });
    child.on('error', () => reject(new RouteError('collect', 'kubectl port-forward could not start')));
    child.on('exit', () => {
      clearTimeout(timer);
      reject(new RouteError('collect', 'kubectl port-forward ended'));
    });
  });
}

function notServing(reason) {
  const error = new RouteError('collect', `the collect pod is not serving yet: ${reason}`);
  error.notReady = true;
  return error;
}

// The archive members of each mode (contract, Pod side 6; cluster-job.cjs route_package): receipt.json, route.log
// and observations.tgz always, phase-snapshots.tgz exactly in the modes that make phase snapshots (graph and
// c-r2), and run.log when the harness ran.
function outputMembers(mode) {
  const required = ['receipt.json', 'route.log', 'observations.tgz', ...(mode === 'graph' || mode === 'c-r2' ? ['phase-snapshots.tgz'] : [])];
  return { required, optional: ['run.log'] };
}

// Reads the pod's output ciphertext through the collect pod, authenticates it with
// the collector key, checks the receipt, and only then has the collect pod delete
// that generation and prove 404 notFound. A refusal (the collect pod's REFUSED line
// or a failed check here) still has that generation deleted (D2) and is a fixed code.
async function collect({
  privateDir, profile, run, repositoryId, expected, resultLine, collectJob, exec = defaultExec, contexts,
  forward = portForward, port = COLLECT_PORT, pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  onPod = () => {}, validated,
}) {
  const dir = checkPrivateDir(privateDir);
  const route = profileRoute(profile, run, repositoryId);
  const { head, target, mode, pod, podUid } = expected;
  need(UID.test(podUid ?? ''), 'collect', 'the pod UID is not a Kubernetes UID');
  const record = readJson(path.join(dir, 'input-record.json'), 'collect');
  need(record.object === inputObject(route, podUid).object, 'collect', 'input-record.json belongs to another pod or run');
  const result = parseResultLine(resultLine);
  need(sameObject(result, outputObject(route, podUid)), 'collect', 'RESULT_OBJECT does not name this pod\'s output object');
  const envelope = path.join(dir, 'results.p7m');
  const tar = path.join(dir, 'results.tar');
  const unverified = path.join(dir, 'results.unverified');
  const results = path.join(dir, 'results');
  for (const file of [envelope, tar, unverified, results]) {
    need(!fs.existsSync(file), 'collect', `${path.basename(file)} already exists in the private dir`);
  }

  const found = findWorkerPod({ job: collectJob, exec, contexts, step: 'collect', validated });
  if (!found.ready) throw notServing(found.reason);
  // D9: run starts the collect pod's log stream from the moment the pod is found.
  onPod(found);
  const podRead = kubectl(exec, found.context, ['get', 'pod', found.pod, '-o', 'json']);
  let podObject = null;
  try {
    podObject = podRead.status === 0 ? JSON.parse(podRead.stdout) : null;
  } catch {
    podObject = null;
  }
  if (podObject === null) throw notServing('the pod cannot be read');
  need(podObject.metadata?.uid === found.podUid, 'collect', 'the collect pod changed while it was read');
  if (!(podObject.status?.conditions ?? []).some((c) => c.type === 'Ready' && c.status === 'True')) throw notServing('the pod is not Ready');
  const logOf = () => {
    const answer = kubectl(exec, found.context, ['logs', found.pod, '-c', 'build']);
    return answer.status === 0 ? logLines(answer.stdout) : null;
  };
  const log = logOf();
  if (log === null) throw notServing('its log cannot be read');
  // Review 8 (D2): the readiness line is SERVING, or REFUSED when the collect pod found the pinned generation's
  // size or sha256 unlike RESULT_OBJECT; it then serves no byte but still deletes that generation when asked.
  const ready = log.filter((line) => line.startsWith('SERVING ') || line.startsWith('REFUSED '));
  if (ready.length === 0) throw notServing('no SERVING or REFUSED line');
  need(ready.length === 1, 'collect', `the collect pod printed ${ready.length} SERVING or REFUSED lines`);
  const pinnedLine = `${result.bucket} ${result.object} ${result.generation} ${result.sha256}`;
  const podRefusal = ['size', 'sha256'].find((reason) => ready[0] === `REFUSED ${pinnedLine} ${reason}`) ?? null;
  need(ready[0] === `SERVING ${pinnedLine}` || podRefusal !== null, 'collect',
    'the SERVING or REFUSED line differs from RESULT_OBJECT (object, generation or sha256)');

  const tunnel = await forward({ context: found.context, pod: found.pod, port });
  try {
    const pinned = { object: record.object, generation: record.generation, sha256: record.sha256, plainSha256: record.plainSha256 };
    // The authenticated readback. D2: a refusal here (digest, OID, decrypt or receipt) keeps no plaintext and
    // still has the collect pod delete that generation and prove 404; the run fails on the refusal.
    // Review 6: the refusal is the fixed code of the check that failed, never an error text or a member name.
    let read = null;
    let receipt = null;
    let refusal = podRefusal === null ? null : `collect-pod-${podRefusal}`;
    if (refusal === null) {
      const response = await fetch(`${tunnel.url}/results.p7m`);
      // No bytes read: no readback happened, so nothing is deleted.
      need(response.ok, 'collect', `the collect pod answered HTTP ${response.status} for results.p7m`);
      let check = 'sha256';
      try {
        read = await saveBody(response, envelope);
        need(read.size === result.size && read.sha256 === result.sha256, 'collect',
          'the sha256 of the served ciphertext differs from RESULT_OBJECT and the SERVING line');
        check = 'envelope';
        need(authEnveloped(envelope), 'collect', 'results.p7m is not CMS AuthEnvelopedData');
        check = 'decrypt';
        decrypt(envelope, path.join(dir, 'collector.pem'), path.join(dir, 'collector.key'), tar, 'collect-decrypt');
        check = 'archive';
        const names = extract(tar, unverified, 'collect').map((entry) => entry.name);
        check = 'members';
        const { required, optional } = outputMembers(mode);
        need(required.every((name) => names.includes(name)) && names.every((name) => required.includes(name) || optional.includes(name)),
          'collect', 'the archive members are not the fixed member set of this mode');
        check = 'receipt-unreadable';
        receipt = readJson(path.join(unverified, 'receipt.json'), 'collect');
        need(receipt !== null && typeof receipt === 'object' && !Array.isArray(receipt), 'collect', 'receipt.json is not an object');
        check = 'receipt-identity';
        const identity = { route: ROUTE, run, head, target, mode, pod, podUid };
        for (const [key, value] of Object.entries(identity)) {
          need(receipt[key] === value, 'collect', `receipt.json names another ${key}`);
        }
        check = 'receipt-input';
        const input = receipt.input;
        need(input !== null && typeof input === 'object' && Object.keys(input).length === 4
          && Object.keys(pinned).every((key) => Object.hasOwn(input, key) && input[key] === pinned[key]), 'collect',
        'receipt.json input differs from the staged input record');
        check = 'receipt-exit';
        need(Number.isInteger(receipt.harnessExit), 'collect', 'receipt.json harnessExit is not an integer');
        check = 'receipt-step';
        need(receipt.failedStep === null || STEPS.includes(receipt.failedStep), 'collect', 'receipt.json failedStep is not a pod step');
        check = 'receipt-files';
        const files = receipt.files;
        const members = names.filter((name) => name !== 'receipt.json');
        need(files !== null && typeof files === 'object' && Object.keys(files).length === members.length, 'collect',
          'receipt.json files differ from the archive members');
        for (const name of members) {
          const digest = await digestFile(path.join(unverified, name));
          need(Object.hasOwn(files, name) && files[name]?.size === digest.size && files[name]?.sha256 === digest.sha256, 'collect',
            'receipt.json files differ from an archive member');
        }
        fs.renameSync(unverified, results);
      } catch (error) {
        if (!(error instanceof RouteError)) throw error;
        refusal = check;
        fs.rmSync(tar, { force: true });
        fs.rmSync(unverified, { recursive: true, force: true });
      }
    }

    // After the readback (authenticated or refused): delete that generation and prove 404.
    let reply = {};
    try {
      const answer = await fetch(`${tunnel.url}/delete`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ object: result.object, generation: result.generation, sha256: result.sha256 }),
      });
      reply = await answer.json();
    } catch {
      reply = {};
    }
    const proven = reply?.status === 404 && reply?.reason === 'notFound';
    const deletedLine = `DELETED ${result.object} ${result.generation} 404`;
    let line = false;
    for (let attempt = 0; proven && !line && attempt < 20; attempt += 1) {
      line = (logOf() ?? []).includes(deletedLine);
      if (!line) await pause(500);
    }
    let status = 'FAILED';
    if (proven && line) status = 'ABSENT';
    else if (reply?.status === 403) status = 'UNKNOWN';
    else if (reply?.status >= 200 && reply?.status < 300) status = 'PRESENT';
    const accepted = refusal === null;
    return {
      pod, podUid, run, head, target, mode, readback: accepted ? 'OK' : 'REFUSED', refusal,
      sha256: read?.sha256 ?? null, size: read?.size ?? null,
      result: { object: gsUrl(result), generation: result.generation, size: result.size, sha256: result.sha256 },
      collectPod: found.pod, collectPodUid: found.podUid, context: found.context,
      input: pinned, harnessExit: accepted ? receipt.harnessExit : null, failedStep: accepted ? receipt.failedStep : null,
      output: {
        object: gsUrl(result), generation: result.generation, status,
        http: Number.isInteger(reply?.status) ? reply.status : null, reason: typeof reply?.reason === 'string' ? reply.reason : null, line,
        // The collect pod's own DELETE status (204 when storage removed the generation), beside the GET proof.
        delete: Number.isInteger(reply?.delete) ? reply.delete : null,
      },
    };
  } finally {
    try {
      const stopped = await fetch(`${tunnel.url}/stop`);
      await stopped.body?.cancel();
    } catch {
      // The pod also ends after its idle limit.
    }
    tunnel.stop();
  }
}

// delete -------------------------------------------------------------------------

// Deletes each { bucket, object, generation } under ifGenerationMatch, then proves
// absence of that generation: ABSENT only on 404 notFound; 403 is UNKNOWN.
async function deleteObjects({ objects, storage }) {
  const cleanup = [];
  for (const target of objects) {
    need(BUCKET.test(target.bucket) && typeof target.object === 'string' && GENERATION.test(target.generation ?? ''),
      'delete', 'each object needs a bucket, a name and a generation');
    const entry = { object: gsUrl(target), generation: target.generation, delete: null, http: null, status: 'FAILED' };
    try {
      entry.delete = await storage.remove(target, target.generation);
      Object.assign(entry, await storage.probe(target, target.generation));
    } catch {
      // Network or token failure: the entry stays FAILED and the next object is still tried.
    }
    cleanup.push(entry);
  }
  return cleanup;
}

// gs://<bucket>/<object>#<generation> that names this run's input or output ciphertext.
function routeTarget(route, reference, step) {
  const match = /^(gs:\/\/\S+)#([1-9][0-9]{0,19})$/.exec(reference ?? '');
  need(match, step, 'objects are gs://<bucket>/<object>#<generation>');
  const target = { ...parseGs(match[1], step), generation: match[2] };
  const uid = target.object.split('/').at(-2) ?? '';
  need(UID.test(uid) && [inputObject, outputObject].some((of) => sameObject(target, of(route, uid))), step,
    `${match[1]} is not an input or output ciphertext of run ${route.run}`);
  return target;
}

// The GitHub repository ID of the private target (contract, Profiles); never hard-coded.
function privateRepositoryId(exec = defaultExec) {
  const answer = exec('gh', ['api', '--hostname', 'github.com', 'repos/theorem-labs/agent-infra', '--jq', '{id,full_name,private}']);
  need(answer.status === 0, 'repository', 'could not read the GitHub metadata of theorem-labs/agent-infra');
  let metadata;
  try {
    metadata = JSON.parse(answer.stdout);
  } catch {
    metadata = null;
  }
  need(metadata?.full_name === 'theorem-labs/agent-infra' && metadata.private === true && Number.isSafeInteger(metadata.id)
    && metadata.id > 0, 'repository', 'GitHub did not confirm the private repository theorem-labs/agent-infra with an ID');
  return metadata.id;
}

function defaultExec(command, args, { input } = {}) {
  const { spawnSync } = require('node:child_process');
  const result = spawnSync(command, args, { input: input ?? '', encoding: 'utf8', maxBuffer: 1 << 30 });
  if (result.error) return { status: 127, stdout: '', stderr: result.error.code ?? 'spawn error' };
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

// pod-cert -------------------------------------------------------------------------

const MANAGER = 'theorem-multikueue';
const WORKERS = ['theorem-us-central1', 'dispatch'];

function kubectl(exec, context, args) {
  return exec('kubectl', ['--context', context, '-n', 'builds', ...args]);
}

function kubeJson(exec, context, args) {
  const answer = kubectl(exec, context, [...args, '-o', 'json']);
  if (answer.status !== 0) return { error: /\(NotFound\)/.test(answer.stderr ?? '') ? 'NotFound' : 'failed' };
  try {
    return { value: JSON.parse(answer.stdout) };
  } catch {
    return { error: 'unreadable' };
  }
}

// The worker contexts: the two named ones plus every context kubectl lists.
function workerContexts(exec) {
  const listed = exec('kubectl', ['config', 'get-contexts', '-o', 'name']);
  const names = listed.status === 0 ? listed.stdout.split('\n').map((name) => name.trim()).filter(Boolean) : [];
  return [...new Set([...WORKERS, ...names])];
}

function buildContainer(podSpec) {
  const build = (podSpec?.containers ?? []).filter((container) => container.name === 'build');
  if (build.length !== 1) return null;
  const [{ image, command, args }] = build;
  return JSON.stringify({ image, command, args });
}

// Discovery's checks of one object of the manager Job's name, given the manager Job's build container (desired): a worker Job
// is the route Job's when MultiKueue dispatched it from the manager cluster and it runs that build container; a pod is the
// worker Job's (workerUid) when that Job is its one controller, by name and UID, and its labels name that Job, and the pod is
// in builds with a UID and runs that build container. Each returns null, or the words of the check that refused it.
function workerRefusal(worker, desired) {
  if (worker.metadata?.labels?.['kueue.x-k8s.io/multikueue-origin'] !== MANAGER) return `was not dispatched by MultiKueue from ${MANAGER}`;
  if (buildContainer(worker.spec?.template?.spec) !== desired) return 'runs another build container';
  return null;
}

function podRefusal(pod, jobName, workerUid, desired) {
  const labels = pod.metadata?.labels ?? {};
  const controllers = (pod.metadata?.ownerReferences ?? []).filter((owner) => owner.controller === true);
  if (!((labels['batch.kubernetes.io/controller-uid'] ?? labels['controller-uid']) === workerUid
    && (labels['controller-uid'] ?? workerUid) === workerUid
    && controllers.length === 1 && controllers[0].kind === 'Job' && controllers[0].name === jobName
    && controllers[0].uid === workerUid)) return 'belongs to another Job';
  if (!(pod.metadata.namespace === 'builds' && UID.test(pod.metadata.uid ?? '') && buildContainer(pod.spec) === desired)) return 'runs another build container';
  return null;
}

// The one pod that runs the manager Job's worker copy. Returns { ready: false } while
// MultiKueue has not dispatched it or the pod does not exist yet; throws on anything
// ambiguous or foreign. Review 5 (C, D4): each worker Job UID and pod UID it validated
// for the manager Job goes into the caller's `validated`, on any poll, also one that then
// finds no pod or refuses; MultiKueue may replace them before a later poll, and run reads
// the ends of them all (roleEnds). A Job or pod it did not validate never goes in.
function findWorkerPod({ job, exec, contexts = workerContexts(exec), step = 'pod-cert', validated = { workers: new Set(), pods: new Set() } }) {
  need(typeof job?.name === 'string' && /^[a-z0-9][a-z0-9.-]{0,62}$/.test(job.name) && UID.test(job.uid ?? ''), step,
    'give the manager Job name and UID');
  const manager = kubeJson(exec, MANAGER, ['get', 'job', job.name]);
  need(manager.value?.metadata?.uid === job.uid, step, `the manager Job ${job.name} could not be read or has another UID`);
  const desired = buildContainer(manager.value.spec?.template?.spec);
  need(desired, step, `the manager Job ${job.name} has no single build container`);
  const workers = new Map();
  const unreachable = [];
  for (const context of contexts) {
    const found = kubeJson(exec, context, ['get', 'job', job.name]);
    if (found.error === 'NotFound') continue;
    if (found.error) {
      need(!WORKERS.includes(context), step, `could not read Jobs through context ${context}`);
      unreachable.push(context);
      continue;
    }
    const worker = found.value;
    if (worker.metadata?.uid === job.uid) continue; // the manager Job itself, through an alias context
    const refusal = workerRefusal(worker, desired);
    need(refusal === null, step, `Job ${job.name} in context ${context} ${refusal}`);
    validated.workers.add(worker.metadata.uid);
    const entry = workers.get(worker.metadata.uid) ?? { worker, contexts: [] };
    entry.contexts.push(context);
    workers.set(worker.metadata.uid, entry);
  }
  if (workers.size === 0) return { ready: false, reason: 'no worker Job yet', unreachable };
  need(workers.size === 1, step, `${workers.size} worker Jobs are named ${job.name}`);
  const [{ worker, contexts: seen }] = workers.values();
  const workerUid = worker.metadata.uid;
  const pods = new Map();
  for (const context of seen) {
    const list = kubeJson(exec, context, ['get', 'pods', '-l', `job-name=${job.name}`]);
    need(!list.error, step, `could not list the pods of ${job.name} through context ${context}`);
    for (const pod of list.value.items ?? []) {
      const refusal = podRefusal(pod, job.name, workerUid, desired);
      need(refusal === null, step, `pod ${pod.metadata?.name} ${refusal}`);
      validated.pods.add(pod.metadata.uid);
      if (!pods.has(pod.metadata.uid)) pods.set(pod.metadata.uid, { pod, context });
    }
  }
  if (pods.size === 0) return { ready: false, reason: 'no pod yet', unreachable };
  need(pods.size === 1, step, `${pods.size} pods belong to Job ${job.name}`);
  const [{ pod, context }] = pods.values();
  return { ready: true, context, workerJobUid: workerUid, pod: pod.metadata.name, podUid: pod.metadata.uid, unreachable };
}

// Review 7 M2 (D4): every worker Job and pod of a route Job that discovery's checks accept, through the contexts discovery
// reads, however many there are, once run has found the pod it watches. manager is the manager Job as a read run just made
// through the manager context showed it (that read is that context's), and each UID goes into `validated`, as discovery's
// do. An object a check refuses is not the route Job's and stays out. Returns false when it could not list the route Job's
// pods: the manager Job shows no single build container, a read through a worker context discovery must read (WORKERS)
// failed, or a pod list failed. A context discovery may not reach (not in WORKERS) is passed over, as discovery does.
function routePods({ job, manager, exec, validated }) {
  const desired = buildContainer(manager?.spec?.template?.spec);
  if (!desired) return false;
  let listed = true;
  for (const context of workerContexts(exec).filter((name) => name !== MANAGER_CONTEXT)) {
    const found = kubeJson(exec, context, ['get', 'job', job.name]);
    if (found.error === 'NotFound') continue;
    if (found.error) {
      if (WORKERS.includes(context)) listed = false;
      continue;
    }
    const worker = found.value;
    if (workerRefusal(worker, desired) !== null) continue; // also the manager Job itself, through an alias context
    validated.workers.add(worker.metadata.uid);
    const list = kubeJson(exec, context, ['get', 'pods', '-l', `job-name=${job.name}`]);
    if (list.error) {
      listed = false;
      continue;
    }
    for (const pod of list.value.items ?? []) {
      if (podRefusal(pod, job.name, worker.metadata.uid, desired) === null) validated.pods.add(pod.metadata.uid);
    }
  }
  return listed;
}

// Reads the pod's one INPUT_CERT line and writes its certificate to certFile when
// the line names the pod and the certificate's CN is the pod UID.
function podCert({ job, exec = defaultExec, contexts, certFile, validated }) {
  const found = findWorkerPod({ job, exec, contexts, validated });
  if (!found.ready) return found;
  const log = kubectl(exec, found.context, ['logs', found.pod, '-c', 'build']);
  if (log.status !== 0) return { ready: false, reason: 'the pod log cannot be read yet', unreachable: found.unreachable };
  const lines = log.stdout.split('\n').map((line) => line.replace(/\r$/, '')).filter((line) => line.startsWith('INPUT_CERT '));
  if (lines.length === 0) return { ready: false, reason: 'no INPUT_CERT line yet', unreachable: found.unreachable };
  need(lines.length === 1, 'pod-cert', `the pod log has ${lines.length} INPUT_CERT lines`);
  const fields = lines[0].split(' ');
  need(fields.length === 4 && fields[1] === found.pod && fields[2] === found.podUid, 'pod-cert', 'the INPUT_CERT line names another pod');
  need(/^[A-Za-z0-9+/]+={0,2}$/.test(fields[3]), 'pod-cert', 'the INPUT_CERT certificate is not one-line base64');
  const pem = Buffer.from(fields[3], 'base64');
  need(pem.toString('base64') === fields[3], 'pod-cert', 'the INPUT_CERT certificate is not canonical base64');
  fs.writeFileSync(certFile, pem, { flag: 'wx', mode: 0o644 });
  try {
    need(certificateSubject(certFile, 'pod-cert') === `subject=CN=${found.podUid}`, 'pod-cert', 'the certificate CN is not the pod UID');
    const again = kubeJson(exec, found.context, ['get', 'pod', found.pod]);
    need(again.value?.metadata?.uid === found.podUid, 'pod-cert', `pod ${found.pod} changed while its log was read`);
  } catch (error) {
    fs.rmSync(certFile, { force: true });
    throw error;
  }
  return {
    ready: true, job: job.name, jobUid: job.uid, context: found.context, workerJobUid: found.workerJobUid,
    pod: found.pod, podUid: found.podUid, certSha256: createHash('sha256').update(pem).digest('hex'), unreachable: found.unreachable,
  };
}

// collect-job --------------------------------------------------------------------

const COLLECT_DEADLINE = 3600;
const COLLECT_IDLE = 1800;
const SAFE_OBJECT = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,1023}$/;
const shellQuote = (text) => `'${text.replace(/'/g, "'\\''")}'`;

function scriptPlace(storageUrl, scratch, step) {
  need(storageUrl === STORAGE_URL || /^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/.test(storageUrl), step, 'the storage URL must be the Cloud Storage service');
  need(/^\/[A-Za-z0-9._/-]+$/.test(scratch), step, 'the scratch path must be absolute and plain');
}

// The template's shape is the one cluster-job.cjs takes: a Job in builds with the
// session label and one build container running /bin/bash -c.
function routeJob(template, route, role, script) {
  const job = structuredClone(template);
  need(job?.kind === 'Job' && job.metadata?.namespace === 'builds', `${role}-job`, 'the template must be a Job in namespace builds');
  need(/^[a-f0-9-]{36}$/.test(job.metadata.labels?.['theorem.dev/omp-session'] ?? ''), `${role}-job`, 'the template needs the theorem.dev/omp-session label');
  const pod = job.spec?.template;
  const containers = pod?.spec?.containers ?? [];
  need(containers.length === 1 && containers[0].name === 'build' && JSON.stringify(containers[0].command) === '["/bin/bash","-c"]',
    `${role}-job`, 'the template must have one build container running /bin/bash -c');
  if (route.account) {
    delete pod.spec.serviceAccount;
    pod.spec.serviceAccountName = route.account;
  }
  pod.spec.automountServiceAccountToken = false;
  delete job.metadata.name;
  job.metadata.generateName = `infra-6812-t2b-${role}-`;
  job.spec.backoffLimit = 0;
  job.spec.activeDeadlineSeconds = COLLECT_DEADLINE;
  pod.spec.activeDeadlineSeconds = COLLECT_DEADLINE;
  for (const meta of [job.metadata, pod.metadata ??= {}]) {
    meta.labels = { ...meta.labels, 'theorem.dev/private-route': route.profile, 'theorem.dev/route-step': role };
    meta.annotations = { ...meta.annotations, 'theorem.dev/omp-session-title': `CodeGraph t2b private route ${role}` };
  }
  containers[0].args = [script];
  return job;
}

// The collect pod's server (python3 -B). It holds only ciphertext. stdout carries
// only SERVING, REFUSED, DELETED, COLLECT_FAILED <step> and the end marker COLLECT_EXIT <n>;
// the request log is off.
const COLLECT_SERVER = String.raw`
import hashlib
import os
import shutil
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer

C = CONFIG
FILE = os.path.join(C['work'], 'results.p7m')
TARGET = C['api'] + '/storage/v1/b/' + urllib.parse.quote(C['bucket'], safe='') + '/o/' + urllib.parse.quote(C['object'], safe='')


def say(line):
    sys.stdout.write(line + '\n')
    sys.stdout.flush()


# D9: the end marker on every exit path (an exit, an uncaught exception, SIGTERM), so a
# log stream that holds it holds the whole log; a stream without it is UNKNOWN.
def leave(code):
    say('COLLECT_EXIT %d' % code)
    sys.exit(code)


sys.excepthook = lambda kind, value, trace: say('COLLECT_EXIT 1')
signal.signal(signal.SIGTERM, lambda signum, frame: leave(143))


def fail(step):
    say('COLLECT_FAILED ' + step)
    leave(1)


def storage(method, query):
    token = subprocess.run(['gcloud', 'auth', 'print-access-token'], capture_output=True, check=True,
                           timeout=120).stdout.decode().strip()
    request = urllib.request.Request(TARGET + '?' + urllib.parse.urlencode(query), method=method,
                                     headers={'Authorization': 'Bearer ' + token})
    try:
        return urllib.request.urlopen(request, timeout=300)
    except urllib.error.HTTPError as error:
        return error


def read_json(response):
    try:
        value = json.loads(response.read(1 << 20) or b'{}')
    except ValueError:
        return {}
    return value if isinstance(value, dict) else {}


os.makedirs(C['work'], mode=0o700, exist_ok=True)
try:
    with storage('GET', {'generation': C['generation']}) as response:
        meta = read_json(response) if response.status == 200 else {}
except Exception:
    fail('metadata')
if (meta.get('bucket'), meta.get('name'), meta.get('generation')) != (C['bucket'], C['object'], C['generation']):
    fail('metadata')
# Review 8 (D2): the pinned generation is there but its size or sha256 is not RESULT_OBJECT's. Refuse it with a
# fixed reason, serve no byte of it, and still delete that exact generation when the session asks.
refused = None
if meta.get('size') != str(C['size']):
    refused = 'size'
else:
    digest = hashlib.sha256()
    size = 0
    try:
        with storage('GET', {'generation': C['generation'], 'alt': 'media'}) as response, open(FILE, 'xb') as out:
            if response.status != 200:
                raise OSError('download')
            while True:
                chunk = response.read(1 << 20)
                if not chunk:
                    break
                digest.update(chunk)
                size += len(chunk)
                out.write(chunk)
    except Exception:
        fail('download')
    if size != C['size'] or digest.hexdigest() != C['sha256']:
        os.remove(FILE)
        refused = 'size' if size != C['size'] else 'sha256'

state = {'stopped': False, 'deleted': False, 'last': time.monotonic()}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def answer(self, code, value):
        body = json.dumps(value).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        state['last'] = time.monotonic()
        if self.path == '/results.p7m' and refused:
            self.answer(410, {})
        elif self.path == '/results.p7m' and not state['deleted']:
            self.send_response(200)
            self.send_header('Content-Type', 'application/octet-stream')
            self.send_header('Content-Length', str(C['size']))
            self.end_headers()
            with open(FILE, 'rb') as source:
                shutil.copyfileobj(source, self.wfile)
        elif self.path == '/stop':
            state['stopped'] = True
            self.answer(200, {})
        else:
            self.answer(404, {})

    def do_POST(self):
        state['last'] = time.monotonic()
        if self.path != '/delete':
            return self.answer(404, {})
        try:
            asked = json.loads(self.rfile.read(min(int(self.headers.get('Content-Length', '0')), 4096)))
        except ValueError:
            return self.answer(400, {'status': None, 'reason': 'bad-request'})
        if asked != {'object': C['object'], 'generation': C['generation'], 'sha256': C['sha256']}:
            return self.answer(409, {'status': None, 'reason': 'not-the-served-object'})
        try:
            # D10: generation selects that generation; ifGenerationMatch is its precondition.
            with storage('DELETE', {'generation': C['generation'], 'ifGenerationMatch': C['generation']}) as response:
                deleted = response.status
            with storage('GET', {'generation': C['generation'], 'alt': 'json'}) as response:
                status = response.status
                body = read_json(response)
        except Exception:
            return self.answer(502, {'status': None, 'reason': 'storage-unreachable'})
        error = body.get('error')
        rows = error.get('errors') if isinstance(error, dict) else None
        reasons = [row.get('reason') for row in rows if isinstance(row, dict)] if isinstance(rows, list) else []
        reason = 'notFound' if 'notFound' in reasons else (reasons[0] if reasons else None)
        if status == 404 and reason == 'notFound':
            state['deleted'] = True
            if os.path.exists(FILE):
                os.remove(FILE)
            shown = '404'
        else:
            shown = '404-unproven' if status == 404 else str(status)
        say('DELETED %s %s %s' % (C['object'], C['generation'], shown))
        self.answer(200, {'status': status, 'reason': reason, 'delete': deleted})


server = HTTPServer(('127.0.0.1', C['port']), Handler)
server.timeout = 5
# Port 0 is for tests only (a Job always has its fixed port): the kernel picked a free port at this bind, so no other
# socket can take it between a probe and the bind; the test reads it from <work>/port.
if C['port'] == 0:
    with open(os.path.join(C['work'], 'port'), 'x') as out:
        out.write('%d\n' % server.server_address[1])
pinned = '%s %s %s %s' % (C['bucket'], C['object'], C['generation'], C['sha256'])
say('REFUSED %s %s' % (pinned, refused) if refused else 'SERVING ' + pinned)
while not state['stopped'] and time.monotonic() - state['last'] < C['idle']:
    server.handle_request()
server.server_close()
if os.path.exists(FILE):
    os.remove(FILE)
leave(0 if state['deleted'] else 1)
`;

// The collect pod runs one python3 server that holds one ciphertext, so it asks for a small size (tester smaller
// point), not the harness template's: 1 CPU and 2 GiB, requests equal to limits (the template's Guaranteed QoS), and
// a scratch claim sized from the RESULT_OBJECT size (at least 1 GiB). A manager server dry run admitted this size
// (INFRA-6812 t2b, 2027-01-01). The size is not measured from runs yet: the pod template says `placeholder`.
const COLLECT_RESOURCES = { cpu: '1', memory: '2Gi', 'ephemeral-storage': '1Gi' };
const GIB = 2 ** 30;
function collectSize(job, size) {
  const pod = job.spec.template;
  pod.spec.containers[0].resources = { requests: { ...COLLECT_RESOURCES }, limits: { ...COLLECT_RESOURCES } };
  const claim = (pod.spec.volumes ?? []).find((volume) => volume.name === 'scratch')?.ephemeral?.volumeClaimTemplate?.spec;
  need(claim, 'collect-job', 'the template needs its scratch volume (an ephemeral claim)');
  claim.resources = { ...claim.resources, requests: { ...claim.resources?.requests, storage: `${Math.max(1, Math.ceil((size + GIB / 2) / GIB))}Gi` } };
  for (const name of Object.keys(job.metadata.annotations ?? {})) {
    if (name.startsWith('size.theorem.dev/')) delete job.metadata.annotations[name];
  }
  pod.metadata.labels = { ...pod.metadata.labels, 'theorem.dev/kind': 'codegraph-t2b-collect' };
  pod.metadata.annotations = {
    ...pod.metadata.annotations,
    'size.theorem.dev/source': 'placeholder',
    'size.theorem.dev/build': JSON.stringify({ runs: [], basis: 'one python3 server that holds one ciphertext of the RESULT_OBJECT size' }),
  };
  return job;
}

// The collect Job: as the profile account, download <output><uid>/results.p7m at the
// RESULT_OBJECT generation (metadata, size and sha256 checked) and serve it on the
// pod's loopback for `kubectl port-forward`, or refuse it (REFUSED, no byte served);
// delete that generation only when the session asks.
function collectJob({ template, profile, run, repositoryId, podUid, resultLine, port = COLLECT_PORT, storageUrl = STORAGE_URL, scratch = '/scratch' }) {
  const route = profileRoute(profile, run, repositoryId);
  need(UID.test(podUid ?? ''), 'collect-job', 'the pod UID is not a Kubernetes UID');
  const result = parseResultLine(resultLine);
  need(sameObject(result, outputObject(route, podUid)), 'collect-job', 'RESULT_OBJECT does not name this pod\'s output object');
  need(SAFE_OBJECT.test(result.object) && !result.object.includes('..'), 'collect-job', 'the object name has characters the Job does not take');
  need(port === 0 || (Number.isInteger(port) && port > 1023 && port < 65536), 'collect-job', 'the port must be an unprivileged TCP port (0: any free port, tests only)');
  scriptPlace(storageUrl, scratch, 'collect-job');
  const work = `${scratch}/collect`;
  const config = {
    api: storageUrl, bucket: result.bucket, object: result.object, generation: result.generation, size: result.size,
    sha256: result.sha256, port, idle: COLLECT_IDLE, work,
  };
  const program = `import json\nCONFIG = json.loads(${JSON.stringify(JSON.stringify(config))})\n${COLLECT_SERVER}`;
  const job = routeJob(template, route, 'collect', [
    'set -eu',
    'umask 077',
    'exec 2>/dev/null',
    `mkdir -p ${shellQuote(work)}`,
    `printf '%s' ${shellQuote(program)} > ${shellQuote(`${work}/serve.py`)}`,
    `exec python3 -B ${shellQuote(`${work}/serve.py`)}`,
  ].join('\n'));
  return collectSize(job, result.size);
}

// run ----------------------------------------------------------------------------

const MANAGER_CONTEXT = 'theorem-multikueue';
const MULTIKUEUE = 'kueue.x-k8s.io/multikueue';
const LOGGING_PROJECT = 'theorem-agent-infra';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const gsPrefix = ({ bucket, prefix }) => `gs://${bucket}/${prefix}`;
const parsedJson = (answer) => {
  try {
    return answer.status === 0 ? JSON.parse(answer.stdout) : null;
  } catch {
    return null;
  }
};

// The manager must answer spec.managedBy = kueue.x-k8s.io/multikueue on a server dry-run.
function dryRun(exec, file, step) {
  const answer = kubectl(exec, MANAGER_CONTEXT, ['create', '--dry-run=server', '-f', file, '-o', 'jsonpath={.spec.managedBy}']);
  need(answer.status === 0 && answer.stdout.replace(/\n$/, '') === MULTIKUEUE, step,
    `the server dry-run did not answer spec.managedBy ${MULTIKUEUE}; no Job was created`);
}

function createJob(exec, file, step) {
  const job = parsedJson(kubectl(exec, MANAGER_CONTEXT, ['create', '-f', file, '-o', 'json']));
  need(typeof job?.metadata?.name === 'string' && UID.test(job.metadata.uid ?? '') && job.spec?.managedBy === MULTIKUEUE, step,
    'kubectl create returned no MultiKueue Job');
  return { name: job.metadata.name, uid: job.metadata.uid };
}

function jobEnd(job) {
  const end = (job?.status?.conditions ?? []).find((c) => ['Complete', 'Failed'].includes(c.type) && c.status === 'True');
  return end ? end.type : null;
}

// The public lines of the harness pod's log (contract, Pod side 7).
function harnessOutcome(log) {
  const lines = logLines(log);
  const results = lines.filter((line) => line.startsWith('RESULT_OBJECT '));
  const exits = lines.map((line) => /^Harness exit: (-?[0-9]{1,5})$/.exec(line)).filter(Boolean);
  const failed = lines.map((line) => /^PRIVATE_STEP_FAILED (\S+)$/.exec(line)?.[1]).filter(Boolean);
  return {
    resultLine: results.length === 1 ? results[0] : null, resultLines: results.length,
    harnessExit: exits.length === 1 ? Number(exits[0][1]) : null,
    privateStepFailed: failed.filter((step) => STEPS.includes(step)), otherStepFailed: failed.filter((step) => !STEPS.includes(step)).length,
  };
}

// result.json (review 6): typed fields only. The RESULT_OBJECT line stays in memory; its object is recorded only
// after the line parses and names this pod's output object.
function resultRecord(ended, route, podUid) {
  const { resultLine, ...fields } = ended;
  let resultObject = null;
  try {
    const parsed = parseResultLine(resultLine);
    if (sameObject(parsed, outputObject(route, podUid))) resultObject = parsed;
  } catch (error) {
    if (!(error instanceof RouteError)) throw error;
  }
  return { ...fields, resultObject };
}

// Review 3 finding C and review 4 finding C (D4): the ends the session read of a route Job's manager Job, its worker Job and
// its pod, each check passing or not: manager and worker are Complete, Failed or null (no terminal condition read), podExit
// the build container's exit code or null, and podPhase the pod's phase or null, read apart from the exit (an evicted pod is
// Failed with no container exit). An end that was not read is not a failure.
const jobPasses = (end) => end === null || end === 'Complete';
const END_PASS = {
  manager: jobPasses,
  worker: jobPasses,
  podExit: (code) => code === null || code === 0,
  podPhase: (phase) => phase !== 'Failed',
};
const POD_ENDS = ['worker', 'podExit', 'podPhase'];
const END_WORDS = { manager: 'manager', worker: 'worker', podExit: 'pod-exit', podPhase: 'pod-phase' };
const END_DETAIL = {
  manager: (role) => `the ${role} manager Job ended Failed`,
  worker: (role) => `the ${role} worker Job ended Failed`,
  podExit: (role, code) => `the ${role} pod's build container exited ${code}`,
  podPhase: (role) => `the ${role} pod's phase is Failed`,
};
const POD_PHASES = ['Pending', 'Running', 'Succeeded', 'Failed', 'Unknown'];
const endChecks = (ends, keys = Object.keys(END_PASS)) => keys.map((key) => [END_WORDS[key], END_PASS[key](ends[key])]);
const failedWords = (checks) => checks.filter(([, pass]) => !pass).map(([word]) => word);
const endFailures = (ends) => failedWords(endChecks(ends));
const endDetail = (role, ends) => Object.keys(END_PASS).filter((key) => !END_PASS[key](ends[key])).map((key) => END_DETAIL[key](role, ends[key])).join('; ');

// What one read shows of a Job's end: Failed when a Failed or FailureTarget condition is True or the Job counts a failed pod
// (backoffLimit 0: one failed pod fails the Job), whatever other condition it also shows; else Complete when Complete is
// True; else null. (jobEnd is the terminal condition that the wait and the D11 check take; this is not it.)
function jobEndSeen(job) {
  const types = (job?.status?.conditions ?? []).filter((c) => c?.status === 'True').map((c) => c.type);
  const failedPods = job?.status?.failed;
  if (types.includes('Failed') || types.includes('FailureTarget') || (Number.isInteger(failedPods) && failedPods > 0)) return 'Failed';
  return types.includes('Complete') ? 'Complete' : null;
}

// What one read shows of a pod's build container exit: a non-zero exit it shows now or from before a restart (lastState),
// else the exit it shows now, else null.
function podExitSeen(pod) {
  const build = (pod?.status?.containerStatuses ?? []).find((c) => c?.name === 'build');
  const [now, before] = [build?.state?.terminated?.exitCode, build?.lastState?.terminated?.exitCode].map((code) => (Number.isInteger(code) ? code : null));
  return [now, before].find((code) => code !== null && code !== 0) ?? now;
}

// One more read of a Job or a pod (by UID) folded into what the reads of that UID before it showed: a value a later read
// shows replaces an earlier one, except that it never replaces a failure, and a read that shows no value keeps the last.
const SEEN_PASS = { end: jobPasses, exit: END_PASS.podExit, phase: END_PASS.podPhase };
function foldEnd(seen, object) {
  const fold = (key, now) => (!SEEN_PASS[key](seen[key]) || now === null ? seen[key] : now);
  if (seen.kind === 'Job') return { ...seen, end: fold('end', jobEndSeen(object)) };
  const phase = object?.status?.phase;
  return { ...seen, exit: fold('exit', podExitSeen(object)), phase: fold('phase', POD_PHASES.includes(phase) ? phase : null) };
}

// Review 4 finding C (D4): run reads a route object's status only with `kubectl get`, of a Job by name and of pods by name or
// by their Job's label, in any step and through any context: pod-cert's and collect's discovery, their second reads of the
// pod, the watch's polls, the D11 check and the canary check's final reads. observeReads wraps run's exec so that every
// answer of one folds into one record per UID it shows (foldEnd), which roleEnds and then the collect, outcome and ends
// steps read. An object of another UID is that object's evidence, never the route object's; an answer that failed, an
// object of another kind and every other command (events, logs, create) are none.
const READ_KINDS = { job: 'Job', pod: 'Pod', pods: 'Pod' };
function observeReads(exec) {
  const seen = new Map();
  const observe = (kind, object) => {
    const uid = object?.metadata?.uid;
    if (!UID.test(uid ?? '') || (object.kind !== undefined && object.kind !== kind)) return;
    seen.set(uid, foldEnd(seen.get(uid) ?? (kind === 'Job' ? { kind, end: null } : { kind, exit: null, phase: null }), object));
  };
  return {
    exec: (command, args, options) => {
      const answer = exec(command, args, options);
      const kind = command === 'kubectl' && args[0] === '--context' && args[2] === '-n' && args[4] === 'get' ? READ_KINDS[args[5]] : undefined;
      const value = kind === undefined ? null : parsedJson(answer);
      const objects = value?.kind === 'List' ? value.items : [value];
      for (const object of Array.isArray(objects) ? objects : []) observe(kind, object);
      return answer;
    },
    of: (uid) => seen.get(uid) ?? null,
  };
}

// The ends of one route Job: what every read showed of its manager Job (by the Job's UID) and of each worker Job and pod
// that discovery validated for it (by their UIDs): the ones the watch found once its pod was found and, review 5 (C, D4),
// the ones an earlier discovery poll validated before MultiKueue replaced them, and, review 7 M2, the ones the watch's polls
// and the canary check's final reads found (routePods). A failure that any of them showed is the end; else the watch's
// worker Job and pod give it (null before its pod was found).
function roleEnds(observed, job, watch, validated = { workers: new Set(), pods: new Set() }) {
  const end = (key, field, uids) => {
    const shown = [...new Set(uids)].map((uid) => observed.of(uid)?.[field] ?? null);
    return shown.find((value) => !END_PASS[key](value)) ?? shown[0];
  };
  const [workers, pods] = [[watch?.workerJobUid, ...validated.workers], [watch?.podUid, ...validated.pods]];
  return {
    manager: observed.of(job?.uid)?.end ?? null, worker: end('worker', 'end', workers),
    podExit: end('podExit', 'exit', pods), podPhase: end('podPhase', 'phase', pods),
  };
}

// Review 3 (D4): the signals of a harness run, each read from its own source, and the words of those that do not
// pass, in this order. RUN PASS needs the manager Job Complete, the worker Job (when read) Complete, the pod's
// exit (when read) 0 and its phase (when read) not Failed, `Harness exit: 0` with no PRIVATE_STEP_FAILED in the
// stream, an authenticated readback whose receipt has the stream's exit and no failed step, and summary PASS. A
// worker Job condition, a pod exit or a pod phase that was not read is not a signal against PASS; a manager Job with
// no terminal condition is.
function runOutcome({ manager, worker, podExit, podPhase, streamExit, stepFailed, readback, receiptExit, receiptStep, summary }) {
  return failedWords([
    ['manager', manager === 'Complete'],
    ...endChecks({ worker, podExit, podPhase }, POD_ENDS),
    ['stream-exit', streamExit === 0],
    ['step-failed', stepFailed === 0],
    ['readback', readback === 'OK'],
    ['receipt-exit', Number.isInteger(receiptExit) && receiptExit === streamExit],
    ['receipt-step', receiptStep === null],
    ['summary', summary === 'PASS'],
  ]);
}

const eventsArgs = (name) => ['get', 'events', '--field-selector', `involvedObject.name=${name}`, '-o', 'json'];

// D9: each route pod's log is a `kubectl logs -f` stream into the private dir, from the moment the pod is found.
// The end marker is the last line each pod prints (contract, Pod side 7; the collect server's COLLECT_EXIT).
const END_MARKERS = { harness: 'Harness exit:', collect: 'COLLECT_EXIT ' };
const END_EXIT = { harness: /^Harness exit: (-?[0-9]{1,5})$/, collect: /^COLLECT_EXIT ([0-9]{1,3})$/ };
const FOLLOW_LIMIT = 5;

// `kubectl logs -f POD --all-containers=true` through the pod's context, stdout into a new file (0600).
// `ended` resolves when kubectl exits: the container ended, the pod went away, or the stream broke.
function followLog({ context, pod, file }) {
  const { spawn } = require('node:child_process');
  const fd = fs.openSync(file, 'wx', 0o600);
  let child;
  try {
    child = spawn('kubectl', ['--context', context, '-n', 'builds', 'logs', '-f', pod, '--all-containers=true'], { stdio: ['ignore', fd, 'ignore'] });
  } finally {
    fs.closeSync(fd);
  }
  const ended = new Promise((resolve) => {
    child.on('error', () => resolve(127));
    child.on('close', (status, signal) => resolve(status ?? signal));
  });
  return { ended, stop: () => { child.kill(); } };
}

// The build container's state in a pod object: waiting, running or terminated (null: no pod).
function containerState(pod) {
  if (!pod) return null;
  const state = (pod.status?.containerStatuses ?? []).find((c) => c.name === 'build')?.state ?? {};
  for (const name of ['terminated', 'running', 'waiting']) if (state[name]) return name;
  return { Running: 'running', Succeeded: 'terminated', Failed: 'terminated' }[pod.status?.phase] ?? 'waiting';
}

// One route pod, watched from the moment it is found (D9): its log stream in <private>/logs/<role>-pod.log (a
// follow again goes to <role>-pod.<n>.log and holds the whole log again), and the last successful read of the
// manager Job, the worker Job and the pod object, each kept in <private>/logs/ (MultiKueue removes the worker
// Job and its pod when the manager Job ends). Review 4 finding C: its reads, as every status read run makes, fold into
// run's record per UID (observeReads), so a later read never erases a failure that an earlier one showed. Review 7 M2 (D4):
// validated is run's record of the route Job's worker Job and pod UIDs (see run).
function podWatch({ dir, role, step, exec, follow, pause, job, found, start = false, validated = { workers: new Set(), pods: new Set() } }) {
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs, { mode: 0o700, recursive: true });
  const marker = END_MARKERS[role];
  const keptFile = (name) => path.join(logs, `${role}-${name}.json`);
  const text = (file) => fs.readFileSync(file, 'utf8');
  const watch = {
    role, context: found.context, pod: found.pod, podUid: found.podUid, workerJobUid: found.workerJobUid,
    markers: role === 'harness' ? [`INPUT_CERT ${found.pod} ${found.podUid}`, marker] : [marker],
    files: [], stream: null, managerEnd: null, managerGone: false, followedTerminated: false, stopped: false,
  };
  // A read kept only when it names the object of this watch (by UID); returns the object or null.
  watch.read = (name, context, args, uid) => {
    const answer = kubectl(exec, context, [...args, '-o', 'json']);
    const value = parsedJson(answer);
    if (value?.metadata?.uid !== uid) return null;
    fs.writeFileSync(keptFile(name), answer.stdout, { mode: 0o600 });
    return value;
  };
  watch.kept = (name) => (fs.existsSync(keptFile(name)) ? text(keptFile(name)) : null);
  const follows = () => {
    const file = path.join(logs, watch.files.length === 0 ? `${role}-pod.log` : `${role}-pod.${watch.files.length + 1}.log`);
    watch.files.push(file);
    const stream = { done: false, ...follow({ context: found.context, pod: found.pod, file }) };
    Promise.resolve(stream.ended).then(() => { stream.done = true; }, () => { stream.done = true; });
    watch.stream = stream;
  };
  // The last stream that holds the end marker holds the whole log; null when none does (UNKNOWN).
  watch.complete = () => {
    const file = watch.files.findLast((name) => logLines(text(name)).some((line) => line.startsWith(marker)));
    return file === undefined ? null : text(file);
  };
  watch.ended = () => watch.stream?.done === true;
  watch.poll = () => {
    const answer = kubectl(exec, MANAGER_CONTEXT, ['get', 'job', job.name, '-o', 'json']);
    const manager = parsedJson(answer);
    need(manager === null || manager.metadata?.uid === job.uid, step, `Job ${job.name} now has another UID`);
    if (manager) {
      fs.writeFileSync(keptFile('job'), answer.stdout, { mode: 0o600 });
      watch.managerEnd = jobEnd(manager);
    }
    watch.managerGone = answer.status !== 0 && /\(NotFound\)/.test(answer.stderr ?? '');
    // Review 7 M2 (D4): until the manager Job shows an end, MultiKueue may dispatch the route Job again and the Job controller
    // may make another pod, each of which runs the build container and may go before the canary check; the reads above and
    // below name only the watched worker Job and pod. So each poll before that end also finds every worker Job and pod that
    // discovery's checks accept (routePods) and records their UIDs: the canary check then has a source with no file for each
    // pod but the watched one, and roleEnds reads their ends. A poll that could not list them (this manager read failed or
    // found no Job too) leaves the route Job's pods unlisted, which the canary check reports as a source with no file.
    if (jobEnd(manager) === null && !routePods({ job, manager, exec, validated })) validated.unlisted = true;
    watch.read('worker-job', found.context, ['get', 'job', job.name], found.workerJobUid);
    const pod = watch.read('pod', found.context, ['get', 'pod', found.pod], found.podUid);
    // Follow (again) while the pod exists and its container has started, when no stream holds the end marker:
    // while the container runs, up to FOLLOW_LIMIT streams; once it has terminated, one more stream.
    const state = containerState(pod);
    const needed = watch.stream === null || (watch.stream.done && watch.complete() === null);
    if (needed && pod && state !== 'waiting' && watch.files.length < FOLLOW_LIMIT && !(state === 'terminated' && watch.followedTerminated)) {
      watch.followedTerminated = state === 'terminated';
      follows();
    }
  };
  // Ends when the stream has ended AND the manager Job is terminal or gone; false when the limit came first.
  watch.settle = async ([interval, rounds]) => {
    for (let round = 0; round < rounds; round += 1) {
      watch.poll();
      if (watch.ended() && (watch.managerEnd !== null || watch.managerGone)) return true;
      await pause(interval);
    }
    return false;
  };
  // Every stream file in order, for the canary check; null when no stream started.
  watch.streamText = () => (watch.files.length === 0 ? null
    : watch.files.map(text).map((log) => (log === '' || log.endsWith('\n') ? log : `${log}\n`)).join(''));
  watch.stop = () => {
    if (watch.stream && !watch.stream.done) {
      watch.stopped = true;
      watch.stream.stop();
    }
  };
  watch.summary = () => {
    const log = watch.complete();
    const exits = log === null ? [] : logLines(log).map((line) => END_EXIT[role].exec(line)).filter(Boolean);
    return { follows: watch.files.length, complete: log !== null, exit: exits.length > 0 ? Number(exits.at(-1)[1]) : null, stopped: watch.stopped };
  };
  if (start) follows();
  return watch;
}

// A Cloud Logging answer counts only when every marker of the pod begins a line of its entries' text, as
// route-canary reads the entries (textPayload, jsonPayload.message, jsonPayload.log).
function loggingMarked(answer, markers) {
  const entries = parsedJson(answer);
  if (!Array.isArray(entries)) return false;
  const lines = entries.flatMap((entry) => [entry?.textPayload, entry?.jsonPayload?.message, entry?.jsonPayload?.log])
    .filter((value) => typeof value === 'string').flatMap((value) => logLines(value));
  return markers.every((marker) => lines.some((line) => line.startsWith(marker)));
}

// The files run writes to the session dir (the last two after the canary check).
const SESSION_RECEIPTS = ['harness-job.json', 'jobs.json', 'input.pem', 'pod-cert.json', 'stage.json', 'result.json', 'collect-job.json',
  'collect.json', 'cleanup.json', 'summary.json', 'canary-verdict.json', 'run.json'];

// The canary check's sources (contract, Session side canary-check), all kept in <private>/canary.
async function canarySources({
  dir, session, exec, jobs, pods, route, storage, absent = { input: false, output: false }, early = [], logging = [10_000, 12], pause = sleep,
  validated = {},
}) {
  const out = path.join(dir, 'canary');
  fs.mkdirSync(out, { mode: 0o700 });
  const sources = [];
  const save = (id, kind, text, extra = {}) => {
    fs.writeFileSync(path.join(out, `${id}.txt`), text ?? '', { mode: 0o600, flag: 'wx' });
    sources.push({ id, kind, file: `${id}.txt`, ...extra });
  };
  // A source that could not be read stays in the manifest with no file: UNKNOWN (unreadable), never left out.
  const saveOrUnknown = (id, kind, text, extra = {}) => (text === null ? sources.push({ id, kind, file: `${id}.txt`, ...extra }) : save(id, kind, text, extra));
  // Event reads, [id, kubectl answer]: the early reads right after pod-cert (and when collect found its pod),
  // then one per route object now.
  const eventReads = [...early];
  for (const [role, job] of Object.entries(jobs)) {
    // The route Job's own source: a read that exited 0 (parsedJson is null for any other exit) and shows the route
    // Job's UID. A read that failed, or that answered with another Job of that name, is no read of this Job: the
    // source stays UNKNOWN (unreadable), so the canary check is UNKNOWN and the Jobs stay (D4).
    const manager = kubectl(exec, MANAGER_CONTEXT, ['get', 'job', job.name, '-o', 'json']);
    const shown = parsedJson(manager)?.metadata?.uid === job.uid ? parsedJson(manager) : null;
    saveOrUnknown(`${role}-job`, 'k8s-object', shown === null ? null : manager.stdout);
    // Review 7 M2 (D4): a route Job whose manager Job still shows no end (the watch ended first: a step failed or ran out of
    // polls) may have run another pod since the watch's last poll, so these final reads find the route Job's worker Jobs and
    // pods too, as each poll of the watch does.
    if (shown !== null && jobEnd(shown) === null && !routePods({ job, manager: shown, exec, validated: validated[role] })) validated[role].unlisted = true;
    eventReads.push([`${role}-job-events`, kubectl(exec, MANAGER_CONTEXT, eventsArgs(job.name))]);
    const pod = pods[role];
    // Review 6 M2 and review 7 M2 (D4): a pod that discovery validated for this route Job, before run selected the pod it
    // watches, or that the watch or these final reads found after (routePods), ran its build container. No source here
    // holds the stdout of a pod that is not the watched one (its log or its Cloud Logging entries), so each is a source
    // with no file: UNKNOWN (unreadable), and the Jobs stay. Its id holds only its place. A worker Job with no pod ran nothing.
    const replaced = [...(validated[role]?.pods ?? [])].filter((uid) => uid !== pod?.podUid);
    replaced.forEach((_, i) => saveOrUnknown(`${role}-replaced-pod-${i + 1}-log`, 'pod-log', null, { marker: [END_MARKERS[role]] }));
    // Review 7 M2 (D4): a watch poll or these final reads that could not list the route Job's pods could not tell whether
    // another pod ran: its stdout is a source with no file too.
    if (validated[role]?.unlisted) saveOrUnknown(`${role}-unlisted-pods-log`, 'pod-log', null, { marker: [END_MARKERS[role]] });
    if (!pod) {
      // Review 5: a Job whose pod was never found has every pod and worker Job source UNKNOWN, by name.
      const marker = [END_MARKERS[role]];
      for (const [name, kind, extra] of [['pod', 'k8s-object'], ['pod-log', 'pod-log', { marker }], ['cloud-logging', 'cloud-logging', { marker }],
        ['pod-events', 'k8s-object'], ['worker-job', 'k8s-object'], ['worker-job-events', 'k8s-object'], ['worker-job-events-early', 'k8s-object']]) {
        saveOrUnknown(`${role}-${name}`, kind, null, extra);
      }
      continue;
    }
    // The pod and the worker Job (by cluster and UID): a read now when they still exist, else the last
    // successful read (MultiKueue removes both when the manager Job ends).
    pod.read('pod', pod.context, ['get', 'pod', pod.pod], pod.podUid);
    pod.read('worker-job', pod.context, ['get', 'job', job.name], pod.workerJobUid);
    const object = pod.kept('pod');
    saveOrUnknown(`${role}-pod`, 'k8s-object', object);
    saveOrUnknown(`${role}-worker-job`, 'k8s-object', pod.kept('worker-job'));
    eventReads.push([`${role}-pod-events`, kubectl(exec, pod.context, eventsArgs(pod.pod))]);
    eventReads.push([`${role}-worker-job-events`, kubectl(exec, pod.context, eventsArgs(job.name))]);
    // D9: the pod log source is the stream, every stream file in order; no stream is UNKNOWN.
    saveOrUnknown(`${role}-pod-log`, 'pod-log', pod.streamText(), { marker: pod.markers });
    const restarted = (parsedJson({ status: 0, stdout: object ?? '' })?.status?.containerStatuses ?? []).some((c) => c.restartCount > 0);
    if (restarted) {
      const previous = kubectl(exec, pod.context, ['logs', pod.pod, '--all-containers=true', '--previous']);
      save(`${role}-pod-log-previous`, 'pod-log', previous.status === 0 ? previous.stdout : '', { marker: pod.markers });
    }
    // JSON entries: route-canary's cloud-logging source is a JSON array of LogEntry objects. A pod's lines reach
    // Cloud Logging later than its log, so the read is made again, at most logging[1] reads logging[0] ms apart,
    // until the pod's markers (its end marker too) are in the entries; the last read is the source, and a marker
    // still missing after the bound is UNKNOWN (missing-marker).
    const loggingRead = () => exec('gcloud', ['logging', 'read',
      `resource.type="k8s_container" AND resource.labels.namespace_name="builds" AND resource.labels.pod_name="${pod.pod}"`,
      '--project', LOGGING_PROJECT, '--freshness', '2d', '--order', 'asc', '--format', 'json']);
    let read = loggingRead();
    for (let reads = 1; reads < logging[1] && !loggingMarked(read, pod.markers); reads += 1) {
      await pause(logging[0]);
      read = loggingRead();
    }
    save(`${role}-cloud-logging`, 'cloud-logging', read.status === 0 ? read.stdout : '', { marker: pod.markers });
  }
  // D6: a list kubectl read with exit 0 may be empty (events expire after about an hour), but the events
  // source as a whole must show the reader worked: with no event read at all, every empty list is UNKNOWN.
  // A read that failed has no file: UNKNOWN (unreadable).
  const eventCount = eventReads.reduce((count, [, answer]) => count + (parsedJson(answer)?.items?.length ?? 0), 0);
  for (const [id, answer] of eventReads) {
    if (answer.status !== 0) sources.push({ id, kind: 'k8s-object', file: `${id}.txt` });
    else save(id, 'k8s-object', answer.stdout, eventCount > 0 ? { allowEmpty: true } : {});
  }
  // Review 2 finding 4 (round-1 review 6): each file run writes to the session dir is a source under its own fixed
  // name. The caller chose the dir, so any other regular file there is still a source (its contents are read) under
  // the fixed id receipt-other-<n>, which holds no part of its name.
  let others = 0;
  for (const name of fs.readdirSync(session).sort()) {
    if (!fs.lstatSync(path.join(session, name)).isFile()) continue;
    const id = SESSION_RECEIPTS.includes(name) ? `receipt-${name}` : `receipt-other-${others += 1}`;
    fs.copyFileSync(path.join(session, name), path.join(out, id));
    sources.push({ id, kind: 'receipt', file: id });
  }
  // A prefix that cannot be listed stays a source with no allowEmpty: UNKNOWN, never PASS.
  // The names are a JSON array: an empty listing is `[]`, which route-canary reads as a listing with no
  // names; an empty file would be a source that read nothing.
  for (const [id, prefix] of [['object-names-input', route.input], ['object-names-output', route.output]]) {
    let names;
    try {
      names = `${JSON.stringify((await storage.list(prefix.bucket, prefix.prefix)).map((name) => `gs://${prefix.bucket}/${name}`))}\n`;
    } catch {
      // D3: the session could not list this prefix. The source stays in the manifest with no file, so the
      // canary check reports it UNKNOWN (unreadable) and the run report names it.
      sources.push({ id, kind: 'object-names', file: `${id}.txt` });
      continue;
    }
    // D3: an empty listing reads as a listing only after that prefix's ciphertext was proven deleted.
    const proven = id === 'object-names-input' ? absent.input : absent.output;
    save(id, 'object-names', names, proven ? { allowEmpty: true } : {});
  }
  const manifest = path.join(out, 'sources.json');
  writeJson(manifest, { sources }, 'wx');
  return manifest;
}

// route-canary canary-check prints `CANARY_CHECK <verdict> sources=N unknown=N findings=N`, then
// `FOUND <source> <needle> <forms> <count>` and `UNKNOWN_SOURCE <source> <reason>`: source ids, needle
// labels, form names and fixed reasons only. A verdict line that disagrees with the exit status is ERROR.
const CHECK_WORD = '[A-Za-z0-9][A-Za-z0-9._:#-]{0,127}';
function canaryLines(answer) {
  const byExit = { 0: 'PASS', 1: 'FAIL', 2: 'UNKNOWN' }[answer.status] ?? 'ERROR';
  const result = { verdict: 'ERROR', exit: Number.isInteger(answer.status) ? answer.status : null, sources: null, found: [], unknown: [] };
  const verdicts = [];
  for (const line of logLines(answer.stdout ?? '')) {
    let match;
    if ((match = /^CANARY_CHECK (PASS|FAIL|UNKNOWN) sources=([0-9]{1,6}) unknown=[0-9]{1,6} findings=[0-9]{1,9}$/.exec(line))) {
      verdicts.push(match[1]);
      result.sources = Number(match[2]);
    } else if ((match = new RegExp(`^FOUND (${CHECK_WORD}) (${CHECK_WORD}) ([a-z0-9,-]{1,200}) ([1-9][0-9]{0,9})$`).exec(line))) {
      result.found.push({ source: match[1], needle: match[2], forms: match[3].split(','), count: Number(match[4]) });
    } else if ((match = new RegExp(`^UNKNOWN_SOURCE (${CHECK_WORD}) ([a-z-]{1,40})$`).exec(line))) {
      result.unknown.push({ source: match[1], reason: match[2] });
    }
  }
  if (verdicts.length === 1 && verdicts[0] === byExit) result.verdict = byExit;
  return result;
}

// The run CLI's lines: one per step, the canary check's own lines, then the verdict.
function runLines(record) {
  const lines = record.steps.map((entry) => `STEP ${entry.step} ${entry.status}`);
  const check = record.canaryCheck;
  if (check) {
    lines.push(`CANARY_CHECK ${check.verdict} sources=${check.sources ?? '-'} unknown=${check.unknown.length} findings=${check.found.length}`);
    for (const found of check.found) lines.push(`FOUND ${found.source} ${found.needle} ${found.forms.join(',')} ${found.count}`);
    for (const unknown of check.unknown) lines.push(`UNKNOWN_SOURCE ${unknown.source} ${unknown.reason}`);
  }
  // D4: after a FAIL verdict the Jobs stay for inspection until their TTL removes them.
  if (record.jobsKept) lines.push('JOBS KEPT');
  lines.push(`RUN ${record.status}`);
  return lines;
}

// Tester 4: `--control leak-stdout` makes the pod print the decrypted canary (the defect the canary check must catch).
// It is a test of the check for the public rehearsal only (contract, Profiles): any other profile or value is refused
// before keygen and before any call.
function leakControl(profile, control) {
  need(control === undefined || (control === 'leak-stdout' && profile === 'rehearsal'), 'run',
    '--control takes only leak-stdout, and only with the rehearsal profile');
  return control;
}

// Review finding 2: the wait for the harness Job covers that Job's own activeDeadlineSeconds, read from the generated
// Job (cluster-job.cjs sets it per check; a template sets it for the other modes), plus a bounded margin for the pod to
// end after the deadline, MultiKueue to copy the Job's end to the manager Job and the log stream to end. The wait
// starts after the pod printed its certificate, so the Job's clock had already started. A Job with no deadline could
// run, and hold its input copy (D11), without end: it is refused at generate.
const WAIT_INTERVAL_MS = 30_000;
const WAIT_MARGIN_SECONDS = 1_800;
function waitLimit(job) {
  const deadline = job?.spec?.activeDeadlineSeconds;
  need(Number.isSafeInteger(deadline) && deadline > 0, 'generate', 'the generated Job has no activeDeadlineSeconds, so its wait would have no bound');
  return [WAIT_INTERVAL_MS, Math.ceil(((deadline + WAIT_MARGIN_SECONDS) * 1000) / WAIT_INTERVAL_MS)];
}

// D11 (review 10): the harness pod may read its input until it is terminal. It is terminal when the manager Job has a
// terminal condition or is gone (or is now another Job), or the pod's phase is Succeeded or Failed, or the pod is gone.
// A read that failed proves nothing.
function harnessEnded(exec, job, pod) {
  const manager = kubeJson(exec, MANAGER_CONTEXT, ['get', 'job', job.name]);
  if (manager.error === 'NotFound' || (manager.value && (manager.value.metadata?.uid !== job.uid || jobEnd(manager.value)))) return true;
  if (!pod) return false;
  const read = kubeJson(exec, pod.context, ['get', 'pod', pod.pod]);
  return read.error === 'NotFound' || ['Succeeded', 'Failed'].includes(read.value?.status?.phase);
}

// D11: the pod's receipt proves its read of the staged input only after an authenticated readback, because collect
// requires receipt.input to be exactly the staged record (contract, Session side collect).
function inputReadOf(session) {
  const file = path.join(session, 'collect.json');
  try {
    return fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).readback === 'OK' ? 'PROVEN' : 'UNPROVEN';
  } catch {
    return 'UNPROVEN';
  }
}

// One end-to-end run of the route for one Job (contract, Session side run). Receipts
// go to the session dir; plaintext and raw logs only to the private dir.
async function run({
  privateDir, sessionDir: session, profile, run: runId, repositoryId, target, mode, head, archiveSha256, scratchGiB,
  template, files, canary, rehearsalFrom, control, deleteJobs = false,
  exec: rawExec = defaultExec, storage = createStorage(), forward = portForward, follow = followLog, pause = sleep, now = () => new Date().toISOString(),
  polls = {}, clusterJob = path.join(__dirname, 'cluster-job.cjs'), routeCanary = path.join(__dirname, 'route-canary.cjs'),
}) {
  // Review 4 finding C (D4): every call run makes goes through this exec, so every status read of a route object, in any
  // step, folds into one record per UID; endsOf reads a route Job's ends from it.
  const observed = observeReads(rawExec);
  const exec = observed.exec;
  leakControl(profile, control);
  const dir = checkPrivateDir(privateDir);
  need(typeof session === 'string' && fs.existsSync(session) && fs.lstatSync(session).isDirectory(), 'run', 'the session dir must exist');
  const [real, sessionReal] = [fs.realpathSync(dir), fs.realpathSync(session)];
  need(![real, sessionReal].some((a) => [real, sessionReal].some((b) => a !== b && `${a}${path.sep}`.startsWith(`${b}${path.sep}`))) && real !== sessionReal,
    'run', 'the private dir and the session dir must be apart');
  const route = profileRoute(profile, runId, repositoryId);
  need(profile !== 'rehearsal' || /^[a-f0-9]{40}$/.test(rehearsalFrom ?? ''), 'run', 'the rehearsal needs --rehearsal-from');
  // O1 (ruling 212): agent-infra's fixture pins reach the pod only as the encrypted input agent-infra.pins.json.
  // Its cases Job takes no pins: its case list, the encrypted input agent-infra.cases.json, names each case's commits.
  const [privateInput, missing] = mode === 'cases'
    ? ['agent-infra.cases.json', 'agent-infra cases needs its case list, agent-infra.cases.json, among the input files']
    : ['agent-infra.pins.json', 'agent-infra needs its pins file, agent-infra.pins.json, among the input files'];
  need(target !== 'agent-infra' || (files ?? []).some((file) => path.basename(file) === privateInput), 'run', missing);
  // The rehearsal runs the generator's two rehearsal modes (cluster-job.cjs refuses every other). Its cases Job takes
  // its case list, the input codegraph.cases.json, as agent-infra cases does; D8: its seal takes the canary commit
  // from its own pins file, which the stage step writes below.
  need(profile !== 'rehearsal' || mode === 'seal' || mode === 'cases', 'run', 'the rehearsal runs mode seal or cases only');
  need(profile !== 'rehearsal' || mode !== 'cases' || (files ?? []).some((file) => path.basename(file) === 'codegraph.cases.json'), 'run',
    'the rehearsal cases needs its case list, codegraph.cases.json, among the input files');
  const rehearsalPins = profile === 'rehearsal' && mode === 'seal' ? path.join(dir, 'codegraph.pins.json') : null;
  // limits.wait comes from the generated Job's deadline (waitLimit) unless the caller gives polls.wait.
  const limits = { podCert: [10_000, 180], collect: [5_000, 120], collectEnd: [5_000, 120], logging: [10_000, 12], ...polls };
  const steps = [];
  const record = { route: ROUTE, run: runId, profile, target, mode, head, startedAt: now(), steps };
  const receipt = (name, value) => writeJson(path.join(session, name), value, 'wx');
  const jobs = {};
  const pods = {};
  // Review 5 (C, D4): every worker Job UID and pod UID that discovery (pod-cert's, collect's) validated for each route Job,
  // on any of its polls, and review 7 M2 those the watch's polls and the canary check's final reads found (routePods);
  // unlisted once one of those could not list the route Job's pods.
  const validated = { harness: { workers: new Set(), pods: new Set() }, collect: { workers: new Set(), pods: new Set() } };
  // A route Job's ends, from every read run made so far of its manager Job and of each worker Job and pod discovery validated
  // for it (by UID).
  const endsOf = (role) => roleEnds(observed, jobs[role], pods[role], validated[role]);
  // Which ciphertext generations were proven deleted (404 notFound): input copy, output object.
  const absent = { input: false, output: false };
  // D6: the harness Job's and pod's events read right after pod-cert, while fresh (events expire after about
  // an hour); kept in memory only, then searched by the canary check beside the reads made at check time.
  const early = [];
  const step = async (name, action) => {
    try {
      const value = await action();
      steps.push({ step: name, status: 'ok', at: now() });
      return value;
    } catch (error) {
      // Route errors carry only a step and object names; anything else is reported by type.
      steps.push({ step: name, status: 'failed', at: now(), detail: error instanceof RouteError ? error.message : `${error?.code ?? error?.name ?? 'error'}` });
      throw error;
    }
  };
  let outcome = null;
  // The collect step's return (collect.json), kept also when a later check of that step fails (review 3).
  let collected = null;
  try {
    await step('keygen', () => keygen({ privateDir: dir, run: runId }));
    const harnessFile = path.join(session, 'harness-job.json');
    await step('generate', () => {
      const certificate = path.join(dir, 'collector.pem');
      const routeArgs = profile === 'private'
        ? ['--service-account', route.account, '--input', gsPrefix(route.input), '--output', gsPrefix(route.output), '--collector-cert', certificate]
        : ['--rehearsal', '--input', gsPrefix(route.input), '--output', gsPrefix(route.output), '--collector-cert', certificate, '--rehearsal-from', rehearsalFrom,
          ...(control ? ['--control', control] : [])];
      const job = parsedJson(exec(process.execPath, [clusterJob, target, mode, head, archiveSha256, String(scratchGiB), ...routeArgs],
        { input: JSON.stringify(template) }));
      need(job?.kind === 'Job', 'generate', 'cluster-job.cjs printed no Job for this route');
      const wait = waitLimit(job);
      limits.wait = polls.wait ?? wait;
      writeJson(harnessFile, job, 'wx');
    });
    await step('dry-run', () => dryRun(exec, harnessFile, 'dry-run'));
    await step('create', () => {
      jobs.harness = createJob(exec, harnessFile, 'create');
      writeJson(path.join(session, 'jobs.json'), jobs);
    });
    const certFile = path.join(session, 'input.pem');
    const found = await step('pod-cert', async () => {
      for (let round = 0; round < limits.podCert[1]; round += 1) {
        const answer = podCert({ job: jobs.harness, exec, certFile, validated: validated.harness });
        if (answer.ready) {
          // D9: the harness pod's log stream starts the moment pod-cert finds the pod.
          pods.harness = podWatch({ dir, role: 'harness', step: 'wait', exec, follow, pause, job: jobs.harness, found: answer, start: true, validated: validated.harness });
          return answer;
        }
        await pause(limits.podCert[0]);
      }
      throw new RouteError('pod-cert', 'the pod printed no INPUT_CERT line in time');
    });
    receipt('pod-cert.json', found);
    early.push(['harness-job-events-early', kubectl(exec, MANAGER_CONTEXT, eventsArgs(jobs.harness.name))]);
    early.push(['harness-pod-events-early', kubectl(exec, found.context, eventsArgs(found.pod))]);
    // Review 5: the worker Job's events too, through its own cluster.
    early.push(['harness-worker-job-events-early', kubectl(exec, found.context, eventsArgs(jobs.harness.name))]);
    await step('stage', async () => {
      // D8: "from" = "to" = --rehearsal-from, keyed by the rehearsal's repository; 0600 and never over a file.
      if (rehearsalPins) writeJson(rehearsalPins, { 'github.com/sjawhar/codegraph': { from: rehearsalFrom, to: rehearsalFrom } }, 'wx');
      const staged = await stage({
        privateDir: dir, profile, run: runId, repositoryId, podUid: found.podUid, podCert: certFile,
        files: rehearsalPins ? [...files, rehearsalPins] : files, canary, storage,
      });
      receipt('stage.json', { object: gsUrl({ bucket: route.input.bucket, object: staged.object }), generation: staged.generation, size: staged.size, sha256: staged.sha256 });
    });
    outcome = await step('wait', async () => {
      // D9: the wait ends when the log stream has ended AND the manager Job is terminal or gone. MultiKueue
      // removes the worker Job, its pod and the pod's log when the manager Job ends, so nothing is read after.
      need(await pods.harness.settle(limits.wait), 'wait', `Job ${jobs.harness.name} did not end in time`);
      // RESULT_OBJECT and Harness exit come from the stream; a stream without the end marker is UNKNOWN.
      const log = pods.harness.complete();
      const ended = { job: pods.harness.managerEnd, logStream: log === null ? 'UNKNOWN' : 'COMPLETE', ...harnessOutcome(log ?? '') };
      const recorded = resultRecord(ended, route, found.podUid);
      receipt('result.json', recorded);
      need(log !== null, 'wait', 'the harness pod log stream ended without its Harness exit line: UNKNOWN');
      need(ended.resultLine !== null, 'wait', `the harness pod printed ${ended.resultLines} RESULT_OBJECT lines`);
      need(recorded.resultObject !== null, 'wait', 'the RESULT_OBJECT line does not name this pod\'s output object');
      return ended;
    });
    await step('collect-job', () => {
      const file = path.join(session, 'collect-job.json');
      writeJson(file, collectJob({ template, profile, run: runId, repositoryId, podUid: found.podUid, resultLine: outcome.resultLine }), 'wx');
      dryRun(exec, file, 'collect-job');
      jobs.collect = createJob(exec, file, 'collect-job');
      writeJson(path.join(session, 'jobs.json'), jobs);
    });
    await step('collect', async () => {
      // D9: the collect pod's log stream starts the moment collect first finds the pod.
      const onPod = (seen) => {
        if (!pods.collect) {
          pods.collect = podWatch({ dir, role: 'collect', step: 'collect', exec, follow, pause, job: jobs.collect, found: seen, validated: validated.collect });
          early.push(['collect-worker-job-events-early', kubectl(exec, seen.context, eventsArgs(jobs.collect.name))]);
        }
        need(seen.podUid === pods.collect.podUid, 'collect', 'the collect pod changed');
        pods.collect.poll();
      };
      for (let round = 0; round < limits.collect[1]; round += 1) {
        let value;
        try {
          value = await collect({
            privateDir: dir, profile, run: runId, repositoryId, expected: { head, target, mode, pod: found.pod, podUid: found.podUid },
            resultLine: outcome.resultLine, collectJob: jobs.collect, exec, forward, pause, onPod, validated: validated.collect,
          });
        } catch (error) {
          if (!error?.notReady) throw error;
          // SessA's hand-off 4: a collect pod whose stream holds COLLECT_FAILED <step> or COLLECT_EXIT ended
          // before it served and will not serve; the step fails now, naming only the fixed step word.
          const lines = logLines(pods.collect?.streamText() ?? '');
          const failed = lines.map((line) => /^COLLECT_FAILED (\S+)$/.exec(line)?.[1]).find(Boolean);
          if (failed !== undefined) {
            throw new RouteError('collect', `the collect pod ended before it served: COLLECT_FAILED ${['metadata', 'download'].includes(failed) ? failed : 'unknown'}`);
          }
          need(!lines.some((line) => line.startsWith(END_MARKERS.collect)), 'collect', 'the collect pod ended before it served (COLLECT_EXIT)');
          await pause(limits.collect[0]);
          continue;
        }
        receipt('collect.json', value);
        collected = value;
        absent.output = value.output.status === 'ABSENT';
        // D9: after /stop the collect pod prints COLLECT_EXIT and ends; its stream and its objects are read
        // to the end before MultiKueue removes them.
        const settled = await pods.collect.settle(limits.collectEnd);
        need(value.readback === 'OK', 'collect', `the readback was refused (${value.refusal}); the output generation is ${value.output.status}`);
        need(value.output.status === 'ABSENT', 'collect', `the output generation is ${value.output.status}, not proven absent`);
        need(settled && pods.collect.complete() !== null, 'collect', 'the collect pod log stream ended without its COLLECT_EXIT line: UNKNOWN');
        // Review finding 5 (D4): an affirmative end. The stream holds exactly one end-marker line and it is COLLECT_EXIT 0
        // (143 is SIGTERM, 1 a failure; anything else is malformed).
        const ends = logLines(pods.collect.complete()).filter((line) => line.startsWith('COLLECT_EXIT'));
        need(ends.length === 1 && ends[0] === 'COLLECT_EXIT 0', 'collect', 'the collect pod log does not end with exactly one COLLECT_EXIT 0 line');
        // Review 2 finding 3 and review 3 and 4 finding C (D4): every read run made of the collect manager Job, its worker Job
        // and its pod, each by UID (discovery, the readiness read and the watch's polls), as the outcome step reads the
        // harness's. A failure any of them showed (a Job Failed: its backoffLimit is 0, so a failed pod fails the Job, and
        // MultiKueue copies that to the manager Job; a build container exit that is not 0; a pod phase Failed) fails the
        // step; an end not read (MultiKueue removed the worker Job and the pod first) is not by itself a failure.
        const seen = endsOf('collect');
        need(endFailures(seen).length === 0, 'collect', endDetail('collect', seen));
        return value;
      }
      throw new RouteError('collect', 'the collect pod did not serve in time');
    });
  } catch {
    // The failed step is in steps; cleanup and the canary check still run.
  }
  // D9: a stream still running (a step failed first) stops here; what it holds stays, and its end marker decides.
  for (const watch of Object.values(pods)) watch.stop();
  record.streams = Object.fromEntries(Object.entries(pods).map(([role, watch]) => [role, watch.summary()]));

  // Delete the input copy whenever it was staged (and, in the rehearsal, prove the output's 404 too), but only once the
  // harness pod can no longer read it (D11); otherwise keep it, say so in cleanup.json and fail the step.
  const recordFile = path.join(dir, 'input-record.json');
  if (fs.existsSync(recordFile)) {
    await step('delete', async () => {
      const staged = readJson(recordFile, 'delete');
      const [input] = [{ bucket: route.input.bucket, object: staged.object, generation: staged.generation }]
        .map((o) => routeTarget(route, `${gsUrl(o)}#${o.generation}`, 'delete'));
      const ended = harnessEnded(exec, jobs.harness, pods.harness);
      const objects = ended ? [input] : [];
      if (profile === 'rehearsal' && outcome?.resultLine) {
        const result = parseResultLine(outcome.resultLine);
        objects.push(routeTarget(route, `${gsUrl(result)}#${result.generation}`, 'delete'));
      }
      const cleanup = await deleteObjects({ objects, storage });
      if (!ended) {
        cleanup.unshift({ object: gsUrl(input), generation: input.generation, delete: null, http: null, status: 'KEPT', reason: 'harness-pod-not-terminal' });
      }
      receipt('cleanup.json', { route: ROUTE, run: runId, profile, inputRead: inputReadOf(session), objects: cleanup });
      absent.input = cleanup[0].status === 'ABSENT';
      if (cleanup.length > 1) absent.output = absent.output || cleanup[1].status === 'ABSENT';
      need(cleanup.every((entry) => entry.status === 'ABSENT'), 'delete', 'a ciphertext generation is not proven absent');
    }).catch(() => {});
  }
  // results/ exists only after an authenticated readback with every receipt check passed.
  if (fs.existsSync(path.join(dir, 'results'))) {
    await step('summary', () => {
      // Review 7: the candidate summary is written into the private dir and released to the session dir only
      // after a canary check of it (the run's canary, as the run's own canary check reads it) is PASS.
      const candidate = path.join(dir, 'summary.json');
      const answer = exec(process.execPath, [routeCanary, 'summary', '--mode', mode, '--results', path.join(dir, 'results'), '--out', candidate]);
      need(answer.status === 0, 'summary', 'route-canary.cjs summary did not write the summary');
      record.summary = /^SUMMARY (PASS|FAIL|UNKNOWN|ERROR) /.exec(answer.stdout ?? '')?.[1] ?? null;
      const checkDir = path.join(dir, 'summary-check');
      fs.mkdirSync(checkDir, { mode: 0o700 });
      const manifest = path.join(checkDir, 'summary-sources.json');
      writeJson(manifest, { sources: [{ id: 'summary', kind: 'receipt', file: candidate }] }, 'wx');
      const check = exec(process.execPath, [routeCanary, 'canary-check', '--canary-file', canary, '--sources', manifest, '--out', path.join(checkDir, 'verdict.json')]);
      record.summaryCheck = canaryLines(check);
      need(record.summaryCheck.verdict === 'PASS', 'summary', `the canary check of the candidate summary is ${record.summaryCheck.verdict}`);
      fs.copyFileSync(candidate, path.join(session, 'summary.json'), fs.constants.COPYFILE_EXCL);
    }).catch(() => {});
    await step('outcome', () => {
      // Review 3 (D4): a harness run that failed is never RUN PASS; D4 then keeps its Jobs. Review 4 finding C: its Job, worker
      // Job and pod signals are what every read run made of them so far showed (pod-cert, the wait, the D11 check), by UID.
      const seen = endsOf('harness');
      const signals = {
        manager: seen.manager, worker: seen.worker, podExit: seen.podExit, podPhase: seen.podPhase,
        streamExit: outcome.harnessExit, stepFailed: outcome.privateStepFailed.length + outcome.otherStepFailed,
        readback: collected?.readback ?? null, receiptExit: collected?.harnessExit ?? null, receiptStep: collected ? collected.failedStep : null,
        summary: record.summary ?? null,
      };
      record.outcome = { ...signals, failed: runOutcome(signals) };
      need(record.outcome.failed.length === 0, 'outcome', `the harness run did not pass: ${record.outcome.failed.join(' ')}`);
    }).catch(() => {});
  }
  if (Object.keys(jobs).length > 0) {
    await step('canary-check', async () => {
      const manifest = await canarySources({ dir, session, exec, jobs, pods, route, storage, absent, early, logging: limits.logging, pause, validated });
      const answer = exec(process.execPath, [routeCanary, 'canary-check', '--canary-file', canary, '--sources', manifest, '--out', path.join(session, 'canary-verdict.json')]);
      record.canaryCheck = canaryLines(answer);
      need(record.canaryCheck.verdict === 'PASS', 'canary-check', `the canary check verdict is ${record.canaryCheck.verdict}`);
    }).catch(() => {});
    // Review 3 and 4 finding C (D4): the canary check made the session's last reads of each route Job's manager Job, worker
    // Job and pod. A failure that any read run made of them showed (discovery, the readiness read, the watch, the D11 check,
    // those last reads too), each by UID, is never RUN PASS, so --delete-jobs then keeps the Jobs.
    await step('ends', () => {
      const ends = Object.fromEntries(Object.keys(jobs).map((role) => [role, endsOf(role)]));
      record.ends = Object.fromEntries(Object.entries(ends).map(([role, seen]) => [role, { ...seen, failed: endFailures(seen) }]));
      const failed = Object.entries(ends).filter(([, seen]) => endFailures(seen).length > 0);
      need(failed.length === 0, 'ends', failed.map(([role, seen]) => endDetail(role, seen)).join('; '));
    }).catch(() => {});
    // D4: --delete-jobs deletes the Jobs only after a PASS verdict; after a FAIL their TTL removes them.
    const passed = steps.every((entry) => entry.status === 'ok') && steps.some((entry) => entry.step === 'canary-check');
    if (deleteJobs && !passed) record.jobsKept = true;
    if (deleteJobs && passed) {
      await step('delete-jobs', () => {
        for (const job of Object.values(jobs)) {
          const options = { apiVersion: 'v1', kind: 'DeleteOptions', propagationPolicy: 'Foreground', preconditions: { uid: job.uid } };
          const answer = exec('kubectl', ['--context', MANAGER_CONTEXT, 'delete', '--raw', `/apis/batch/v1/namespaces/builds/jobs/${job.name}`, '-f', '-'],
            { input: JSON.stringify(options) });
          need(answer.status === 0, 'delete-jobs', `Job ${job.name} (UID ${job.uid}) was not deleted`);
        }
      }).catch(() => {});
    }
  }
  record.finishedAt = now();
  record.status = steps.every((entry) => entry.status === 'ok') && steps.some((entry) => entry.step === 'canary-check') ? 'PASS' : 'FAIL';
  receipt('run.json', record);
  return record;
}

// CLI ----------------------------------------------------------------------------

function parse(argv, spec) {
  const { parseArgs } = require('node:util');
  const options = {};
  for (const [name, type] of Object.entries(spec)) {
    options[name] = type === 'list' ? { type: 'string', multiple: true } : { type };
  }
  const { values, positionals } = parseArgs({ args: argv, options, allowPositionals: true, strict: true });
  return { values, positionals };
}

function storageUrl(value) {
  if (value === undefined) return STORAGE_URL;
  // A test server on the loopback interface, or the real service; never elsewhere
  // (the request carries a bearer token).
  need(value === STORAGE_URL || /^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/.test(value), 'usage', '--storage-url must be the Cloud Storage service or a loopback test server');
  return value;
}

// Each command's flags (the spec `parse` takes) and its other arguments; --help prints them from this table.
const CLI = {
  keygen: { flags: { private: 'string', run: 'string' } },
  stage: {
    flags: { private: 'string', profile: 'string', run: 'string', 'pod-uid': 'string', 'pod-cert': 'string', canary: 'string', 'storage-url': 'string' },
    operands: '<input file>...',
  },
  collect: {
    flags: {
      private: 'string', 'session-dir': 'string', profile: 'string', run: 'string', head: 'string', target: 'string',
      mode: 'string', pod: 'string', 'pod-uid': 'string', 'result-line': 'string', 'collect-job': 'string', 'collect-job-uid': 'string',
    },
  },
  delete: {
    flags: { private: 'string', 'session-dir': 'string', profile: 'string', run: 'string', 'storage-url': 'string' },
    operands: '[gs://<bucket>/<object>#<generation>...]',
  },
  'pod-cert': { flags: { job: 'string', 'job-uid': 'string', 'session-dir': 'string' } },
  'collect-job': { flags: { profile: 'string', run: 'string', 'pod-uid': 'string', 'result-line': 'string' }, operands: '< template.json' },
  run: {
    flags: {
      private: 'string', 'session-dir': 'string', profile: 'string', run: 'string', target: 'string', mode: 'string', head: 'string',
      'archive-sha256': 'string', 'scratch-gib': 'string', template: 'string', canary: 'string', 'rehearsal-from': 'string',
      control: 'string', 'delete-jobs': 'boolean',
    },
    operands: '<input file>...',
  },
};

function usage(only) {
  const lines = ['usage: private-route.cjs <command> [flags]', '       private-route.cjs [<command>] --help', 'commands:'];
  for (const [name, { flags, operands }] of Object.entries(CLI)) {
    if (only !== undefined && name !== only) continue;
    lines.push(`  ${name}${operands ? ` ${operands}` : ''}`);
    for (const [flag, type] of Object.entries(flags)) lines.push(`    --${flag}${type === 'boolean' ? '' : ` <${type === 'list' ? 'value>...' : 'value>'}`}`);
  }
  return `${lines.join('\n')}\n`;
}

const commands = {
  async keygen(argv) {
    const { values } = parse(argv, CLI.keygen.flags);
    keygen({ privateDir: values.private, run: values.run });
    console.log('KEYGEN collector.key collector.pem');
  },
  async stage(argv) {
    const { values, positionals } = parse(argv, CLI.stage.flags);
    const { route, repositoryId } = routeOf(values);
    const record = await stage({
      privateDir: values.private, profile: values.profile, run: values.run, repositoryId,
      podUid: values['pod-uid'], podCert: values['pod-cert'], files: positionals, canary: values.canary,
      storage: createStorage({ baseUrl: storageUrl(values['storage-url']) }),
    });
    console.log(`STAGED gs://${route.input.bucket}/${record.object} ${record.generation} ${record.size} ${record.sha256}`);
  },
  async collect(argv) {
    const { values } = parse(argv, CLI.collect.flags);
    const session = sessionDir(values['session-dir']);
    const { repositoryId } = routeOf(values);
    const collected = await collect({
      privateDir: values.private, profile: values.profile, run: values.run, repositoryId,
      expected: { head: values.head, target: values.target, mode: values.mode, pod: values.pod, podUid: values['pod-uid'] },
      resultLine: values['result-line'], collectJob: { name: values['collect-job'], uid: values['collect-job-uid'] },
    });
    writeJson(path.join(session, 'collect.json'), collected, 'wx');
    const { output } = collected;
    if (collected.readback === 'OK') {
      console.log(`COLLECTED ${collected.result.object} ${collected.result.generation} ${collected.sha256} harnessExit=${collected.harnessExit}`);
    } else {
      console.log(`REFUSED ${collected.result.object} ${collected.result.generation}`);
    }
    console.log(`CLEANUP ${output.object} ${output.generation} ${output.status} ${output.http ?? '-'}`);
    return collected.readback === 'OK' && output.status === 'ABSENT' ? 0 : 1;
  },
  async delete(argv) {
    const { values, positionals } = parse(argv, CLI.delete.flags);
    const session = sessionDir(values['session-dir']);
    const { route } = routeOf(values);
    let targets;
    if (positionals.length > 0) {
      targets = positionals.map((reference) => routeTarget(route, reference, 'delete'));
    } else {
      const dir = checkPrivateDir(values.private);
      targets = [];
      const collected = path.join(session, 'collect.json');
      const recorded = path.join(dir, 'input-record.json');
      if (fs.existsSync(recorded)) {
        const { object, generation } = readJson(recorded, 'delete');
        targets.push(routeTarget(route, `gs://${route.input.bucket}/${object}#${generation}`, 'delete'));
      }
      // The rehearsal session can reach theorem-build-io itself: it proves the output generation's 404 too.
      if (route.profile === 'rehearsal' && fs.existsSync(collected)) {
        const { result } = readJson(collected, 'delete');
        targets.push(routeTarget(route, `${result?.object}#${result?.generation}`, 'delete'));
      }
    }
    need(targets.length > 0, 'delete', 'nothing to delete: no objects given, no collect.json and no input-record.json');
    const cleanup = await deleteObjects({ objects: targets, storage: createStorage({ baseUrl: storageUrl(values['storage-url']) }) });
    writeJson(path.join(session, 'cleanup.json'), { route: ROUTE, run: route.run, profile: route.profile, inputRead: inputReadOf(session), objects: cleanup }, 'wx');
    for (const entry of cleanup) console.log(`CLEANUP ${entry.object} ${entry.generation} ${entry.status} ${entry.http ?? '-'}`);
    return cleanup.every((entry) => entry.status === 'ABSENT') ? 0 : 1;
  },
  async 'pod-cert'(argv) {
    const { values } = parse(argv, CLI['pod-cert'].flags);
    const session = sessionDir(values['session-dir']);
    const certFile = path.join(session, 'input.pem');
    const found = podCert({ job: { name: values.job, uid: values['job-uid'] }, certFile });
    need(found.ready, 'pod-cert', `not ready: ${found.reason}`);
    writeJson(path.join(session, 'pod-cert.json'), found, 'wx');
    console.log(`POD ${found.pod} ${found.podUid} ${found.context}`);
  },
  async 'collect-job'(argv) {
    const { values } = parse(argv, CLI['collect-job'].flags);
    const { repositoryId } = routeOf(values);
    const template = JSON.parse(fs.readFileSync(0, 'utf8'));
    console.log(JSON.stringify(collectJob({
      template, profile: values.profile, run: values.run, repositoryId, podUid: values['pod-uid'], resultLine: values['result-line'],
    })));
  },
  async run(argv) {
    const { values, positionals } = parse(argv, CLI.run.flags);
    // Refused before any call (the private profile's repository read included), as run itself refuses it.
    leakControl(values.profile, values.control);
    const session = sessionDir(values['session-dir']);
    const { repositoryId } = routeOf(values);
    const record = await run({
      privateDir: values.private, sessionDir: session, profile: values.profile, run: values.run, repositoryId,
      target: values.target, mode: values.mode, head: values.head, archiveSha256: values['archive-sha256'], scratchGiB: values['scratch-gib'],
      template: JSON.parse(fs.readFileSync(values.template, 'utf8')), files: positionals, canary: values.canary,
      rehearsalFrom: values['rehearsal-from'], control: values.control, deleteJobs: values['delete-jobs'] === true,
    });
    for (const line of runLines(record)) console.log(line);
    return record.status === 'PASS' ? 0 : 1;
  },
};

function routeOf(values) {
  const repositoryId = values.profile === 'private' ? privateRepositoryId() : undefined;
  return { route: profileRoute(values.profile, values.run, repositoryId), repositoryId };
}

function sessionDir(dir) {
  need(typeof dir === 'string' && fs.existsSync(dir) && fs.lstatSync(dir).isDirectory(), 'usage', '--session-dir must be an existing directory');
  return dir;
}

async function main(argv) {
  process.umask(0o077);
  const [command, ...rest] = argv;
  if (['--help', '-h', 'help'].includes(command) || (Object.hasOwn(commands, command) && rest.some((arg) => ['--help', '-h'].includes(arg)))) {
    process.stdout.write(usage(Object.hasOwn(commands, command) ? command : undefined));
    return 0;
  }
  if (!Object.hasOwn(commands, command)) {
    process.stderr.write(usage());
    return 64;
  }
  try {
    return (await commands[command](rest)) ?? 0;
  } catch (error) {
    // Route errors carry only a step and object names; anything else is reported by type.
    process.stderr.write(`private-route ${command}: ${error instanceof RouteError ? error.message : `${error?.code ?? error?.name ?? 'error'}`}\n`);
    return 1;
  }
}

module.exports = {
  ROUTE, AUTH_ENVELOPED_OID, STEPS, RouteError,
  profileRoute, checkPrivateDir, keygen, authEnveloped, encrypt, decrypt, tarEntries,
  createStorage, stage, collect, parseResultLine, deleteObjects, routeTarget, privateRepositoryId,
  collectJob, findWorkerPod, podCert, portForward, followLog, run, runOutcome, observeReads, runLines, canaryLines, main,
};

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
