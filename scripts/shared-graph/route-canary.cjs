#!/usr/bin/env node
'use strict';
// Planted-canary check and public summary for the private data route
// (INFRA-6812 t2b; rulings 102, 112 and 145). Library and CLI:
//
//   new-canary
//     Prints cgcanary-<32 hex> from 16 random bytes. Exit 0.
//   sentinels --repo BARE_CLONE --commit SHA --count N --out FILE [--exclude-from PUBLIC_FILE]...
//     Writes N strings of the tree at SHA (half the longest paths, half the
//     longest basenames, none found in a public file) to FILE, which must not
//     exist, mode 0600, in a directory owned by this user with mode 0700.
//     Prints `SENTINELS <N>`. Exit 0; 2 when fewer than N exist or git fails.
//   canary-check (--canary VALUE | --canary-file FILE) [--sentinels FILE] --sources MANIFEST --out VERDICT
//     MANIFEST: {"sources":[{"id","kind","file","marker"?,"allowEmpty"?}]}, kind one of
//     pod-log, cloud-logging (both need a marker that must begin a line),
//     k8s-object, receipt, object-names. Writes VERDICT (must not exist).
//     Prints `CANARY_CHECK <verdict> ...`, `FOUND ...` and `UNKNOWN_SOURCE ...`.
//     Exit 0 PASS, 1 FAIL, 2 UNKNOWN.
//   summary --mode MODE --results PRIVATE_RESULTS_DIR --out SUMMARY
//     Writes SUMMARY (must not exist), the only content that leaves the route.
//     Prints `SUMMARY <status> ...`. Exit 0 when written.
//
// Every command exits 64 on bad usage or input and 70 on an internal error,
// printing only a fixed code to stderr. Nothing here prints a canary or a
// sentinel value, and no message carries file content; a sentinel is named
// `sentinel#<index>`.
const { execFileSync } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const { lstatSync, readFileSync, readdirSync, statSync, writeFileSync } = require('node:fs');
const { basename, dirname, join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { parseArgs } = require('node:util');
const { gunzipSync } = require('node:zlib');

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
    // A JSON line inside a JSON log entry is escaped twice; undo up to three levels.
    const layers = [['bytes', bytes]];
    for (let level = 1, previous = text; level <= 3; level++) {
      const unescaped = unescapeJsonText(previous);
      if (unescaped === previous) break;
      layers.push([level === 1 ? 'unescaped' : `unescaped-${level}`, Buffer.from(unescaped, 'utf8')]);
      previous = unescaped;
    }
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

// ---------------------------------------------------------------- summary

// The only content that leaves the route. Everything is read from the harness's
// own result files and kept only if it is a number at a known key, a stage name
// from the harness's declared lists, a status from a fixed set, a label whose
// every word is a word of the public harness source, or (mode cases only) a
// verdict word or boundary name that cases.mjs declares. Anything else is
// dropped and reported by key name only.
const ROUTE = 't2b-private-route-v1';
const STATUSES = ['PASS', 'FAIL', 'UNKNOWN', 'ERROR'];
const harnessDir = __dirname;

// What cases.mjs declares: its boundary names (`export const BOUNDARIES = [...]`),
// the clauses a case's state folds beside them (`export const CLAUSES = [...]`),
// its verdict words, the upper-case string literals it writes as states, and the
// number of commands its cli boundary compares (`export const CLI_COMMANDS = 13;`).
// They are read as text, so that a cases.mjs that does not load still shows
// what it declares. An unreadable declaration leaves the lists empty and the
// command count null.
function caseVocabulary() {
  let source = '';
  try {
    source = readFileSync(join(harnessDir, 'cases.mjs'), 'utf8');
  } catch {
    // Nothing declared: every case word and boundary is undeclared.
  }
  const list = (name, item) => {
    const declared = new RegExp(`^export const ${name} = \\[([^\\]]*)\\];$`, 'm').exec(source);
    return declared ? [...declared[1].matchAll(item)].map(match => match[1]) : [];
  };
  const boundaries = list('BOUNDARIES', /'([a-z][a-z-]*)'/g);
  const clauses = list('CLAUSES', /'([a-z][A-Za-z]*)'/g);
  const words = new Set([...source.matchAll(/'([A-Z][A-Z_]*)'/g)].map(match => match[1]));
  const commands = /^export const CLI_COMMANDS = ([1-9][0-9]{0,5});$/m.exec(source);
  return { boundaries, clauses, words, cliCommands: commands ? Number(commands[1]) : null };
}

async function harnessVocabulary() {
  const { declaredStages } = await import(pathToFileURL(join(harnessDir, 'stages.mjs')).href);
  const sources = [join(harnessDir, '..', 'test-shared-graph.mjs'), ...readdirSync(harnessDir)
    .filter(name => name.endsWith('.mjs') && !name.endsWith('.test.mjs')).map(name => join(harnessDir, name))];
  const words = new Set();
  for (const file of sources) {
    for (const word of readFileSync(file, 'utf8').match(/--?[A-Za-z][A-Za-z0-9_-]*|[A-Za-z][A-Za-z0-9_-]*/g) ?? []) words.add(word);
  }
  return { declaredStages, words, cases: { ...caseVocabulary(), judges: await caseJudges() } };
}

// The judges cases.mjs judges a case by (judgeTiming and judgeTimingControl, which
// time it, and judgeWork, which judges its replay work), or null when it does not
// load or export all three. Loading it loads node:sqlite, whose warning, where
// Node prints one, goes to stderr, which the route keeps private.
async function caseJudges() {
  try {
    const { judgeTiming, judgeTimingControl, judgeWork } = await import(pathToFileURL(join(harnessDir, 'cases.mjs')).href);
    return [judgeTiming, judgeTimingControl, judgeWork].every(judge => typeof judge === 'function')
      ? { judgeTiming, judgeTimingControl, judgeWork } : null;
  } catch {
    return null;
  }
}

// The stage lists a part declares for the options a route run gives it. Every
// command cluster-job.cjs emits passes `--fixture full`, except the cases
// command, whose part declares no stages; so run.mjs asks for the
// full lists; the historical control is added only for Agent Infrastructure's
// c-r2, and the summary accepts a list with or without it. A pull request's
// stage carries its number, so each list is asked for with a placeholder number
// that becomes a digit pattern. Null for a part that declares no stages. Else
// `allowed(name)`: the name is in some declared list; and `complete(names)`: the
// names are one declared list, in order, where a pull request's entry stands for
// each of the scenario's pull requests, none or many, each number once. The
// harness writes every declared stage into its ledger before the first one runs,
// so a finished ledger of any outcome is complete.
function declaredLedger(declaredStages, part) {
  const placeholder = '987654321987';
  const lists = [];
  for (const historical of [false, true]) {
    const names = declaredStages(part, { full: true, historical, pullRequests: [{ number: Number(placeholder) }] });
    if (!names) continue;
    lists.push(names.map(name => {
      if (!name.includes(placeholder)) return name;
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(placeholder, '[1-9][0-9]{0,9}');
      return new RegExp(`^${escaped}$`);
    }));
  }
  if (!lists.length) return null;
  const fits = (entry, name) => typeof name === 'string' && (typeof entry === 'string' ? entry === name : entry.test(name));
  const allowed = name => lists.some(list => list.some(entry => fits(entry, name)));
  const complete = names => lists.some(list => {
    let at = 0;
    for (const entry of list) {
      if (typeof entry === 'string') {
        if (!fits(entry, names[at])) return false;
        at += 1;
      } else {
        const numbered = new Set();
        while (at < names.length && fits(entry, names[at]) && !numbered.has(names[at])) numbered.add(names[at++]);
      }
    }
    return at === names.length;
  });
  return { allowed, complete };
}

// Members of a gzip'd tar, read in memory: nothing private is written to disk.
function tarMembers(archive) {
  const data = gunzipSync(archive);
  const members = [];
  let longName = null;
  const text = (start, length) => {
    const field = data.subarray(start, start + length);
    const end = field.indexOf(0);
    return field.subarray(0, end < 0 ? length : end).toString('utf8');
  };
  for (let offset = 0; offset + 512 <= data.length;) {
    if (data.subarray(offset, offset + 512).every(byte => byte === 0)) break;
    let size;
    if (data[offset + 124] & 0x80) {
      size = 0;
      for (let i = offset + 125; i < offset + 136; i++) size = size * 256 + data[i];
    } else {
      size = parseInt(text(offset + 124, 12).trim() || '0', 8);
    }
    const type = String.fromCharCode(data[offset + 156] || 48);
    const prefix = text(offset + 345, 155);
    const name = longName ?? (prefix ? `${prefix}/${text(offset, 100)}` : text(offset, 100));
    const body = data.subarray(offset + 512, offset + 512 + size);
    longName = null;
    if (type === 'L') longName = body.toString('utf8').replace(/\0+$/, '');
    else if (type === 'x') longName = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8'))?.[1] ?? null;
    else if (type === '0') members.push({ name, body: Buffer.from(body) });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return members;
}

// The harness parts each route mode runs, in order: the `--part` arguments of the
// command cluster-job.cjs emits for it. graph is the full-tree graph comparison;
// performance and measure-first pass --performance and no --part; c-r3 seals a
// store with --part seal and then measures --part init on it; cases runs
// cases.mjs on the merges its case list names.
const MODE_PARTS = {
  graph: ['graph'], performance: [], 'measure-first': [],
  'c-r2': ['c-r2'], allocation: ['allocation'], 'read-timing': ['read-timing'], seal: ['seal'], 'c-r3': ['seal', 'init'],
  cases: ['cases'],
};
// The comparison a mode makes beyond its stage ledgers, by where the summary
// reads its population: the graph part's row parity line in run.log, the c-r9
// verdict lines in run.log, the measure-first records, the read-timing cases,
// and the cases of cases.mjs's cases.json.
const MODE_COMPARISON = {
  graph: 'row-parity', performance: 'c-r9', 'measure-first': 'measure-first-summary.json',
  'read-timing': 'r6-timing.result.json', cases: 'cases.json',
};
const positive = value => Number.isSafeInteger(value) && value > 0;
const measured = value => typeof value === 'number' && Number.isFinite(value) && value > 0;
const scored = list => Array.isArray(list) && list.length > 0 && list.every(item => Number.isFinite(item?.p95));

// The shape of the harness result files the summary reads.
const RESULT_FILE = /^(?:[a-z0-9][a-z0-9-]*-stages\.json|seal-stage\.json|r6-timing\.result\.json|measure-first-summary\.json|cases\.json|case-[1-9][0-9]{0,5}\.json)$/;
const CASE_RECORD_FILE = /^case-([1-9][0-9]{0,5})\.json$/;

// The result files a mode's harness run writes: the stage ledger of each part that
// declares stages (run.mjs `${part}-stages.json`), seal.mjs's seal-stage.json in
// --part seal, test-shared-graph.mjs's r6-timing.result.json in --part
// read-timing, performance.mjs's measure-first-summary.json with
// --measure-first, and cases.mjs's cases.json and one case-<n>.json per case in
// --part cases. These are the only artifact names a summary may carry.
function modeResultFiles(mode, parts, ledgerParts) {
  const names = new Set([
    ...ledgerParts.map(part => `${part}-stages.json`),
    ...(parts.includes('seal') ? ['seal-stage.json'] : []),
    ...(parts.includes('read-timing') ? ['r6-timing.result.json'] : []),
    ...(mode === 'measure-first' ? ['measure-first-summary.json'] : []),
    ...(parts.includes('cases') ? ['cases.json'] : []),
  ]);
  const caseRecords = parts.includes('cases');
  return { has: name => names.has(name) || (caseRecords && CASE_RECORD_FILE.test(name)) };
}

// Result files by basename, from plain files under the results directory and
// from members of observations.tgz. Only the names in `expected` (the mode's own
// result files) are read. A file of the result shape under any other name makes
// the summary UNKNOWN, and its name is never copied: the pod chose that name, so
// it may carry private text. The same name with different bytes is ambiguous and
// is not read.
function collectResultFiles(dir, reasons, expected) {
  const found = new Map();
  const add = (name, body) => {
    if (!RESULT_FILE.test(name)) return;
    if (!expected.has(name)) {
      reasons.add('result-file-unexpected');
      return;
    }
    const seen = found.get(name);
    if (!seen) found.set(name, body);
    else if (seen !== 'ambiguous' && !seen.equals(body)) found.set(name, 'ambiguous');
  };
  const walk = current => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) {
        if (entry.name === 'observations.tgz') {
          try {
            for (const member of tarMembers(readFileSync(path))) add(basename(member.name), member.body);
          } catch {
            reasons.add('observations-unreadable');
          }
        } else if (RESULT_FILE.test(entry.name)) add(entry.name, readFileSync(path));
      }
    }
  };
  walk(dir);
  for (const [name, body] of found) {
    if (body === 'ambiguous') {
      reasons.add('ambiguous-result-file');
      found.delete(name);
    }
  }
  return found;
}

// Specs: { number }, { label }, { word }, { fields: {key: spec}, seconds? },
// { items: spec }, { keys: predicate, value: spec, undeclared? }.
const num = { number: true };
const label = { label: true };
// A verdict word cases.mjs declares; any other value is dropped and makes the summary UNKNOWN.
const word = { word: true };
const fields = (spec) => ({ fields: spec });
// Also keeps, as a timing, each other field whose name is a harness word ending in `Seconds`.
const withSeconds = (spec) => ({ fields: spec, seconds: true });
// D1: timings and the numbers that show a population was measured (caseCount) stay; other counts
// (changed, difference counts, trial counts, sizes, pair counts, page bytes, row counts) do not.
const PERFORMANCE_RECORD = fields({
  kind: label, sharedSeconds: num, stockSeconds: num, stockMedian: num, sharedMedian: num, delaySeconds: num,
  separationSeconds: num,
  bySize: { keys: key => /^[1-9][0-9]{0,5}$/.test(key), value: fields({ stockMedian: num, sharedMedian: num }) },
});
const READ_TIMING_RESULT = fields({
  limit: num, caseCount: num,
  actions: { items: fields({ action: label, p95: num,
    controls: fields({ equalP95: num, equalMedianRatio: num, delayP95: num, doubleDelayP95: num }) }) },
  nativePooled: { items: fields({ action: label, p95: num }) },
});
const CR9_LINE = fields({ stockMedian: num, sharedMedian: num });
// cases.mjs runCases: cases.json's overall state, its seal-ages state and its line per case (state, ratio,
// estimate), and case-<n>.json's record of case n (its state, each boundary's, the work, timing, ratio,
// estimate and 191a record states, and the 1.5x red control's judged state and timings). Words, `*Seconds`
// timings and ratio values stay; a label, reason, commit, file, CLI, repository or path never does.
const CASE_PART = withSeconds({ state: word });
const CASE_RATIO = withSeconds({ state: word, value: num, pairs: { items: fields({ value: num }) } });
const CASE_LINE = { state: word, ratio: CASE_RATIO, estimate: CASE_PART };
// The parts a case line copies from its record (runCases), which the summary publishes from the line.
const LINE_COPIES = Object.keys(CASE_LINE).filter(key => key !== 'state');
const CASES_SUMMARY = fields({ state: word, syncRecord: CASE_PART, sealAges: CASE_PART, cases: { items: withSeconds(CASE_LINE) } });
const CASE_RECORD = withSeconds({
  ...CASE_LINE, work: CASE_PART, timing: CASE_PART, syncRecord: CASE_PART, timingControl: withSeconds({ judged: CASE_PART }),
  boundaries: { keys: (name, { cases }) => cases.boundaries.includes(name), value: fields({ state: word }),
    undeclared: 'case-boundary-undeclared' },
});

function createSummary({ mode, vocabulary, reasons }) {
  const { words } = vocabulary;
  const caseMode = Object.hasOwn(MODE_PARTS, mode) && MODE_PARTS[mode].includes('cases');
  // Only a cases summary has `cases`, the words of its case records: other modes keep their shape.
  const summary = { route: null, run: null, mode, harnessExit: null, status: 'UNKNOWN', reasons: [], parts: [],
    timings: {}, labels: {}, ...(caseMode ? { cases: {} } : {}), dropped: [] };
  const droppedSeen = new Set();
  const drop = (file, key) => {
    const name = typeof key === 'string' && words.has(key) ? key : '(unnamed)';
    const id = `${file}\0${name}`;
    if (!droppedSeen.has(id)) {
      droppedSeen.add(id);
      summary.dropped.push({ file, key: name });
    }
  };
  // D1: every word of a label is a word of the public harness source; a number is not a word.
  const publicLabel = value => typeof value === 'string' && value.length <= 80
    && value.split(' ').every(word => words.has(word));
  const secondsKey = key => /^[a-z][A-Za-z0-9]*Seconds$/.test(key) && words.has(key);
  // Keeps what the spec allows at this node; `key` names the node for a drop.
  const pick = (file, value, spec, path, key, labelPath = path) => {
    if (spec.number) {
      if (typeof value === 'number' && Number.isFinite(value)) summary.timings[path] = value;
      else drop(file, key);
    } else if (spec.label) {
      if (publicLabel(value)) summary.labels[labelPath] = value;
      else drop(file, key);
    } else if (spec.word) {
      if (summary.cases && typeof value === 'string' && vocabulary.cases.words.has(value)) summary.cases[path] = value;
      else {
        drop(file, key);
        reasons.add('case-word-undeclared');
      }
    } else if (spec.items) {
      if (!Array.isArray(value)) return drop(file, key);
      value.forEach((item, index) => pick(file, item, spec.items, `${path}[${index}]`, key));
    } else if (spec.fields || spec.keys) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return drop(file, key);
      for (const [field, child] of Object.entries(value)) {
        const childSpec = spec.fields
          ? (Object.hasOwn(spec.fields, field) ? spec.fields[field] : spec.seconds && secondsKey(field) ? num : null)
          : (spec.keys(field, vocabulary) ? spec.value : null);
        if (!childSpec) {
          drop(file, field);
          if (spec.undeclared) reasons.add(spec.undeclared);
        } else if (childSpec.label) pick(file, child, childSpec, `${path}.${field}`, field, path);
        else pick(file, child, childSpec, `${path}.${field}`, field);
      }
    }
  };
  return { summary, drop, pick };
}

function readJson(body) {
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    return undefined;
  }
}

// cases.mjs combine: FAIL if any state is FAIL, PASS if there are states and
// every one is PASS, else UNKNOWN.
const combineCases = states => (states.includes('FAIL') ? 'FAIL'
  : states.length > 0 && states.every(state => state === 'PASS') ? 'PASS' : 'UNKNOWN');
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// The same JSON value: equal primitives, or arrays and objects whose items and keys are the same, in any key order.
const sameJson = (a, b) => {
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => sameJson(item, b[i]));
  }
  if (isRecord(a) || isRecord(b)) {
    if (!isRecord(a) || !isRecord(b) || Object.keys(a).length !== Object.keys(b).length) return false;
    return Object.keys(a).every(key => Object.hasOwn(b, key) && sameJson(a[key], b[key]));
  }
  return a === b;
};

// What the summary publishes of a timed part of a case (CASE_PART, CASE_RATIO)
// beside its state: a ratio's value and pairs, and each `*Seconds` number.
const timedNumbers = part => (isRecord(part)
  ? Object.fromEntries(Object.entries(part).filter(([key, value]) => value !== undefined
    && (key === 'value' || key === 'pairs' || key.endsWith('Seconds'))))
  : {});
// The stock and delayed shared syncs of a record's 1.5x red control, as judgeTimingControl takes them.
const controlSync = (control, arm) => ({ seconds: control?.[`${arm}Seconds`], status: control?.exits?.[arm], signal: control?.signals?.[arm] });
// Each of `keys` that `stated` holds is the judge's.
const heldAsJudged = (stated, own, keys) => keys.every(key => !Object.hasOwn(stated, key) || sameJson(stated[key], own[key]));

// A case record's copies of what its timed syncs measured must be what the
// harness's judges give on the record's own evidence: judgeTiming on its timed
// pairs (with the stock arm runCase times only with a stock CLI, where a pair has
// one) gives the timing, the ratio and the estimate, and judgeTimingControl on its
// red control's two syncs gives the control. Of each part the record holds, the
// summary publishes the numbers (timedNumbers), so they must be the judge's and
// none may be missing where the judge gives one; the timing's and estimate's
// states must be the judge's, or UNKNOWN or NOT_RUN where the judge measured
// nothing. The control's numbers and judged state, and its judged pair, rejection
// and delay where it states them, must be the judge's. The ratio's state is the
// fold's (judgedRatio). A part the record does not hold publishes nothing.
// Returns the reason a copy adds, or null.
function timedCopiesReason(record, judges) {
  if (!isRecord(record)) return null;
  if (!judges) return 'case-timing-unproved';
  const { timing, ratio, estimate, timingControl: control } = record;
  const samples = isRecord(timing) ? timing.samples : undefined;
  const stock = Array.isArray(samples) && samples.some(pair => isRecord(pair?.arms) && Object.hasOwn(pair.arms, 'stock'));
  try {
    const judged = judges.judgeTiming(samples, stock);
    const held = [[timing, judged.timing, true], [ratio, judged.ratio, false], [estimate, judged.estimate, true]]
      .filter(([stated]) => stated !== undefined);
    const parts = held.every(([stated, own, withState]) => sameJson(timedNumbers(stated), timedNumbers(own)) && (!withState
      || (own.state === 'UNKNOWN' ? ['UNKNOWN', 'NOT_RUN'].includes(stated?.state) : stated?.state === own.state)));
    let red = true;
    if (control !== undefined) {
      const own = judges.judgeTimingControl(samples, controlSync(control, 'stock'), controlSync(control, 'shared'));
      const stated = isRecord(control) ? control.judged : null;
      red = isRecord(control) && sameJson(timedNumbers(control), timedNumbers(own)) && heldAsJudged(control, own, ['rejected', 'delay'])
        && (stated === undefined || (isRecord(stated) && stated.state === own.judged.state
          && sameJson(timedNumbers(stated), {}) && heldAsJudged(stated, own.judged, ['pair'])));
    }
    return parts && red ? null : 'case-state-disagrees';
  } catch {
    return 'case-timing-unproved';
  }
}

const whole = value => Number.isSafeInteger(value) && value >= 0;
const nonEmpty = value => Array.isArray(value) && value.length > 0;
// What rows.mjs compareRows returns to runCase for a graph boundary (published,
// search populations verified, requireSearchPopulation 'verify-empty'): a count
// of each logical table, which compareRowStreams refuses to find empty, and a
// count of each search index, with its population by shard in searchRowsByShard.
const LOGICAL_TABLES = ['files', 'nodes', 'edges', 'unresolved_refs'];
const SEARCH_TABLES = ['nodes_fts', 'object_members_fts', 'object_members', 'name_segment_vocab'];

// A search index's count and populations as compareSearchIndexes writes them
// when the comparison passed: the count is positive and is the fresh index's
// population (each fresh row matched one published row); each published shard
// (main, or main and base for the reopened overlay's temp schema) has a whole
// population, zero only where searchEmptyByShard lists the shard as holding no
// visible source row; and every published row is in at least one shard, so the
// shards together hold at least the count.
function searchProved(rows, table, shards) {
  const count = rows[table];
  const populations = rows.searchRowsByShard?.[table] ?? {};
  const empty = rows.searchEmptyByShard?.[table];
  if (!positive(count) || populations.fresh !== count) return false;
  let published = 0;
  for (const shard of shards) {
    const population = populations[shard];
    if (!whole(population) || (population === 0 && !(Array.isArray(empty) && empty.includes(shard)))) return false;
    published += population;
  }
  return published >= count;
}

// Ruling 112 (reviews 6 and 7, H1): a boundary's PASS stands only on the whole
// comparison cases.mjs runCase writes beside it. A graph boundary has its row
// counts (rows.mjs compareRows): each logical table's, positive, and each search
// index's with its populations (searchProved), and its comparator control,
// which rejected one changed node of the schema the boundary compares (temp for
// the reopened overlay, else main). The CLI boundary compared the number of
// commands cases.mjs declares (CLI_COMMANDS, which runCase asserts its list
// has) with no mismatch among them; without that declaration nothing proves it.
function boundaryProved(name, part, cliCommands) {
  if (name === 'cli') return cliCommands !== null && part.commands === cliCommands && part.mismatches === 0;
  const { rows, control } = part;
  const overlay = name === 'reopened';
  return isRecord(rows) && LOGICAL_TABLES.every(table => positive(rows[table]))
    && SEARCH_TABLES.every(table => searchProved(rows, table, overlay ? ['main', 'base'] : ['main']))
    && isRecord(control) && control.rejected === true && control.published === true && control.schema === (overlay ? 'temp' : 'main');
}

// The evidence cases.mjs judgeWork writes beside its verdict, which a PASS must
// state as the judge gives it on the replay work the record keeps.
const WORK_EVIDENCE = ['attempts', 'keyedWork', 'fallback', 'wholePopulation', 'unmeasured', 'unclassified', 'replayWork', 'synthesis'];

// Ruling 112 (review 7, independent finding 3): the work clause's PASS stands
// only on the companion's replay work, judged again by cases.mjs judgeWork. The
// record keeps each replay attempt's work (replayWork) and each synthesis
// receipt (synthesis); a PASS says the replay preload ran with no error or
// missing export, so the receipts are those with the preload's. judgeWork must
// PASS them and give the evidence the record states. Without the judge, or over
// receipts it cannot read, nothing proves it.
function workProved(work, judges) {
  try {
    const receipts = [{ type: 'preload' },
      ...(Array.isArray(work.replayWork) ? work.replayWork : []).map(replay => ({ type: 'replayOverlay', work: replay })),
      ...(Array.isArray(work.synthesis) ? work.synthesis : [])];
    const own = judges.judgeWork(receipts, 0);
    return own.state === 'PASS' && WORK_EVIDENCE.every(key => sameJson(work[key], own[key]));
  } catch {
    return false;
  }
}

// Ruling 112 (review 7, independent finding 3): the ruling 191a record clause's
// PASS stands only on what cases.mjs judgeSyncRecords writes beside it: b1's
// ledger verdict (timed-run-gate.mjs syncRecordLedger) with no failure and no
// unknown over one or more timed shared syncs, each judged PASS (an empty
// enumeration is not a pass), and the ruling 191a item 3 controls, one or more,
// each rejected.
const syncRecordProved = ({ failures, unknowns, syncs, controls }) => sameJson(failures, []) && sameJson(unknowns, [])
  && nonEmpty(syncs) && syncs.every(sync => isRecord(sync) && sync.state === 'PASS')
  && nonEmpty(controls) && controls.every(control => isRecord(control) && control.rejected === true);
// The clauses whose PASS the fold proves on the evidence beside it, with the
// reason an unproved PASS adds. The ratio clause is judged again in the fold.
const CLAUSE_PROOFS = {
  work: [workProved, 'case-work-unproved'],
  syncRecord: [syncRecordProved, 'case-sync-record-unproved'],
};

// A case's state as cases.mjs runCase folds it: FAIL when its shared sync
// aborted, else combine over each boundary (BOUNDARIES) and clause (CLAUSES) it
// declares, a part NOT_RUN counting as UNKNOWN. A part that is absent or has no
// state is UNKNOWN here, and so is a boundary's PASS without the comparison
// evidence beside it (boundaryProved), and a work or ruling 191a record PASS
// without the evidence beside it (CLAUSE_PROOFS). The ratio clause's PASS or FAIL stands only on the
// evidence the harness judged it by, judged again by the harness's own judges:
// its timed pairs by judgeTiming, MEASURED with the medians the record states,
// and its 1.5x red control by judgeTimingControl from the stock and delayed
// shared syncs' times, exits and signals, rejected with the delay the record
// states. Else it is UNKNOWN. When the pairs' verdict is not the stated one, both
// count. The control's FAIL and the estimate stay informational, but every timed
// copy the record states must be the judges' (timedCopiesReason).
function foldCase(record, { boundaries, clauses, judges, cliCommands }, reasons) {
  const stateOf = (part, missing) => {
    if (isRecord(part) && typeof part.state === 'string') return part.state;
    reasons.add(missing);
    return 'UNKNOWN';
  };
  // The ratio clause's state as the harness's judges give it on the record's evidence, or null without that evidence.
  const judgedRatio = () => {
    const { timing, timingControl: control } = isRecord(record) ? record : {};
    if (!judges || timing?.state !== 'MEASURED' || control?.rejected !== true || control.judged?.state !== 'FAIL') return null;
    try {
      const judged = judges.judgeTiming(timing.samples, true);
      const red = judges.judgeTimingControl(timing.samples, controlSync(control, 'stock'), controlSync(control, 'shared'));
      const proved = judged.timing.state === 'MEASURED' && judged.ratio.pairs.every(({ value }) => measured(value))
        && judged.timing.sharedMedianSeconds === timing.sharedMedianSeconds
        && judged.timing.stockMedianSeconds === timing.stockMedianSeconds
        && red.rejected === true && red.delay === control.delay;
      return proved ? judged.ratio.state : null;
    } catch {
      return null;
    }
  };
  const copies = timedCopiesReason(record, judges);
  if (copies) reasons.add(copies);
  const states = boundaries.map((name) => {
    const part = isRecord(record?.boundaries) ? record.boundaries[name] : undefined;
    const state = stateOf(part, 'case-boundary-missing');
    if (state !== 'PASS' || boundaryProved(name, part, cliCommands)) return state;
    reasons.add('case-boundary-unproved');
    return 'UNKNOWN';
  });
  for (const name of clauses) {
    let state = stateOf(record?.[name], 'case-clause-missing');
    if (name === 'ratio' && (state === 'PASS' || state === 'FAIL')) {
      const judged = judgedRatio();
      if (judged === null) {
        reasons.add('case-timing-unproved');
        state = 'UNKNOWN';
      } else if (judged !== state) {
        reasons.add('case-state-disagrees');
        states.push(judged);
      }
    } else if (state === 'PASS' && Object.hasOwn(CLAUSE_PROOFS, name)) {
      const [proved, unproved] = CLAUSE_PROOFS[name];
      if (!proved(record[name], judges)) {
        reasons.add(unproved);
        state = 'UNKNOWN';
      }
    }
    states.push(state);
  }
  return record?.aborted ? 'FAIL' : combineCases(states);
}

// cases.mjs runCases writes cases.json (the overall state and one line per case)
// and case-<n>.json, the record of case n, for each case the list names. The
// comparison's population is the list's cases: none is UNKNOWN (ruling 112).
// Each listed case needs its record, and a record of a case the list does not
// name is not read. A state that is not a status counts as UNKNOWN. A record's
// state is the fold of its parts (foldCase), each case line's is its record's,
// and the overall state is combine over the lines: a stated state that differs
// adds a reason, and both count. The summary publishes a line's copies of its
// record's parts (LINE_COPIES: the ratio and the estimate), so each must be the
// record's, whose ratio the fold judges and whose timed copies must be the
// judges' (timedCopiesReason): a copy that differs or is missing adds the same
// reason, and a status it states counts too. Where the fold's ratio is not the
// record's, the fold already adds that reason and counts its own.
// Without the boundaries, clauses, words and CLI command count cases.mjs
// declares, nothing here is evidence.
function summarizeCases({ files, vocabulary, summary, pick, reasons, statuses, populations }) {
  const { boundaries: declared, clauses, words, cliCommands } = vocabulary.cases;
  if (!declared.length || !clauses.length || !words.size || cliCommands === null) reasons.add('case-vocabulary-unreadable');
  const status = value => (STATUSES.includes(value) ? value : 'UNKNOWN');
  const list = files.get('cases.json');
  const lines = Array.isArray(list?.cases) ? list.cases : null;
  const count = lines?.length ?? 0;
  if (files.has('cases.json')) {
    pick('cases.json', list, CASES_SUMMARY, 'cases', 'cases.json');
    if (lines) summary.timings['cases.caseCount'] = count;
    populations.set('cases.json', count > 0);
    statuses.push(status(list?.state), ...(lines ?? []).map(line => status(line?.state)));
    if (list?.state !== combineCases((lines ?? []).map(line => line?.state))) reasons.add('case-state-disagrees');
  }
  for (const [name, record] of files) {
    const index = CASE_RECORD_FILE.exec(name)?.[1];
    if (!index) continue;
    if (Number(index) > count) {
      reasons.add('result-file-unexpected');
      continue;
    }
    pick(name, record, CASE_RECORD, `case-${index}`, name);
    const folded = foldCase(record, vocabulary.cases, reasons);
    const line = lines[Number(index) - 1];
    if (record?.state !== folded || line?.state !== folded) reasons.add('case-state-disagrees');
    statuses.push(status(record?.state), folded);
    for (const key of LINE_COPIES) {
      if (sameJson(line?.[key], isRecord(record) ? record[key] : undefined)) continue;
      reasons.add('case-state-disagrees');
      statuses.push(status(line?.[key]?.state));
    }
  }
  for (let index = 1; index <= count; index++) if (!files.has(`case-${index}.json`)) reasons.add('case-record-missing');
}

async function buildSummary({ mode, results }) {
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(mode ?? '')) refuse('mode-invalid');
  let resultsStat;
  try {
    resultsStat = lstatSync(results);
  } catch {
    refuse('results-missing');
  }
  if (!resultsStat.isDirectory()) refuse('results-missing');
  const vocabulary = await harnessVocabulary();
  const reasons = new Set();
  const { summary, drop, pick } = createSummary({ mode, vocabulary, reasons });
  const statuses = [];

  // The receipt the pod packed: route, run, mode and the harness exit.
  const receipt = (() => {
    try {
      return readJson(readFileSync(join(results, 'receipt.json')));
    } catch {
      return undefined;
    }
  })();
  if (!receipt || typeof receipt !== 'object') reasons.add('receipt-missing');
  else {
    if (receipt.route === ROUTE) summary.route = ROUTE;
    else reasons.add('receipt-route');
    if (typeof receipt.run === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(receipt.run)) summary.run = receipt.run;
    else reasons.add('receipt-run');
    if (receipt.mode !== mode) reasons.add('mode-mismatch');
    if (Number.isSafeInteger(receipt.harnessExit)) {
      summary.harnessExit = receipt.harnessExit;
      // Exit 1 is a check failure; any other non-zero exit is an unmeasured result or a harness error.
      statuses.push(receipt.harnessExit === 0 ? 'PASS' : receipt.harnessExit === 1 ? 'FAIL' : 'UNKNOWN');
    } else reasons.add('harness-exit');
    if (receipt.failedStep !== null && receipt.failedStep !== undefined) statuses.push('ERROR');
  }

  // The mode's parts and the stage ledger each declared part writes. A mode this
  // file does not know has no evidence, so its summary is never PASS.
  const parts = Object.hasOwn(MODE_PARTS, mode) ? MODE_PARTS[mode] : null;
  if (!parts) reasons.add('mode-unknown');
  const declared = new Map();
  for (const part of parts ?? []) {
    const ledger = declaredLedger(vocabulary.declaredStages, part);
    if (ledger) declared.set(part, ledger);
  }
  const files = collectResultFiles(results, reasons, modeResultFiles(mode, parts ?? [], [...declared.keys()]));
  // Ruling 112 and D1: a comparison of empty populations is UNKNOWN, and a zero
  // exit in the receipt is not evidence. A summary is PASS only with every ledger
  // its mode's parts declare, each complete, and the population of the comparison
  // its mode makes (MODE_COMPARISON), read from the harness's own output.
  const ledgers = new Set();
  const populations = new Map();
  const caseFiles = new Map();
  for (const [name, body] of [...files].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const value = readJson(body);
    if (value === undefined) {
      reasons.add('result-not-json');
      continue;
    }
    const ledger = /^(.+)-stages\.json$/.exec(name);
    if (ledger) {
      const part = ledger[1];
      // A part this mode does not declare writes no ledger.
      const stageList = declared.get(part);
      if (!stageList || value?.part !== part || !Array.isArray(value.stages)) {
        drop(name, 'part');
        reasons.add('stage-ledger-invalid');
        continue;
      }
      for (const key of Object.keys(value)) if (key !== 'part' && key !== 'stages') drop(name, key);
      if (!stageList.complete(value.stages.map(stage => stage?.name))) reasons.add('stage-ledger-incomplete');
      const stages = [];
      for (const stage of value.stages) {
        for (const key of Object.keys(stage ?? {})) if (key !== 'name' && key !== 'status') drop(name, key);
        if (!stageList.allowed(stage?.name)) {
          drop(name, 'name');
          reasons.add('undeclared-stage');
          continue;
        }
        // A stage still RUNNING when the pod stopped did not finish: UNKNOWN.
        const status = stage.status === 'RUNNING' ? 'UNKNOWN' : STATUSES.includes(stage.status) ? stage.status : null;
        if (!status) {
          drop(name, 'status');
          reasons.add('stage-status-invalid');
          continue;
        }
        stages.push({ name: stage.name, status });
        statuses.push(status);
      }
      summary.parts.push({ part, stages });
      ledgers.add(part);
    } else if (name === 'seal-stage.json') {
      pick(name, value, fields({ wallMs: num }), 'seal-stage', name);
    } else if (name === 'r6-timing.result.json') {
      pick(name, value, READ_TIMING_RESULT, 'r6-timing.result', name);
      // test-shared-graph.mjs timeReads: caseCount cases, scored by action and pooled.
      populations.set(name, positive(value?.caseCount) && scored(value?.actions) && scored(value?.nativePooled));
    } else if (name === 'measure-first-summary.json') {
      pick(name, value, { items: PERFORMANCE_RECORD }, 'measure-first-summary', name);
      populations.set(name, Array.isArray(value) && value.some(record => measured(record?.sharedSeconds)
        && measured(record?.stockSeconds)));
    } else if (name === 'cases.json' || CASE_RECORD_FILE.test(name)) {
      caseFiles.set(name, value);
    }
  }
  for (const part of declared.keys()) if (!ledgers.has(part)) reasons.add('stage-ledger-missing');
  if (parts?.includes('cases')) summarizeCases({ files: caseFiles, vocabulary, summary, pick, reasons, statuses, populations });

  // run.log: only the c-r9 verdict lines and the performance summary line, and,
  // never copied, the graph comparison's row counts.
  let runLog = '';
  try {
    runLog = readFileSync(join(results, 'run.log'), 'utf8');
  } catch {
    // Not every mode needs it; the receipt and ledgers carry the status.
  }
  let cr9 = 0;
  let performanceSummary = null;
  for (const line of runLog.split('\n')) {
    const verdict = /^c-r9 (.{1,200}): (\{.*\})$/.exec(line);
    const rows = /^Logical row parity: (\{.*\})$/.exec(line);
    if (verdict) {
      const parsed = readJson(Buffer.from(verdict[2]));
      pick('run.log', parsed, CR9_LINE, `c-r9[${cr9}]`, 'c-r9');
      pick('run.log', verdict[1], label, `c-r9[${cr9}]`, 'label');
      cr9 += 1;
      // performance.mjs prints a c-r9 verdict (syncBudget's medians) for each timed sample that passed.
      if (measured(parsed?.stockMedian) && measured(parsed?.sharedMedian)) populations.set('c-r9', true);
    } else if (line.startsWith('performance summary ')) {
      performanceSummary = line.slice('performance summary '.length);
    } else if (rows) {
      // run.mjs: the shared graph's rows compared with a fresh index; its files, nodes and edges are the
      // counts the harness checks against the shared status.
      const counts = readJson(Buffer.from(rows[1]));
      const compared = positive(counts?.files) && positive(counts?.nodes) && positive(counts?.edges);
      populations.set('row-parity', (populations.get('row-parity') ?? true) && compared);
    }
  }
  if (performanceSummary !== null) {
    pick('run.log', readJson(Buffer.from(performanceSummary)), { items: PERFORMANCE_RECORD }, 'performance-summary',
      'performance summary');
  }
  const comparison = Object.hasOwn(MODE_COMPARISON, mode) ? MODE_COMPARISON[mode] : null;
  if (comparison && !populations.has(comparison)) reasons.add('comparison-evidence-missing');
  else if (comparison && !populations.get(comparison)) reasons.add('comparison-population-empty');

  summary.reasons = [...reasons].sort();
  if (reasons.size) statuses.push('UNKNOWN');
  summary.status = ['FAIL', 'ERROR', 'UNKNOWN'].find(status => statuses.includes(status))
    ?? (statuses.includes('PASS') ? 'PASS' : 'UNKNOWN');
  return summary;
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
    case 'summary': {
      const values = options(args, { mode: { type: 'string' }, results: { type: 'string' }, out: { type: 'string' } });
      if (!values.mode || !values.results || !values.out) refuse('usage');
      const summary = await buildSummary({ mode: values.mode, results: values.results });
      writeNew(values.out, `${JSON.stringify(summary, null, 2)}\n`, 'out-not-written');
      stdout.write(`SUMMARY ${summary.status} stages=${summary.parts.reduce((n, { stages }) => n + stages.length, 0)} `
        + `timings=${Object.keys(summary.timings).length} dropped=${summary.dropped.length}\n`);
      return 0;
    }
    default:
      return refuse('usage');
  }
}

module.exports = { CANARY, FORM_NAMES, MODE_PARTS, ROUTE, buildSummary, tarMembers, MIN_SENTINEL_BYTES, RouteCanaryError, assertPrivateDirectory, canaryCheck,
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
