#!/usr/bin/env node
// Read audit: every fs read, stat, listing or watch under the checkout root,
// in the main thread and in workers, and every Git child process that starts
// there or names a repository or work tree there, must map to one witness
// category:
//   tracked  a tracked file (or the kind of a directory above one) whose read
//            bytes match the checkout snapshot;
//   traced   a top-level input-trace operation with a manifest witness of the
//            same operation descriptor and digest;
//   nested   a traced operation inside a derived evaluation whose top-level
//            ancestor has such a witness;
//   allowed  an explicit allow entry with a reason ({path, op?} for an fs
//            read, {git: [arguments], path?} for a Git call), or a stamped stat
//            that found nothing or whose path's bytes a witness covers.
// Anything else fails UNRECORDED_READ with the path and operation. An empty
// inventory, an empty trace for a subject that writes one, an inventory with a
// record that names no operation or a read through a descriptor with no
// recorded path, or one whose reads under the root are all allowed, is UNKNOWN.
//
// Inputs: faults.cjs call records, including descriptor identities and bounded
// content receipts, CODEGRAPH_INPUT_TRACE lines with operation descriptors,
// manifest witnesses ({op, digest}), and snapshot {files:{<path>: <sha256>}}.
//
//   node audit-reads.mjs --root <checkout> --snapshot <json> --inventory <file|dir>...
//     --trace <jsonl> --manifest <json> [--allow <json>] [--exclude <path>]... [--subject-without-trace]
//   node audit-reads.mjs --write-snapshot <checkout> <out.json>
// Exit 0 pass, 1 UNRECORDED_READ, 2 UNKNOWN (including an input the audit
// cannot read and an option it does not know).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { CheckFailure, isCheckFailure } from './check-failure.mjs';

// fs operations that observe the tree, by name without `promises.`,
// `FileHandle.`, `Sync` or `.native`. `copyFile`, `cp` and `link` read their
// source (the recorded path): the bytes can then be read at a path outside
// the root. A watcher (`watch`, `watchFile`) reports names and changes under
// the path it watches, so it observes the tree too.
export const READ_OPS = new Map([
  ['readFile', 'content'], ['open', 'content'], ['read', 'content'], ['readv', 'content'], ['createReadStream', 'content'],
  ['openAsBlob', 'content'], ['copyFile', 'content'], ['cp', 'content'], ['link', 'content'],
  ['stat', 'kind'], ['lstat', 'kind'], ['fstat', 'kind'], ['exists', 'kind'], ['access', 'kind'], ['statfs', 'kind'],
  ['realpath', 'location'], ['readlink', 'location'],
  ['readdir', 'list'], ['opendir', 'list'], ['glob', 'list'],
  ['watch', 'watch'], ['watchFile', 'watch'],
]);
// fs operations that observe nothing of the tree: writes and descriptor or
// watcher bookkeeping (`unwatchFile` only ends a watch). An operation in
// neither set is an unrecorded read, so an fs function added to Node cannot
// pass as a write.
export const WRITE_OPS = new Set([
  'appendFile', 'chmod', 'chown', 'close', 'createWriteStream', 'fchmod', 'fchown', 'fdatasync', 'fsync', 'ftruncate',
  'futimes', 'lchmod', 'lchown', 'lutimes', 'mkdir', 'mkdtemp', 'mkdtempDisposable', 'rename', 'rm', 'rmdir', 'symlink',
  'truncate', 'unlink', 'utimes', 'write', 'writeFile', 'writev', 'unwatchFile',
]);
// Input-trace operations that witness each kind of fs read. The product
// traces only readText, kind, list and derived (InputOperation in
// src/resolution/input-reader.ts). A realpath is covered as a detection
// operation's containment probe, or by the snapshot's locations. The product
// traces no watch, and the snapshot holds no later change, so only an allow
// entry covers a watcher.
const TRACE_OPS = {
  content: new Set(['readText']),
  kind: new Set(['kind']),
  list: new Set(['list']),
  watch: new Set(),
};

export const baseOp = (op) => op === 'FileHandle.stat' ? 'fstat'
  : op.replace(/^(?:promises|FileHandle)\./, '').replace(/\.native$/, '').replace(/Sync$/, '');

// A witness is the whole operation descriptor and its digest, not a path. A
// different operation at the same path, or the same operation with another
// argument (a package name, a filter), is another witness. Trace bookkeeping
// is not part of the descriptor.
const TRACE_FIELDS = new Set(['pid', 'thread', 'threadId', 'seq', 'parent', 'recorded', 'replayed', 'digest', 'bytesDigest']);
const descriptorOf = (entry) => Object.fromEntries(Object.entries(entry)
  .filter(([key, value]) => !TRACE_FIELDS.has(key) && value !== undefined));
const canonical = (descriptor) => JSON.stringify(Object.entries(descriptor).sort(([a], [b]) => (a < b ? -1 : 1)));
function witnessKey(descriptor, digest) {
  if (typeof digest !== 'string' || digest === '') return null;
  return `${canonical(descriptor)}|${digest}`;
}

// The global Git options that name where Git acts, and the variable each sets.
const GIT_LOCATION_FLAGS = new Map([['--git-dir', 'GIT_DIR'], ['--work-tree', 'GIT_WORK_TREE']]);
// A Git call's arguments without the binary and the global `-C <dir>` options,
// and the locations it acts on: the directory it starts in, then each
// repository or work-tree location its flags or recorded variables (`env`)
// name. `-C` counts only before the subcommand, and each one is relative to
// the directory before it; a relative location is relative to the start
// directory after every `-C`, and a flag overrides the variable it sets. A
// location is unknown (undefined) when it depends on a start directory the
// record does not give (no `cwd` and no absolute `-C`).
function gitCall(record) {
  const argv = Array.isArray(record.argv) ? record.argv : [];
  let dir = typeof record.cwd === 'string' ? record.cwd : undefined;
  const named = new Map(Object.entries(record.env && typeof record.env === 'object' ? record.env : {}));
  const args = [];
  let command = false;
  for (let i = 1; i < argv.length; i++) {
    const arg = String(argv[i]);
    if (!command && (arg === '-C' || arg === '-c') && i + 1 < argv.length) {
      const value = String(argv[++i]);
      if (arg === '-c') args.push(arg, value);
      else dir = dir === undefined ? (isAbsolute(value) ? value : undefined) : resolve(dir, value);
      continue;
    }
    const equals = arg.indexOf('=');
    const flag = equals === -1 ? arg : arg.slice(0, equals);
    if (!command && GIT_LOCATION_FLAGS.has(flag) && (equals !== -1 || i + 1 < argv.length)) {
      const value = equals === -1 ? String(argv[++i]) : arg.slice(equals + 1);
      named.set(GIT_LOCATION_FLAGS.get(flag), value);
      args.push(...(equals === -1 ? [arg, value] : [arg]));
      continue;
    }
    if (!command && !arg.startsWith('-')) command = true;
    args.push(arg);
  }
  const place = (value) => (isAbsolute(value) ? value : dir === undefined ? undefined : resolve(dir, value));
  const locations = [['start', dir], ...[...named].map(([variable, value]) => [variable, place(String(value))])];
  return { args, locations };
}
const sameArgs = (a, b) => Array.isArray(a) && a.length === b.length && a.every((value, i) => value === b[i]);

/**
 * @param {{ root: string, snapshot: { files: Record<string, string> }, inventory: object[], trace: object[],
 *   manifest: object[], subjectWithoutTrace?: boolean,
 *   allow?: ({ path: string, op?: string, reason: string } | { git: string[], path?: string, reason: string })[],
 *   exclude?: string[] }} input
 */
export function auditReads({
  root, snapshot, inventory, trace, manifest, subjectWithoutTrace = false, allow = [], exclude = ['.codegraph'],
}) {
  const absoluteRoot = resolve(root);
  // A root named through a symlink is also read under its canonical path (a
  // shared checkout resolves its root with realpath), so a path under either
  // spelling is inside the root. Locations are relative to the canonical one.
  let realRoot = absoluteRoot;
  try { realRoot = realpathSync(absoluteRoot); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const roots = [...new Set([realRoot, absoluteRoot])];
  const inRoot = (path) => roots.map((base) => relative(base, path))
    // `..kit` is a directory name inside the root; only `..` and `../…` leave it.
    .find((rel) => !(rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)));
  const relativePath = (path) => (inRoot(path) ?? relative(realRoot, path)).split(sep).join('/') || '.';
  const files = snapshot?.files ?? {};
  const trackedDirs = new Set(['.']);
  for (const file of Object.keys(files)) {
    for (let dir = dirname(file); dir !== '.' && !trackedDirs.has(dir); dir = dirname(dir)) trackedDirs.add(dir);
  }
  for (const entry of allow) {
    if (typeof entry.reason !== 'string' || !entry.reason) {
      throw new TypeError(`allow entry ${entry.path ?? JSON.stringify(entry.git)} needs a reason`);
    }
  }
  const fsAllow = allow.filter((entry) => entry.git === undefined);
  const gitAllow = allow.filter((entry) => entry.git !== undefined);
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
    if (entry.recorded !== true && entry.replayed !== true) return false;
    const key = witnessKey(descriptorOf(entry), entry.digest);
    return key !== null && witnesses.has(key);
  };
  const ancestorWitnessed = (entry) => {
    const seen = new Set();
    for (let current = entry; current; current = traceBySeq.get(traceKey(current, current.parent))) {
      if (seen.has(current)) return false;
      seen.add(current);
      if (current.parent === null || current.parent === undefined) {
        return current !== entry && current.op === 'derived' && witnessed(current);
      }
    }
    return false;
  };

  // A call or content record that names no operation cannot be classified;
  // the audit leaves it out and ends UNKNOWN.
  const named = (record) => (record.kind !== 'call' && record.kind !== 'content') || typeof record.op === 'string';
  const malformed = inventory.filter((record) => !named(record)).length;

  // Each fileId identifies one observed open, including after numeric fd reuse.
  const fileKey = (record) => JSON.stringify([record.pid, readerThread(record), record.fileId, record.path]);
  const fullReads = new Map();
  const boundedReads = new Map();
  const openStats = new Map();
  for (const record of inventory) {
    if (record.fileId === undefined || !named(record)) continue;
    const key = fileKey(record);
    if (record.kind === 'content' && baseOp(record.op) === 'read' && typeof record.sha256 === 'string' &&
        Number.isSafeInteger(record.throughReadIndex)) {
      boundedReads.set(key, record);
    } else if (record.kind === 'call' && !record.threw) {
      if (baseOp(record.op) === 'readFile' && typeof record.sha256 === 'string') fullReads.set(key, record.sha256);
      if (baseOp(record.op) === 'fstat' && record.stat && typeof record.stat === 'object') {
        openStats.set(key, [...(openStats.get(key) ?? []), record.stat]);
      }
    }
  }

  // Bytes count only from a receipt the preload wrote after it saw all of them
  // (a full readFile, or a bounded read through end of file); a first chunk
  // without one is not the file's bytes.
  function completeBytes(record, op) {
    if (record.threw || record.fileId === undefined) return record.sha256;
    const key = fileKey(record);
    const receipt = boundedReads.get(key);
    if (op === 'read') {
      return receipt && Number.isSafeInteger(record.readIndex) && record.readIndex > 0 &&
        record.readIndex <= receipt.throughReadIndex ? receipt.sha256 : undefined;
    }
    if (op === 'open' || op === 'fstat') return fullReads.get(key) ?? receipt?.sha256;
    return record.sha256;
  }

  // A bounded readText that answers no bytes (src/resolution/input-reader.ts
  // readTextBytes) opens the file and stats it, then stops: the file is not a
  // regular file, or is larger than maxBytes. The same open's fstat shows which.
  const stoppedBeforeBytes = (record, entry) => (openStats.get(fileKey(record)) ?? []).some((stat) => stat.regular === false ||
    (Number.isSafeInteger(entry.maxBytes) && Number.isSafeInteger(stat.size) && stat.size > entry.maxBytes));

  const categories = { tracked: 0, traced: 0, nested: 0, allowed: 0 };
  const ignored = { outside: 0, excluded: 0, writes: 0, fd: 0 };
  const unrecorded = [];
  let population = 0;
  // Paths whose bytes a traced or nested read witnessed, and stamped stats of
  // existing paths that wait for that answer until every record is seen.
  const witnessedContent = new Set();
  const stamps = [];
  const excluded = (path) => exclude.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));

  for (const record of inventory) {
    if (record.kind !== 'call' || !named(record)) continue;
    if (record.op.startsWith('child_process.')) {
      // Git reads the tree where the preload cannot see, so a call that starts
      // inside the root, or names a repository or work tree inside it, needs
      // an allow entry for its exact arguments. An unknown location counts as
      // inside. The call's path is its first location inside the root.
      const { args, locations } = gitCall(record);
      const under = locations.map(([name, location]) => {
        const rel = location === undefined ? '' : inRoot(location);
        return rel === undefined ? undefined : { name, path: rel === '' ? '.' : rel.split(sep).join('/') };
      }).filter(Boolean);
      if (under.length === 0) { ignored.outside++; continue; }
      const acts = under.find(({ path }) => !excluded(path));
      if (!acts) { ignored.excluded++; continue; }
      const { path } = acts;
      population++;
      if (gitAllow.some((entry) => sameArgs(entry.git, args) && (entry.path === undefined || entry.path === path))) {
        categories.allowed++;
        continue;
      }
      const where = acts.name === 'start' ? 'starts in' : `${acts.name} names`;
      unrecorded.push({ path, op: record.op, thread: record.thread ?? 0, argv: args,
        reason: `git ${args.join(' ')}: a Git child process that ${where} ${path} under the root, and no allow entry names these arguments` });
      continue;
    }
    const op = baseOp(record.op);
    const observed = completeBytes(record, op);
    const classified = READ_OPS.get(op) ?? (WRITE_OPS.has(op) ? 'write' : undefined);
    const kind = op === 'fstat' && observed !== undefined ? 'content' : classified;
    if (kind === 'write') { ignored.writes++; continue; }
    if (typeof record.path !== 'string') { ignored.fd++; continue; }
    const rel = inRoot(record.path);
    if (rel === undefined) { ignored.outside++; continue; }
    const path = rel === '' ? '.' : rel.split(sep).join('/');
    if (excluded(path)) { ignored.excluded++; continue; }
    population++;
    const miss = (reason) => unrecorded.push({ path, op: record.op, thread: record.thread ?? 0, reason });
    if (kind === undefined) {
      miss('an fs operation the audit does not classify as a read or a write');
      continue;
    }

    const trackedFile = Object.hasOwn(files, path);
    if (trackedFile && kind === 'content' && observed !== undefined && observed !== files[path]) {
      miss('bytes differ from the snapshot');
      continue;
    }
    if ((trackedFile && kind === 'content' && observed !== undefined && observed === files[path]) ||
        (kind === 'kind' && !record.threw && (trackedFile || trackedDirs.has(path))) ||
        (op === 'realpath' && typeof record.resolvedPath === 'string' &&
          snapshot?.locations?.[path] === relativePath(record.resolvedPath))) {
      categories.tracked++;
      continue;
    }
    const scoped = Number.isSafeInteger(record.inputSeq);
    const reads = scoped ? [traceBySeq.get(traceKey(record, record.inputSeq))].filter(Boolean)
      : traceByPath.get(traceKey(record, path)) ?? [];
    const matches = reads.filter((entry) => {
      if (entry.path !== path) return false;
      if (scoped && (op === 'open' || op === 'fstat') && observed === undefined && !record.threw && entry.op === 'readText') {
        return entry.bytesDigest === undefined && stoppedBeforeBytes(record, entry);
      }
      if (kind === 'location') {
        // Detection's containment probe is part of its read, list or kind answer.
        return op === 'realpath' && scoped && entry.profile === 'detection' && ['readText', 'kind', 'list'].includes(entry.op);
      }
      if (!TRACE_OPS[kind].has(entry.op)) return false;
      if (kind !== 'content') return true;
      if (observed !== undefined) return entry.bytesDigest === observed;
      return record.threw === true && entry.bytesDigest === undefined;
    });
    if (matches.some((entry) => entry.parent == null && witnessed(entry))) {
      categories.traced++;
      if (kind === 'content') witnessedContent.add(path);
      continue;
    }
    if (matches.some(ancestorWitnessed)) {
      categories.nested++;
      if (kind === 'content') witnessedContent.add(path);
      continue;
    }
    const allowed = fsAllow.some((entry) => entry.path === path && (entry.op === undefined || entry.op === op));
    // A stat the product tags as a standalone invalidation stamp supplies no
    // resolver answer. It is allowed when it found nothing (it shows only an
    // absence) or when the same path's bytes are a witnessed input of this
    // run (decided after the loop). A stamp on any other path needs the
    // evidence any stat needs.
    if (op === 'stat' && record.inputSeq === 'standalone-config-stamp' && !record.threw && !allowed) {
      if (record.found === false) categories.allowed++;
      else stamps.push({ path, miss });
      continue;
    }
    if (allowed) {
      categories.allowed++;
      continue;
    }
    miss(matches.length ? 'traced, but no manifest witness for it or its derived parent' : 'no tracked file, trace entry or allow entry');
  }
  for (const { path, miss } of stamps) {
    if (witnessedContent.has(path)) categories.allowed++;
    else miss('a stamped stat of a path that exists, with no tracked file, witnessed read of its bytes or allow entry');
  }

  const report = { result: 'pass', population, categories, ignored, malformed, unrecorded };
  if (population === 0) return { ...report, result: 'unknown', reason: 'the inventory holds no read under the root' };
  if (trace.length === 0 && !subjectWithoutTrace) {
    return { ...report, result: 'unknown', reason: 'the input trace is empty; pass subjectWithoutTrace for a subject with no trace' };
  }
  if (unrecorded.length) {
    const [first] = unrecorded;
    const failure = new CheckFailure('UNRECORDED_READ', { path: first.path, subject: first.op },
      `${unrecorded.length} unrecorded read(s); first ${first.op} ${first.path}: ${first.reason}`);
    throw Object.assign(failure, { unrecorded });
  }
  if (malformed) return { ...report, result: 'unknown', reason: `${malformed} inventory record(s) name no operation` };
  if (ignored.fd) {
    return { ...report, result: 'unknown', reason: `${ignored.fd} read(s) through a descriptor with no recorded path, which the audit cannot place` };
  }
  if (categories.tracked + categories.traced + categories.nested === 0) {
    return { ...report, result: 'unknown', reason: 'no read under the root has snapshot or witness evidence; allowed reads alone prove nothing' };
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
  const locations = {};
  const absoluteRoot = realpathSync(root);
  for (const path of list.toString('utf8').split('\0').filter(Boolean).sort()) {
    try {
      files[path] = createHash('sha256').update(readFileSync(join(root, path))).digest('hex');
      locations[path] = relative(absoluteRoot, realpathSync(join(root, path))).split(sep).join('/') || '.';
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'EISDIR') throw error;
    }
  }
  writeFileSync(out, `${JSON.stringify({ root: absoluteRoot, files, locations }, null, 2)}\n`);
  return Object.keys(files).length;
}

const usage = 'usage: audit-reads.mjs --root <checkout> --snapshot <json> --inventory <file|dir>... --manifest <json> ' +
  '[--trace <jsonl>] [--allow <json>] [--exclude <path>]... [--subject-without-trace] | --write-snapshot <checkout> <out.json>';

function run(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      root: { type: 'string' }, snapshot: { type: 'string' }, inventory: { type: 'string', multiple: true },
      trace: { type: 'string' }, manifest: { type: 'string' }, allow: { type: 'string' },
      exclude: { type: 'string', multiple: true }, 'subject-without-trace': { type: 'boolean' },
      'write-snapshot': { type: 'string' },
    },
    allowPositionals: true,
    strict: true,
  });
  if (values['write-snapshot'] !== undefined) {
    if (positionals.length !== 1) throw new TypeError(`--write-snapshot needs <checkout> and one <out.json>; ${usage}`);
    const [out] = positionals;
    console.log(JSON.stringify({ snapshot: out, files: writeSnapshot(values['write-snapshot'], out) }));
    return 0;
  }
  if (positionals.length) throw new TypeError(`unexpected argument ${positionals[0]}; ${usage}`);
  for (const name of ['root', 'snapshot', 'inventory', 'manifest']) {
    if (!values[name]) throw new TypeError(`--${name} is required; ${usage}`);
  }
  try {
    const report = auditReads({
      root: values.root,
      snapshot: JSON.parse(readFileSync(values.snapshot, 'utf8')),
      inventory: readInventory(values.inventory),
      trace: values.trace ? jsonLines(values.trace) : [],
      manifest: readManifest(values.manifest),
      allow: values.allow ? JSON.parse(readFileSync(values.allow, 'utf8')) : [],
      exclude: ['.codegraph', ...(values.exclude ?? [])],
      subjectWithoutTrace: Boolean(values['subject-without-trace']),
    });
    console.log(JSON.stringify(report, null, 2));
    return report.result === 'pass' ? 0 : 2;
  } catch (error) {
    if (!isCheckFailure(error)) throw error;
    console.log(JSON.stringify({ result: 'fail', code: error.code, detail: error.detail, message: error.message,
      unrecorded: error.unrecorded }, null, 2));
    return 1;
  }
}

// Exit 1 means UNRECORDED_READ and nothing else: an input the audit cannot
// read, or an option it does not know, is UNKNOWN (exit 2) with the reason.
function main(argv) {
  try {
    return run(argv);
  } catch (error) {
    console.error(error?.stack ?? error);
    console.log(JSON.stringify({ result: 'unknown', reason: `audit-reads could not run: ${error?.message ?? String(error)}` }, null, 2));
    return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
