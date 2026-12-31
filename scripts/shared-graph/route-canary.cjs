#!/usr/bin/env node
'use strict';
// Planted-canary check and public summary for the private data route
// (INFRA-6812 t2b; rulings 102, 112 and 145). Library and CLI:
//
//   new-canary
//   sentinels --repo BARE_CLONE --commit SHA --count N --out FILE [--exclude-from PUBLIC_FILE]...
//   canary-check (--canary VALUE | --canary-file FILE) [--sentinels FILE] --sources MANIFEST --out VERDICT
//
// Nothing here prints a canary or a sentinel value, and no error message
// carries file content: every refusal is a fixed code.
const { execFileSync } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const { readFileSync, statSync, writeFileSync } = require('node:fs');
const { dirname, resolve } = require('node:path');
const { parseArgs } = require('node:util');

const CANARY = /^cgcanary-[0-9a-f]{32}$/;
// A shorter string is too likely to occur by chance in public text or in the
// base64 of the pod's input certificate.
const MIN_SENTINEL_BYTES = 12;

class RouteCanaryError extends Error {
  constructor(code, exit = 64) {
    super(code);
    this.code = code;
    this.exit = exit;
  }
}

function refuse(code, exit) {
  throw new RouteCanaryError(code, exit);
}

function newCanary() {
  return `cgcanary-${randomBytes(16).toString('hex')}`;
}

// A directory that may hold private values: owned by this user, mode 0700.
function assertPrivateDirectory(dir) {
  let stat;
  try {
    stat = statSync(dir);
  } catch {
    refuse('private-dir-missing');
  }
  if (!stat.isDirectory()) refuse('private-dir-not-directory');
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) refuse('private-dir-not-owned');
  if ((stat.mode & 0o777) !== 0o700) refuse('private-dir-not-0700');
}

// Blob paths tracked at the commit. git's stderr is discarded: it may name a path.
function trackedPaths(repo, commit) {
  let listing;
  try {
    listing = execFileSync('git', ['--git-dir', repo, 'ls-tree', '-r', '-z', '--full-tree', commit],
      { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 30 });
  } catch {
    refuse('git-ls-tree-failed', 2);
  }
  const paths = [];
  for (const record of listing.toString('utf8').split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    const [, type] = record.slice(0, tab).split(' ');
    if (type === 'blob') paths.push(record.slice(tab + 1));
  }
  return paths;
}

const byLength = (a, b) => Buffer.byteLength(b) - Buffer.byteLength(a) || (a < b ? -1 : a > b ? 1 : 0);

// Half the count from the longest tracked paths, the rest from the longest
// basenames; a string found in any public baseline text is never chosen.
function chooseSentinels(paths, count, publicTexts = []) {
  const usable = value => Buffer.byteLength(value) >= MIN_SENTINEL_BYTES && !/[\u0000-\u001f\u007f]/.test(value)
    && !publicTexts.some(text => text.includes(value));
  const ranked = list => [...new Set(list)].filter(usable).sort(byLength);
  const longPaths = ranked(paths);
  const longNames = ranked(paths.map(path => path.slice(path.lastIndexOf('/') + 1)));
  const chosen = [];
  const take = (list, limit) => {
    for (const value of list) {
      if (chosen.length >= limit) return;
      if (!chosen.includes(value)) chosen.push(value);
    }
  };
  take(longPaths, Math.ceil(count / 2));
  take(longNames, count);
  take(longPaths, count);
  if (chosen.length < count) refuse('too-few-sentinels', 2);
  return chosen;
}

function writeSentinels({ repo, commit, count, out, excludeFrom = [] }) {
  if (!/^[0-9a-f]{40}$/.test(commit ?? '')) refuse('commit-not-40-hex');
  if (!/^[1-9][0-9]{0,3}$/.test(String(count ?? ''))) refuse('count-invalid');
  if (!repo || !out) refuse('usage');
  const target = resolve(out);
  assertPrivateDirectory(dirname(target));
  const publicTexts = excludeFrom.map(file => {
    try {
      return readFileSync(file, 'utf8');
    } catch {
      return refuse('exclude-from-unreadable');
    }
  });
  const sentinels = chooseSentinels(trackedPaths(repo, commit), Number(count), publicTexts);
  try {
    writeFileSync(target, `${JSON.stringify({ version: 1, commit, sentinels })}\n`, { flag: 'wx', mode: 0o600 });
  } catch {
    refuse('out-not-written');
  }
  return sentinels.length;
}

// ---------------------------------------------------------------- canary-check

// The forms a leaked value can take in a log, an object or an object name. A
// base64 encoding depends on the needle's byte offset modulo 3 inside the
// encoded blob, so each offset has its own form: the characters that depend
// only on the needle's bytes.
function stableBase64(bytes, offset, alphabet) {
  const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString(alphabet).replace(/=+$/, '');
  return encoded.slice([0, 2, 3][offset], Math.floor((8 * (offset + bytes.length)) / 6));
}

function needleForms(needle) {
  const bytes = Buffer.from(needle, 'utf8');
  const hex = bytes.toString('hex');
  const candidates = [
    ['raw', bytes],
    ['lower', needle.toLowerCase()],
    ['upper', needle.toUpperCase()],
    ...[0, 1, 2].map(offset => [`base64-${offset}`, stableBase64(bytes, offset, 'base64')]),
    ...[0, 1, 2].map(offset => [`base64url-${offset}`, stableBase64(bytes, offset, 'base64url')]),
    ['hex', hex],
    ['hex-upper', hex.toUpperCase()],
    ['url', encodeURIComponent(needle)],
    ['url-path', encodeURI(needle)],
  ];
  const forms = [];
  for (const [form, value] of candidates) {
    const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
    if (!buffer.length) continue;
    // A form identical to an earlier one is the same search: one search, every name.
    const same = forms.find(seen => seen.bytes.equals(buffer));
    if (same) same.forms.push(form);
    else forms.push({ form, forms: [form], bytes: buffer });
  }
  return forms;
}

function countIn(haystack, needle) {
  let count = 0;
  for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + needle.length)) count++;
  return count;
}

// JSON writers (gcloud among them) escape non-ASCII and some punctuation, so a
// leak can be absent from the bytes and present once the escapes are undone.
function unescapeJsonText(text) {
  return text.replace(/\\u([0-9a-fA-F]{4})|\\(["\\/bfnrt])/g, (whole, code, simple) => {
    if (code) return String.fromCharCode(parseInt(code, 16));
    return { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }[simple];
  });
}

const SOURCE_KINDS = ['pod-log', 'cloud-logging', 'k8s-object', 'receipt', 'object-names'];
const MARKED_KINDS = ['pod-log', 'cloud-logging'];
const EMPTY_ALLOWED_KINDS = ['k8s-object', 'object-names'];

function parseJson(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

const startsSomeLine = (texts, marker) => texts.some(text =>
  String(text).split('\n').some(line => line.replace(/\r$/, '').startsWith(marker)));

// What a source must hold to count as read. Returns null when it was read, or
// the fixed reason it was not.
function unreadReason(source, text) {
  if (text.length === 0) return 'empty';
  switch (source.kind) {
    case 'pod-log':
      return source.markers.every(marker => startsSomeLine([text], marker)) ? null : 'missing-marker';
    case 'cloud-logging': {
      const parsed = parseJson(text);
      if (!parsed.ok || !Array.isArray(parsed.value)) return 'not-json';
      if (parsed.value.length === 0) return 'no-entries';
      const lines = parsed.value.flatMap(entry => [entry?.textPayload, entry?.jsonPayload?.message, entry?.jsonPayload?.log])
        .filter(value => typeof value === 'string');
      return source.markers.every(marker => startsSomeLine(lines, marker)) ? null : 'missing-marker';
    }
    case 'k8s-object': {
      const parsed = parseJson(text);
      if (!parsed.ok || parsed.value === null || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) return 'not-json';
      if (Array.isArray(parsed.value.items) && parsed.value.items.length === 0 && !source.allowEmpty) return 'no-entries';
      return null;
    }
    case 'object-names': {
      const parsed = parseJson(text);
      const names = parsed.ok && Array.isArray(parsed.value)
        ? parsed.value.filter(name => typeof name === 'string' || typeof name?.name === 'string')
        : text.split('\n').filter(line => line.trim());
      return names.length === 0 && !source.allowEmpty ? 'no-entries' : null;
    }
    default:
      return null;
  }
}

function readManifest(file) {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    refuse('manifest-invalid');
  }
  if (!manifest || !Array.isArray(manifest.sources)) refuse('manifest-invalid');
  const base = dirname(resolve(file));
  const ids = new Set();
  return manifest.sources.map(entry => {
    const { id, kind, file: sourceFile, marker, allowEmpty } = entry ?? {};
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id) || ids.has(id)) refuse('manifest-source-id');
    ids.add(id);
    if (!SOURCE_KINDS.includes(kind)) refuse('manifest-source-kind');
    if (typeof sourceFile !== 'string' || !sourceFile) refuse('manifest-source-file');
    const markers = marker === undefined ? [] : [marker].flat();
    if (!markers.every(value => typeof value === 'string' && value.length > 0)) refuse('manifest-source-marker');
    if (MARKED_KINDS.includes(kind) !== (markers.length > 0)) refuse('manifest-source-marker');
    if (allowEmpty !== undefined && (allowEmpty !== true || !EMPTY_ALLOWED_KINDS.includes(kind))) refuse('manifest-source-allow-empty');
    return { id, kind, file: resolve(base, sourceFile), markers, allowEmpty: allowEmpty === true };
  });
}

function readSentinels(file) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    refuse('sentinels-invalid');
  }
  const sentinels = parsed?.sentinels;
  if (parsed?.version !== 1 || !Array.isArray(sentinels)
    || !sentinels.every(value => typeof value === 'string' && Buffer.byteLength(value) >= MIN_SENTINEL_BYTES)) {
    refuse('sentinels-invalid');
  }
  return sentinels;
}

// The verdict names a needle by label and a source by its manifest id; it never
// holds a needle value.
function canaryCheck({ canary, sentinels = null, sources }) {
  if (!CANARY.test(canary ?? '')) refuse('canary-invalid');
  const needles = [['canary', canary], ...(sentinels ?? []).map((value, index) => [`sentinel#${index}`, value])]
    .map(([label, value]) => ({ label, forms: needleForms(value) }));
  const report = [];
  const findings = [];
  for (const source of sources) {
    let bytes = null;
    try {
      bytes = readFileSync(source.file);
    } catch {
      report.push({ id: source.id, kind: source.kind, status: 'UNKNOWN', reason: 'unreadable', bytes: 0 });
      continue;
    }
    const text = bytes.toString('utf8');
    const reason = unreadReason(source, text);
    report.push({ id: source.id, kind: source.kind, status: reason ? 'UNKNOWN' : 'READ', reason, bytes: bytes.length });
    const unescaped = unescapeJsonText(text);
    const layers = [['bytes', bytes], ...(unescaped !== text ? [['unescaped', Buffer.from(unescaped, 'utf8')]] : [])];
    for (const { label, forms } of needles) {
      for (const { form, forms: names, bytes: needle } of forms) {
        for (const [layer, haystack] of layers) {
          const count = countIn(haystack, needle);
          if (count) {
            findings.push({ source: source.id, kind: source.kind, needle: label, form, forms: names, layer, count });
            break;
          }
        }
      }
    }
  }
  const reasons = [];
  if (sources.length === 0) reasons.push('no-sources');
  if (sentinels && sentinels.length === 0) reasons.push('no-sentinels');
  if (report.some(({ status }) => status === 'UNKNOWN')) reasons.push('unread-source');
  const verdict = findings.length ? 'FAIL' : reasons.length ? 'UNKNOWN' : 'PASS';
  return {
    tool: 'route-canary canary-check', version: 1, verdict, reasons,
    canarySha256: createHash('sha256').update(canary).digest('hex'),
    sentinelCount: sentinels ? sentinels.length : null,
    forms: FORM_NAMES,
    sources: report, findings,
  };
}

const FORM_NAMES = ['raw', 'lower', 'upper', 'base64-0', 'base64-1', 'base64-2', 'base64url-0', 'base64url-1', 'base64url-2',
  'hex', 'hex-upper', 'url', 'url-path'];
const VERDICT_EXIT = { PASS: 0, FAIL: 1, UNKNOWN: 2 };

function readCanaryArgument(values) {
  if ((values.canary === undefined) === (values['canary-file'] === undefined)) refuse('usage');
  if (values.canary !== undefined) return values.canary;
  try {
    return readFileSync(values['canary-file'], 'utf8').replace(/\r?\n$/, '');
  } catch {
    return refuse('canary-file-unreadable');
  }
}

function writeNew(file, text, code) {
  try {
    writeFileSync(file, text, { flag: 'wx' });
  } catch {
    refuse(code);
  }
}

function options(args, spec) {
  try {
    return parseArgs({ args, options: spec, strict: true, allowPositionals: false }).values;
  } catch {
    return refuse('usage');
  }
}

async function main(argv, stdout = process.stdout) {
  const [command, ...args] = argv;
  switch (command) {
    case 'new-canary':
      options(args, {});
      stdout.write(`${newCanary()}\n`);
      return 0;
    case 'sentinels': {
      const values = options(args, { repo: { type: 'string' }, commit: { type: 'string' }, count: { type: 'string' },
        out: { type: 'string' }, 'exclude-from': { type: 'string', multiple: true } });
      const count = writeSentinels({ ...values, excludeFrom: values['exclude-from'] ?? [] });
      stdout.write(`SENTINELS ${count}\n`);
      return 0;
    }
    case 'canary-check': {
      const values = options(args, { canary: { type: 'string' }, 'canary-file': { type: 'string' },
        sentinels: { type: 'string' }, sources: { type: 'string' }, out: { type: 'string' } });
      if (!values.sources || !values.out) refuse('usage');
      const canary = readCanaryArgument(values);
      if (!CANARY.test(canary)) refuse('canary-invalid');
      const sentinels = values.sentinels === undefined ? null : readSentinels(values.sentinels);
      const result = canaryCheck({ canary, sentinels, sources: readManifest(values.sources) });
      writeNew(values.out, `${JSON.stringify(result, null, 2)}\n`, 'out-not-written');
      const unknown = result.sources.filter(({ status }) => status === 'UNKNOWN');
      stdout.write(`CANARY_CHECK ${result.verdict} sources=${result.sources.length} unknown=${unknown.length} `
        + `findings=${result.findings.length}\n`);
      for (const { source, needle, forms, count } of result.findings) {
        stdout.write(`FOUND ${source} ${needle} ${forms.join(',')} ${count}\n`);
      }
      for (const { id, reason } of unknown) stdout.write(`UNKNOWN_SOURCE ${id} ${reason}\n`);
      return VERDICT_EXIT[result.verdict];
    }
    default:
      return refuse('usage');
  }
}

module.exports = { CANARY, FORM_NAMES, MIN_SENTINEL_BYTES, RouteCanaryError, assertPrivateDirectory, canaryCheck,
  chooseSentinels, main, needleForms, newCanary, readManifest, readSentinels, stableBase64, trackedPaths, writeSentinels };

if (require.main === module) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => {
    if (error instanceof RouteCanaryError) {
      process.stderr.write(`route-canary: ${error.code}\n`);
      process.exitCode = error.exit;
    } else {
      // An unexpected error's message may quote input; print only its code.
      const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,40}$/.test(error.code) ? ` ${error.code}` : '';
      process.stderr.write(`route-canary: internal error${code}\n`);
      process.exitCode = 70;
    }
  });
}
