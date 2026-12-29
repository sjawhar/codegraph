#!/usr/bin/env node
// Read audit: every fs read, stat or listing under the checkout root, in the
// main thread and in workers, must map to one witness category:
//   tracked  a tracked file (or the kind of a directory above one) whose read
//            bytes match the checkout snapshot;
//   traced   a top-level input-trace operation with a manifest witness of the
//            same operation descriptor and digest;
//   nested   a traced operation inside a derived evaluation whose top-level
//            ancestor has such a witness;
//   allowed  an explicit allow entry with a reason.
// Anything else fails UNRECORDED_READ with the path and operation. An empty
// inventory, or an empty trace for a subject that writes one, is UNKNOWN.
//
// Inputs: faults.cjs call records, including descriptor identities and bounded
// content receipts, CODEGRAPH_INPUT_TRACE lines with operation descriptors,
// manifest witnesses ({op, digest}), and snapshot {files:{<path>: <sha256>}}.
//
//   node audit-reads.mjs --root <checkout> --snapshot <json> --inventory <file|dir>...
//     --trace <jsonl> --manifest <json> [--allow <json>] [--subject-without-trace]
//   node audit-reads.mjs --write-snapshot <checkout> <out.json>
// Exit 0 pass, 1 UNRECORDED_READ, 2 UNKNOWN.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { CheckFailure, isCheckFailure } from './check-failure.mjs';

// fs operations that observe the tree, by name without `promises.`, `Sync`
// or `.native`. Writes and watchers are outside the read population.
const READ_OPS = new Map([
  ['readFile', 'content'], ['open', 'content'], ['read', 'content'], ['createReadStream', 'content'],
  ['stat', 'kind'], ['lstat', 'kind'], ['fstat', 'kind'], ['exists', 'kind'], ['access', 'kind'], ['statfs', 'kind'],
  ['realpath', 'location'], ['readlink', 'location'],
  ['readdir', 'list'], ['opendir', 'list'], ['glob', 'list'],
]);
// Input-trace operations that witness each kind of fs read.
const TRACE_OPS = {
  content: new Set(['readText', 'readBytes', 'read']),
  kind: new Set(['kind', 'stat', 'exists']),
  location: new Set(['realpath']),
  list: new Set(['list', 'readdir']),
};

const baseOp = (op) => op.replace(/^promises\./, '').replace(/\.native$/, '').replace(/Sync$/, '');

// A witness is the whole operation descriptor and its digest, not a path. A
// different operation at the same path, or the same operation with another
// argument (a package name, a filter), is another witness. Trace bookkeeping
// is not part of the descriptor.
const TRACE_FIELDS = new Set(['pid', 'thread', 'threadId', 'seq', 'parent', 'recorded', 'digest', 'bytesDigest']);
const descriptorOf = (entry) => Object.fromEntries(Object.entries(entry)
  .filter(([key, value]) => !TRACE_FIELDS.has(key) && value !== undefined));
const canonical = (descriptor) => JSON.stringify(Object.entries(descriptor).sort(([a], [b]) => (a < b ? -1 : 1)));
function witnessKey(descriptor, digest) {
  if (typeof digest !== 'string' || digest === '') return null;
  return `${canonical(descriptor)}|${digest}`;
}

/**
 * @param {{ root: string, snapshot: { files: Record<string, string> }, inventory: object[], trace: object[],
 *   manifest: object[], subjectWithoutTrace?: boolean, allow?: { path: string, op?: string, reason: string }[],
 *   exclude?: string[] }} input
 */
export function auditReads({
  root, snapshot, inventory, trace, manifest, subjectWithoutTrace = false, allow = [], exclude = ['.codegraph'],
}) {
  const absoluteRoot = resolve(root);
  const files = snapshot?.files ?? {};
  const trackedDirs = new Set(['.']);
  for (const file of Object.keys(files)) {
    for (let dir = dirname(file); dir !== '.' && !trackedDirs.has(dir); dir = dirname(dir)) trackedDirs.add(dir);
  }
  for (const entry of allow) {
    if (typeof entry.reason !== 'string' || !entry.reason) throw new TypeError(`allow entry ${entry.path} needs a reason`);
  }
  const witnesses = new Set(manifest.map((entry) => witnessKey(descriptorOf(entry.op ?? entry), entry.digest ?? entry.answer))
    .filter((key) => key !== null));
  // seq counts per (pid, thread): each isolate has its own counter.
  const readerThread = (entry) => entry.thread ?? entry.threadId;
  const traceKey = (entry, seq) => `${entry.pid}:${readerThread(entry)}:${seq}`;
  const traceBySeq = new Map(trace.map((entry) => [traceKey(entry, entry.seq), entry]));
  const traceByPath = new Map();
  for (const entry of trace) {
    if (!Number.isSafeInteger(entry.pid) || !Number.isSafeInteger(readerThread(entry))) continue;
    const key = traceKey(entry, entry.path);
    const records = traceByPath.get(key) ?? [];
    if (records.length === 0) traceByPath.set(key, records);
    records.push(entry);
  }
  const witnessed = (entry) => {
    const key = witnessKey(descriptorOf(entry), entry.digest);
    return key !== null && witnesses.has(key);
  };
  const ancestorWitnessed = (entry) => {
    const seen = new Set();
    for (let current = entry; current; current = traceBySeq.get(traceKey(current, current.parent))) {
      if (seen.has(current)) return false;
      seen.add(current);
      if (current.parent === null || current.parent === undefined) {
        return current !== entry && current.op === 'derived' && current.recorded === true && witnessed(current);
      }
    }
    return false;
  };

  // Each fileId identifies one observed open, including after numeric fd reuse.
  const fileKey = (record) => JSON.stringify([record.pid, readerThread(record), record.fileId, record.path]);
  const fullReads = new Map();
  const boundedReads = new Map();
  for (const record of inventory) {
    if (record.fileId === undefined || typeof record.sha256 !== 'string') continue;
    const key = fileKey(record);
    if (record.kind === 'content' && record.op === 'readSync' && Number.isSafeInteger(record.throughReadIndex)) {
      boundedReads.set(key, record);
    } else if (record.kind === 'call' && baseOp(record.op) === 'readFile' && !record.threw) {
      fullReads.set(key, record.sha256);
    }
  }

  function bytesObserved(record, op) {
    if (record.threw || record.fileId === undefined) return record.sha256;
    const key = fileKey(record);
    const receipt = boundedReads.get(key);
    if (op === 'read') {
      return receipt && Number.isSafeInteger(record.readIndex) && record.readIndex <= receipt.throughReadIndex
        ? receipt.sha256 : undefined;
    }
    if (op === 'open' || op === 'fstat') return fullReads.get(key) ?? receipt?.sha256;
    return record.sha256;
  }

  const categories = { tracked: 0, traced: 0, nested: 0, allowed: 0 };
  const ignored = { outside: 0, excluded: 0, writes: 0, git: 0, fd: 0 };
  const unrecorded = [];
  let population = 0;

  for (const record of inventory) {
    if (record.kind !== 'call') continue;
    if (record.op.startsWith('child_process.')) { ignored.git++; continue; }
    const op = baseOp(record.op);
    const observed = bytesObserved(record, op);
    const kind = op === 'fstat' && observed !== undefined ? 'content' : READ_OPS.get(op);
    if (kind === undefined) { ignored.writes++; continue; }
    if (typeof record.path !== 'string') { ignored.fd++; continue; }
    const rel = relative(absoluteRoot, record.path);
    // `..kit` is a directory name inside the root; only `..` and `../…` leave it.
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) { ignored.outside++; continue; }
    const path = rel === '' ? '.' : rel.split(sep).join('/');
    if (exclude.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))) { ignored.excluded++; continue; }
    population++;
    const miss = (reason) => unrecorded.push({ path, op: record.op, thread: record.thread ?? 0, reason });

    const trackedFile = Object.hasOwn(files, path);
    if (trackedFile && kind === 'content' && observed !== undefined && observed !== files[path]) {
      miss('bytes differ from the snapshot');
      continue;
    }
    if ((trackedFile && kind === 'content' && observed !== undefined && observed === files[path]) ||
        (kind === 'kind' && (trackedFile || trackedDirs.has(path)))) {
      categories.tracked++;
      continue;
    }
    const reads = traceByPath.get(traceKey(record, path)) ?? [];
    const matches = reads.filter((entry) => TRACE_OPS[kind].has(entry.op) &&
      (kind !== 'content' || (observed === undefined
        ? record.threw === true && entry.bytesDigest === undefined
        : entry.bytesDigest === observed)));
    if (matches.some((entry) => entry.parent == null && entry.recorded === true && witnessed(entry))) {
      categories.traced++;
      continue;
    }
    if (matches.some(ancestorWitnessed)) {
      categories.nested++;
      continue;
    }
    if (allow.some((entry) => entry.path === path && (entry.op === undefined || entry.op === op))) {
      categories.allowed++;
      continue;
    }
    miss(matches.length ? 'traced, but no manifest witness for it or its derived parent' : 'no tracked file, trace entry or allow entry');
  }

  const report = { result: 'pass', population, categories, ignored, unrecorded };
  if (population === 0) return { ...report, result: 'unknown', reason: 'the inventory holds no read under the root' };
  if (trace.length === 0 && !subjectWithoutTrace) {
    return { ...report, result: 'unknown', reason: 'the input trace is empty; pass subjectWithoutTrace for a subject with no trace' };
  }
  if (unrecorded.length) {
    const [first] = unrecorded;
    throw new CheckFailure('UNRECORDED_READ', { path: first.path, subject: first.op },
      `${unrecorded.length} unrecorded read(s); first ${first.op} ${first.path}: ${first.reason}`);
  }
  return report;
}

const jsonLines = (file) => readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));

function readInventory(paths) {
  return paths.flatMap((path) => statSync(path).isDirectory()
    ? readdirSync(path).filter((name) => /^faults\.\d+\.jsonl$/.test(name)).sort().flatMap((name) => jsonLines(join(path, name)))
    : jsonLines(path));
}

function readManifest(path) {
  const value = JSON.parse(readFileSync(path, 'utf8'));
  // A base manifest.json holds its witnesses in resolutionInputs.
  const entries = Array.isArray(value) ? value : value.resolutionInputs ?? value.witnesses ?? value.reads;
  if (!Array.isArray(entries)) throw new TypeError(`${path} holds no witness array`);
  return entries;
}

/** Hashes every tracked file of a checkout's working tree. */
export function writeSnapshot(root, out) {
  const list = execFileSync('git', ['-C', root, 'ls-files', '-z', '--cached'], { encoding: 'buffer' });
  const files = {};
  for (const path of list.toString('utf8').split('\0').filter(Boolean).sort()) {
    try {
      files[path] = createHash('sha256').update(readFileSync(join(root, path))).digest('hex');
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'EISDIR') throw error;
    }
  }
  writeFileSync(out, `${JSON.stringify({ root: resolve(root), files }, null, 2)}\n`);
  return Object.keys(files).length;
}

function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      root: { type: 'string' }, snapshot: { type: 'string' }, inventory: { type: 'string', multiple: true },
      trace: { type: 'string' }, manifest: { type: 'string' }, allow: { type: 'string' },
      'subject-without-trace': { type: 'boolean' }, 'write-snapshot': { type: 'string', multiple: true },
    },
    allowPositionals: true,
    strict: false,
  });
  if (values['write-snapshot']) {
    const [root, out] = argv.slice(argv.indexOf('--write-snapshot') + 1);
    console.log(JSON.stringify({ snapshot: out, files: writeSnapshot(root, out) }));
    return 0;
  }
  for (const name of ['root', 'snapshot', 'inventory', 'manifest']) {
    if (!values[name]) { console.error(`audit-reads: --${name} is required`); return 2; }
  }
  try {
    const report = auditReads({
      root: values.root,
      snapshot: JSON.parse(readFileSync(values.snapshot, 'utf8')),
      inventory: readInventory(values.inventory),
      trace: values.trace ? jsonLines(values.trace) : [],
      manifest: readManifest(values.manifest),
      allow: values.allow ? JSON.parse(readFileSync(values.allow, 'utf8')) : [],
      subjectWithoutTrace: Boolean(values['subject-without-trace']),
    });
    console.log(JSON.stringify(report, null, 2));
    return report.result === 'pass' ? 0 : 2;
  } catch (error) {
    if (!isCheckFailure(error)) throw error;
    console.log(JSON.stringify({ result: 'fail', code: error.code, detail: error.detail, message: error.message }, null, 2));
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
