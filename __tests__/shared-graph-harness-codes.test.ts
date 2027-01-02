/**
 * The shared-graph harness names each failure with a stable code (INFRA-6812 D and E).
 *
 * `scripts/test-shared-graph.mjs` and `scripts/shared-graph/*.mjs` throw a
 * `CheckFailure` from each check. Every self-control expects the check's name
 * and code through `expectCheckFailure`, and never reads the message. A control
 * that matched message text broke when the text changed. Worse, an unrelated
 * error with similar text could take the place of the failure it waited for.
 *
 * The first part reads the harness sources and rejects any control that matches
 * message text. Its fail-first control is the set of message pins that the exact
 * fork base (802b43b1) and the rejected offer (5533f3d2) had.
 *
 * The second part runs the harness's own checks on a real indexed fixture, in a
 * child process whose check messages are scrambled. It also covers the physical
 * row IDs: two indexes can hold the same logical rows with different
 * `nodes.rowid` or `edges.id` values. The logical comparison accepts them, but
 * the row order of an order-dependent read changes. The physical comparison
 * runs only between independent indexes of an unchanged checkout.
 *
 * Vitest unit tests of the harness (`scripts/shared-graph/*.test.mjs`) are
 * outside the rule: some of them test the text a person reads.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import ts from 'typescript';

const ROOT = path.resolve(__dirname, '..');
const HARNESS_DIR = path.join(ROOT, 'scripts', 'shared-graph');
const ENTRY = path.join(ROOT, 'scripts', 'test-shared-graph.mjs');
const BIN = path.join(ROOT, 'dist', 'bin', 'codegraph.js');
const SCRAMBLER = path.join(HARNESS_DIR, 'scramble-check-message.cjs');
// The module that implements the expectation helpers may call them with variables.
const HELPERS = 'scripts/shared-graph/check-failure.mjs';

type Kind = 'regexp-expectation' | 'message-expectation' | 'assert-expectation' | 'message-comparison' | 'loose-expectation';
interface Finding { file: string; line: number; kind: Kind }
interface Named { file: string; line: number; code: string; check: string }
interface Scan { findings: Finding[]; expectations: Named[]; definitions: Named[] }

const CHECK_NAME = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;
const COMPARISONS = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken,
]);
const STRING_TESTS = new Set(['includes', 'startsWith', 'endsWith', 'match', 'matchAll', 'search', 'indexOf', 'lastIndexOf', 'localeCompare']);
const PATTERN_TESTS = new Set(['test', 'exec', 'match', 'matchAll', 'search', 'includes']);

/** `error.message` used as an operand of a comparison or a text match, not only printed or rethrown. */
function comparesMessage(node: ts.PropertyAccessExpression, source: ts.SourceFile): boolean {
  const parent = node.parent;
  if (ts.isBinaryExpression(parent)) return COMPARISONS.has(parent.operatorToken.kind);
  if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
    return STRING_TESTS.has(parent.name.text) && ts.isCallExpression(parent.parent);
  }
  if (ts.isCallExpression(parent) && parent.arguments.some((argument) => argument === node)) {
    const called = parent.expression;
    if (ts.isPropertyAccessExpression(called)) {
      return PATTERN_TESTS.has(called.name.text) || /^(?:assert|expect)\b/.test(called.getText(source));
    }
    return ts.isIdentifier(called) && (called.text === 'assert' || called.text === 'expect');
  }
  return ts.isSwitchStatement(parent);
}

function scan(file: string, text: string, codes: ReadonlySet<string>): Scan {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const result: Scan = { findings: [], expectations: [], definitions: [] };
  const line = (node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const literal = (node: ts.Node | undefined) =>
    node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined;
  const helpers = file === HELPERS;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = node.expression.getText(source);
      const [, second, third] = node.arguments;
      if (/^(?:assert|strict)\.(?:throws|rejects)$/.test(name)) {
        const regexp = second && (ts.isRegularExpressionLiteral(second)
          || (ts.isNewExpression(second) && second.expression.getText(source) === 'RegExp'));
        const message = second && ts.isObjectLiteralExpression(second)
          && second.properties.some((property) => property.name?.getText(source) === 'message');
        result.findings.push({ file, line: line(node),
          kind: regexp ? 'regexp-expectation' : message ? 'message-expectation' : 'assert-expectation' });
      } else if (name === 'expectCheckFailure' || name === 'expectCheckFailureAsync') {
        const code = literal(second);
        const property = third && ts.isObjectLiteralExpression(third) ? third.properties.find((candidate) =>
          ts.isPropertyAssignment(candidate) && candidate.name.getText(source) === 'check') : undefined;
        const check = property && ts.isPropertyAssignment(property) ? literal(property.initializer) : undefined;
        if (code && codes.has(code) && check && CHECK_NAME.test(check)) result.expectations.push({ file, line: line(node), code, check });
        else if (!helpers) result.findings.push({ file, line: line(node), kind: 'loose-expectation' });
      } else if (name === 'defineCheck') {
        const check = literal(node.arguments[0]);
        const code = literal(second);
        if (check && code && codes.has(code) && CHECK_NAME.test(check)) result.definitions.push({ file, line: line(node), code, check });
        else if (!helpers) result.findings.push({ file, line: line(node), kind: 'loose-expectation' });
      }
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'message' && comparesMessage(node, source)) {
      result.findings.push({ file, line: line(node), kind: 'message-comparison' });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return result;
}

function harnessFiles(): string[] {
  return [ENTRY, ...fs.readdirSync(HARNESS_DIR)
    .filter((name) => name.endsWith('.mjs') && !name.endsWith('.test.mjs'))
    .sort().map((name) => path.join(HARNESS_DIR, name))];
}

async function checkCodes(): Promise<Set<string>> {
  const { CHECK_CODES } = await import(pathToFileURL(path.join(HARNESS_DIR, 'check-failure.mjs')).href);
  expect(Array.isArray(CHECK_CODES) && CHECK_CODES.length > 0, 'UNKNOWN: CHECK_CODES lists no code').toBe(true);
  return new Set<string>(CHECK_CODES);
}

// Message pins copied verbatim from the exact fork base and the rejected offer.
// The rule must reject each one, or a clean scan of the converted harness proves nothing.
const BASE_PINS: Array<[string, Kind, string]> = [
  ['802b43b1 scripts/test-shared-graph.mjs:213', 'message-expectation',
    "  assert.throws(() => assertIndexedPointPlan(forcedScan, nodes, 'nodes', ['id'], 'forced scan control'),\n"
    + '    { message: /^c-r6 forced scan control:/ });'],
  ['802b43b1 scripts/test-shared-graph.mjs:320', 'message-expectation',
    '    assert.throws(() => assertReadBudget([[control, controlP95]]), { message: /delay control: p95 ratio .* exceeds 1\\.5$/ });'],
  ['802b43b1 scripts/test-shared-graph.mjs:373', 'message-expectation',
    "      assert.throws(() => equalBytes(first, changed, 'CLI byte comparator control', 'control'), { message: /^CLI byte comparator control/ });"],
  ['802b43b1 scripts/test-shared-graph.mjs:379', 'message-expectation',
    '      assert.throws(() => checkHit(missing.stdout), { message: /^UNKNOWN: impact did not show the distinct definitions/ });'],
  ['802b43b1 scripts/shared-graph/rows.mjs:165', 'message-expectation',
    "    assert.throws(() => compareRows(expected, db, 'main', 'control', { only: [table] }), {\n"
    + '      message: new RegExp(`^control: ${table} payload mismatch`),\n    });'],
  ['802b43b1 scripts/shared-graph/acceptance.mjs:70', 'message-expectation',
    "  assert.throws(() => expectParses(checkout, full.paths, [], 'full-parse control'), { message: /^full-parse control:/ });"],
  ['802b43b1 scripts/shared-graph/acceptance.mjs:75', 'message-expectation',
    '    assert.throws(() => allocationBudget(controlBytes, size, 0), { message: /^c-r1: / });'],
  ['802b43b1 scripts/shared-graph/performance.mjs:406', 'message-expectation',
    '      assert.throws(() => syncBudget(control.stock, control.shared), { message: /^c-r9: shared median/ });'],
  ['5533f3d2 scripts/test-shared-graph.mjs:149', 'regexp-expectation',
    '  assert.throws(() => checkAmbiguous(withoutDefinition.stdout), /impact did not show both definitions/);'],
  ['5533f3d2 scripts/test-shared-graph.mjs:150', 'message-expectation',
    "  assert.throws(() => equalBytes(sample, withoutDefinition, 'missing definition control', scratch), {\n"
    + '    message: /^missing definition control: CLI byte mismatch/,\n  });'],
  ['5533f3d2 scripts/test-shared-graph.mjs:306', 'regexp-expectation',
    'assert.throws(() => noParses(traces[0]), /parse trace recorded [1-9]\\d* files/);'],
  ['5533f3d2 scripts/shared-graph/rows.mjs:97', 'assert-expectation',
    "      assert.throws(() => compareRows(expected, shared, 'temp', 'control'), { code: 'ROW_MISMATCH', table });"],
  ['message compared after a catch', 'message-comparison',
    'try { syncBudget(a, b); } catch (error) { if (!/^c-r9: shared median/.test(error.message)) throw error; }'],
  ['message matched by assert', 'message-comparison', 'assert.match(error.message, /^c-r1: /);'],
  ['message prefix', 'message-comparison', "const rejected = error.message.startsWith('c-r6');"],
  ['message equality', 'message-comparison', "if (error.message === 'missing definition control') return;"],
  ['validator function instead of the helper', 'assert-expectation',
    "assert.throws(() => f(), (error) => error instanceof CheckFailure && error.code === 'ROW_MISMATCH');"],
  ['expectation without a check name', 'loose-expectation', "expectCheckFailure(() => compareRows(a, b, 'main', 'x'), 'ROW_MISMATCH');"],
  ['expectation with an unknown code', 'loose-expectation', "expectCheckFailure(() => f(), 'NOT_A_CODE', { check: 'rows.payload' });"],
  ['expectation with a computed code', 'loose-expectation', "expectCheckFailure(() => f(), code, { check: 'rows.payload' });"],
];

// Printing or rethrowing a message is not a comparison (cgroup.mjs:39, performance.mjs:419, run.mjs:331).
const ALLOWED = [
  'throw unknown(error.message);',
  'failures.push(`${label}: ${error.message}`);',
  'console.log(error.message);',
  "expectCheckFailure(() => compareRows(a, b, 'main', 'x'), 'ROW_MISMATCH', { check: 'rows.payload' });",
];

describe('shared-graph harness controls name stable codes', () => {
  it('rejects every message pin the exact base and the rejected offer had', async () => {
    const codes = await checkCodes();
    for (const [origin, kind, text] of BASE_PINS) {
      expect(scan('pin.mjs', text, codes).findings.map((finding) => finding.kind), origin).toEqual([kind]);
    }
    for (const text of ALLOWED) expect(scan('allowed.mjs', text, codes).findings, text).toEqual([]);
  });

  it('finds no message pin in the harness, and each control names a check its module defines', async () => {
    const codes = await checkCodes();
    const files = harnessFiles();
    const scans = files.map((file) => scan(path.relative(ROOT, file).split(path.sep).join('/'), fs.readFileSync(file, 'utf8'), codes));
    expect(scans.flatMap((result) => result.findings)).toEqual([]);

    // An empty finding list over files that hold no control would also pass: count what the scan saw.
    const expectations = scans.flatMap((result) => result.expectations);
    const perFile = new Map<string, number>();
    for (const { file } of expectations) perFile.set(file, (perFile.get(file) ?? 0) + 1);
    for (const file of ['scripts/test-shared-graph.mjs', 'scripts/shared-graph/rows.mjs', 'scripts/shared-graph/acceptance.mjs',
      'scripts/shared-graph/performance.mjs', 'scripts/shared-graph/controls.mjs']) {
      expect(perFile.get(file) ?? 0, `UNKNOWN: no control found in ${file}`).toBeGreaterThan(0);
    }

    const defined = new Map<string, string>();
    for (const { check, code, file, line } of scans.flatMap((result) => result.definitions)) {
      expect(defined.has(check), `${check} is defined again at ${file}:${line}`).toBe(false);
      defined.set(check, code);
    }
    for (const { check, code, file, line } of expectations) {
      expect(defined.get(check), `${file}:${line} expects ${check}`).toBe(code);
    }
    const checks = new Set(expectations.map(({ check }) => check));
    for (const check of ['harness.point-plan', 'harness.point-plan-database', 'harness.read-budget', 'harness.ambiguous-definitions',
      'rows.cli-bytes', 'rows.payload', 'rows.physical-ids', 'acceptance.parse-trace', 'acceptance.allocation-budget',
      'performance.sync-budget']) {
      expect(checks.has(check), `no harness control expects ${check}`).toBe(true);
    }
  });
});

const BRANCH = 'shared-graph-fixture';
const REPO = 'example.invalid/codegraph/shared-fixture';

interface Captured { status: number | null; stdout: string; stderr: string }
interface Outcome { name: string; ok: boolean; error?: string; code?: string; check?: string; table?: string; kept?: boolean; counts?: unknown }

// Runs in a child process with the message scrambler preloaded. It only imports
// harness modules and the built dist/, and records one outcome per control.
const CHILD = String.raw`
import assert, { AssertionError } from 'node:assert/strict';
import { chmodSync, copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const [inputFile, outputFile] = process.argv.slice(2);
const input = JSON.parse(readFileSync(inputFile, 'utf8'));
const at = (file) => new URL(file, input.harness).href;
const { expectCheckFailure } = await import(at('check-failure.mjs'));
const { compareRows, comparePhysicalIds, checkPhysicalIds, compareStreams } = await import(at('rows.mjs'));
const { expectParses, allocationBudget } = await import(at('acceptance.mjs'));
const { syncBudget } = await import(at('performance.mjs'));
const { checkAmbiguousImpact, assertReadBudget, checkPointPlans } = await import(input.entry);
const require = createRequire(import.meta.url);
const { DatabaseConnection } = require(join(input.dist, 'db', 'index.js'));
const { QueryBuilder } = require(join(input.dist, 'db', 'queries.js'));

const outcomes = [];
function record(name, body) {
  try { outcomes.push({ name, ok: true, ...(body() ?? {}) }); }
  catch (error) { outcomes.push({ name, ok: false, error: String(error?.stack ?? error) }); }
}
// The label is in the message the check would print; a scrambled message no longer holds it.
function fails(name, body, code, check, label) {
  record(name, () => {
    const error = expectCheckFailure(body, code, { check });
    return { code: error.code, check: error.check, table: error.detail?.table, kept: String(error.message).includes(label) };
  });
}
function refused(name, expectation) {
  record(name, () => {
    let thrown;
    try { expectation(); } catch (error) { thrown = error; }
    assert(thrown instanceof AssertionError, name + ': expected the failure matcher to reject the control');
    assert.equal(thrown.operator, 'expectCheckFailure');
    assert(thrown.actual, name + ': failure matcher saw no decoy exception');
  });
}
const stream = ({ status, stdout, stderr }) => ({ status, stdout: Buffer.from(stdout, 'base64'), stderr: Buffer.from(stderr, 'base64') });
const copy = (from, name) => {
  const to = join(input.scratch, name);
  copyFileSync(from, to);
  chmodSync(to, 0o600);
  return to;
};
const open = (file) => new DatabaseSync(file, { readOnly: true });
const freshA = open(input.freshA);
const freshB = open(input.freshB);

const parsed = readFileSync(input.trace, 'utf8').split('\n').filter(Boolean).map((line) => resolve(input.checkout, decodeURIComponent(line)));
record('parse trace: fresh index parsed its files', () => {
  expectParses(input.checkout, parsed, ['src/caller.test.ts', 'src/caller.ts', 'src/core.ts'], 'fresh parse');
});
fails('parse trace: full-parse control', () => expectParses(input.checkout, parsed, [], 'full-parse control'),
  'PARSED_FILES', 'acceptance.parse-trace', 'full-parse control');
refused('parse trace: wrong code refused', () => expectCheckFailure(() => expectParses(input.checkout, parsed, [], 'wrong code control'),
  'MISSING_DEFINITION', { check: 'acceptance.parse-trace' }));

const locations = ['src/caller.ts:3', 'src/core.ts:4'];
record('definitions: fresh impact shows both definitions', () => { checkAmbiguousImpact(Buffer.from(input.impact), 'fixtureAmbiguous', locations); });
const missing = JSON.parse(input.impact);
missing.definitions.pop();
fails('definitions: missing definition control', () => checkAmbiguousImpact(Buffer.from(JSON.stringify(missing)), 'fixtureAmbiguous', locations),
  'MISSING_DEFINITION', 'harness.ambiguous-definitions', 'fixtureAmbiguous');

const [queryA, queryB] = input.queries.map(stream);
record('bytes: independent fresh oracles agree', () => { compareStreams(queryA, queryB, 'fresh oracles'); });
fails('bytes: stdout control', () => compareStreams(queryA, { ...queryA, stdout: Buffer.concat([queryA.stdout, Buffer.from('\n')]) }, 'stdout control'),
  'BYTE_MISMATCH', 'rows.cli-bytes', 'stdout control');
fails('bytes: stderr control', () => compareStreams(queryA, { ...queryA, stderr: Buffer.from('warning\n') }, 'stderr control'),
  'BYTE_MISMATCH', 'rows.cli-bytes', 'stderr control');
fails('bytes: exit status control', () => compareStreams(queryA, { ...queryA, status: 1 }, 'exit status control'),
  'BYTE_MISMATCH', 'rows.cli-bytes', 'exit status control');

record('rows: independent fresh oracles agree', () => ({ counts: compareRows(freshA, freshB, 'main', 'fresh oracles') }));
const payload = copy(input.freshB, 'payload-control.db');
{
  const db = new DatabaseSync(payload);
  assert.equal(db.prepare("UPDATE nodes SET signature = 'control payload' WHERE rowid = (SELECT min(rowid) FROM nodes)").run().changes, 1);
  db.close();
}
const payloadDb = open(payload);
fails('rows: payload control', () => compareRows(freshA, payloadDb, 'main', 'payload control', { only: ['nodes'] }),
  'ROW_MISMATCH', 'rows.payload', 'payload control');
refused('rows: a row mismatch does not stand in for a byte mismatch', () => expectCheckFailure(
  () => compareRows(freshA, payloadDb, 'main', 'decoy control', { only: ['nodes'] }), 'BYTE_MISMATCH', { check: 'rows.cli-bytes' }));

record('physical IDs: the harness zero-difference check and its mutants', () => ({
  counts: checkPhysicalIds(freshA, input.baseDb, input.scratch, 'fixtureAmbiguous'),
}));
record('physical IDs: both untouched fresh arms match the base', () => ({
  counts: [comparePhysicalIds(freshA, input.baseDb), comparePhysicalIds(freshB, input.baseDb)],
}));
const mutant = (name, sql) => {
  const file = copy(input.baseDb, name);
  const db = new DatabaseSync(file);
  assert.equal(db.prepare(sql).run().changes, 1, 'UNKNOWN: ' + name + ' changed no row');
  db.close();
  return file;
};
const moved = mutant('rowid-mutant.db', "UPDATE nodes SET rowid = (SELECT max(rowid) FROM nodes) + 1 "
  + "WHERE rowid = (SELECT min(rowid) FROM nodes WHERE name = 'fixtureAmbiguous')");
const renumbered = mutant('edge-id-mutant.db', 'UPDATE edges SET id = (SELECT max(id) FROM edges) + 1 WHERE id = (SELECT min(id) FROM edges)');
const removed = mutant('edge-removed.db', 'DELETE FROM edges WHERE id = (SELECT min(id) FROM edges)');
for (const [label, file, table] of [['rowid mutant', moved, 'nodes'], ['edge-id mutant', renumbered, 'edges']]) {
  record('physical IDs: logical comparison accepts the ' + label, () => {
    const db = open(file);
    try { return { counts: compareRows(freshA, db, 'main', label) }; } finally { db.close(); }
  });
  fails('physical IDs: ' + label, () => comparePhysicalIds(freshA, file, label), 'PHYSICAL_ID_MISMATCH', 'rows.physical-ids', label);
}
refused('physical IDs: wrong code refused', () => expectCheckFailure(() => comparePhysicalIds(freshA, moved, 'wrong code'),
  'ROW_MISMATCH', { check: 'rows.physical-ids' }));
refused('physical IDs: wrong check refused', () => expectCheckFailure(() => comparePhysicalIds(freshA, moved, 'wrong check'),
  'PHYSICAL_ID_MISMATCH', { check: 'rows.payload' }));
fails('physical IDs: a logical difference is not a physical one', () => comparePhysicalIds(freshA, removed, 'removed edge'),
  'ROW_MISMATCH', 'rows.physical-correspondence', 'removed edge');
refused('physical IDs: a logical difference does not stand in', () => expectCheckFailure(
  () => comparePhysicalIds(freshA, removed, 'removed edge decoy'), 'PHYSICAL_ID_MISMATCH', { check: 'rows.physical-ids' }));
refused('physical IDs: an unrelated exception does not stand in', () => expectCheckFailure(
  () => comparePhysicalIds(freshA, join(input.scratch, 'absent', 'codegraph.db'), 'absent base'), 'PHYSICAL_ID_MISMATCH', { check: 'rows.physical-ids' }));

record('budgets: reads within budget pass', () => { assertReadBudget([['read', 1.2]]); });
fails('budgets: read delay control', () => assertReadBudget([['read delay control', 1.6]]), 'READ_BUDGET', 'harness.read-budget', 'read delay control');
record('budgets: empty read population is unknown', () => { assert.throws(() => assertReadBudget([]), AssertionError); });
record('budgets: allocation within budget passes', () => { allocationBudget(1024, 1024 * 1024 * 1024, 0); });
fails('budgets: allocation control', () => allocationBudget(9 * 1024 * 1024, 1024 * 1024 * 1024, 0),
  'ALLOCATION_BUDGET', 'acceptance.allocation-budget', 'c-r1');
record('budgets: sync within budget passes', () => { syncBudget([2, 2, 2], [1, 1, 1], 3); });
fails('budgets: sync control', () => syncBudget([1, 1, 1], [2, 2, 2], 3), 'SYNC_BUDGET', 'performance.sync-budget', 'c-r9');
record('budgets: empty sync population is unknown', () => { assert.throws(() => syncBudget([], [], 0), AssertionError); });

record('point plans: real attachment with forced scan and wrong-database controls', () => {
  const attached = DatabaseConnection.openShared(input.overlay, input.baseDb);
  try { checkPointPlans(attached.getDb(), QueryBuilder, { symbol: 'fixtureAnchor', file: 'src/core.ts' }, input.baseDb); }
  finally { attached.close(); }
});
payloadDb.close();
freshB.close();
freshA.close();
writeFileSync(outputFile, JSON.stringify(outcomes, null, 2));
`;

describe('shared-graph harness checks on a real fixture, with scrambled messages', () => {
  let root = '';
  let outcomes: Outcome[] = [];
  let scrambled: Array<{ check?: string; code?: string }> = [];

  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-harness-codes-')));
    const source = path.join(root, 'source');
    const checkout = path.join(root, 'checkout');
    const sharedXdg = path.join(root, 'shared-config');
    const store = path.join(sharedXdg, 'codegraph', 'a'.repeat(64));
    const scratch = path.join(root, 'scratch');
    fs.mkdirSync(scratch);
    const arm = (label: string, shared = false): NodeJS.ProcessEnv => {
      const home = path.join(root, `home-${label}`);
      fs.mkdirSync(path.join(home, 'tmp'), { recursive: true });
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
        TMPDIR: path.join(home, 'tmp'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
        LANG: 'C.UTF-8', NO_COLOR: '1', CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_DIR: `.codegraph-${label}` };
      for (const name of ['CODEGRAPH_SHARED_CONFIG', 'CODEGRAPH_SHARED_DIR', 'CODEGRAPH_TRACE_PARSE',
        'CODEGRAPH_SCRAMBLE_CHECK_MESSAGE', 'NODE_OPTIONS']) delete env[name];
      if (shared) {
        const dir = path.join(sharedXdg, 'codegraph');
        env.XDG_CONFIG_HOME = sharedXdg;
        fs.mkdirSync(dir, { recursive: true });
        env.CODEGRAPH_SHARED_CONFIG = path.join(dir, 'shared.json');
        fs.writeFileSync(env.CODEGRAPH_SHARED_CONFIG, JSON.stringify({
          store, repositories: [{ repo: REPO, defaultBranch: BRANCH, sourceClone: source }],
        }));
      }
      return env;
    };
    const builder = arm('builder', true);
    const run = (command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Captured => {
      const result = spawnSync(command, args, { cwd, env, timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
      const captured = { status: result.status, stdout: (result.stdout ?? Buffer.alloc(0)).toString('base64'),
        stderr: (result.stderr ?? Buffer.alloc(0)).toString('base64') };
      if (result.status !== 0) {
        throw new Error(`${command} ${args.join(' ')} exited ${result.status ?? result.signal}: ${result.stdout}${result.stderr}${result.error ?? ''}`);
      }
      return captured;
    };
    const git = (cwd: string, ...args: string[]) =>
      Buffer.from(run('git', ['-c', 'core.hooksPath=/dev/null', ...args], cwd, builder).stdout, 'base64').toString().trim();
    const cli = (args: string[], env: NodeJS.ProcessEnv) => run(process.execPath, [BIN, ...args], checkout, env);

    // The harness's public fixture (scripts/test-shared-graph.mjs fixture(), sparse).
    git(root, 'init', '--initial-branch', BRANCH, source);
    fs.mkdirSync(path.join(source, 'src'));
    fs.writeFileSync(path.join(source, 'src', 'core.ts'), [
      'export function fixtureLeaf(value: number) { return value + 1; }',
      'export function fixtureAnchor() { return fixtureLeaf(2); }',
      'export function fixtureUnresolved() { return unknownFixtureTarget(); }',
      'export function fixtureAmbiguous() { return fixtureAnchor(); }', ''].join('\n'));
    fs.writeFileSync(path.join(source, 'src', 'caller.ts'), [
      'import { fixtureAnchor } from "./core";',
      'export function fixtureCaller() { return fixtureAnchor(); }',
      'export function fixtureAmbiguous() { return fixtureCaller(); }', ''].join('\n'));
    fs.writeFileSync(path.join(source, 'src', 'caller.test.ts'), [
      'import { fixtureCaller } from "./caller";',
      'export function fixtureTest() { return fixtureCaller() === 3; }', ''].join('\n'));
    git(source, 'add', '--all');
    git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Public shared graph fixture');
    git(source, 'remote', 'add', 'origin', `https://${REPO}.git`);
    git(source, 'worktree', 'add', '--detach', checkout, git(source, 'rev-parse', 'HEAD'));
    const gitDir = git(checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    fs.mkdirSync(path.join(gitDir, 'info'), { recursive: true });
    fs.writeFileSync(path.join(gitDir, 'info', 'exclude'), '/.codegraph-*/\n');

    // Unchanged checkout: the base and two independent fresh indexes of the same tree.
    cli(['base', 'build', '--repo', REPO], { ...builder, CODEGRAPH_SHARED_DIR: store });
    const generation = fs.readFileSync(path.join(store, REPO, 'newest'), 'utf8').trim();
    const baseDb = path.join(store, REPO, 'bases', generation, 'codegraph.db');
    const trace = path.join(root, 'fresh-a.parse');
    fs.writeFileSync(trace, '');
    const freshA = arm('fresh-a');
    const freshB = arm('fresh-b');
    cli(['init', '--yes', '--local-only'], { ...freshA, CODEGRAPH_TRACE_PARSE: trace });
    cli(['init', '--yes', '--local-only'], freshB);
    const impact = Buffer.from(cli(['impact', 'fixtureAmbiguous', '--json'], freshA).stdout, 'base64').toString();
    const queries = [freshA, freshB].map((env) => cli(['query', 'fixtureAnchor', '--json'], env));

    // A populated overlay, as the harness has when it checks point plans.
    const shared = arm('shared', true);
    cli(['init', '--yes', '--local-only'], shared);
    const core = path.join(checkout, 'src', 'core.ts');
    fs.writeFileSync(core, fs.readFileSync(core, 'utf8').replace('return value + 1', 'return value + 2'));
    fs.writeFileSync(path.join(checkout, 'src', 'untracked.ts'), 'export function fixtureUntracked() { return unresolvedFixtureAddition(); }\n');
    cli(['sync'], shared);
    const overlayDir = path.join(checkout, '.codegraph-shared');
    const overlays = fs.readdirSync(overlayDir).filter((name) => /^overlay-.+\.db$/.test(name));
    expect(overlays.length, 'UNKNOWN: shared sync left no single overlay').toBe(1);

    const input = path.join(root, 'child-input.json');
    const output = path.join(root, 'child-output.json');
    const child = path.join(root, 'child.mjs');
    const log = path.join(root, 'scrambled.jsonl');
    fs.writeFileSync(child, CHILD);
    fs.writeFileSync(input, JSON.stringify({
      harness: pathToFileURL(`${HARNESS_DIR}${path.sep}`).href, entry: pathToFileURL(ENTRY).href, dist: path.join(ROOT, 'dist'),
      checkout, trace, impact, queries, scratch, baseDb, overlay: path.join(overlayDir, overlays[0]!),
      freshA: path.join(checkout, '.codegraph-fresh-a', 'codegraph.db'), freshB: path.join(checkout, '.codegraph-fresh-b', 'codegraph.db'),
    }));
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', child, input, output], {
      cwd: root, timeout: 120_000, encoding: 'utf8',
      env: { ...process.env, NODE_OPTIONS: `--require ${JSON.stringify(SCRAMBLER)}`, CODEGRAPH_SCRAMBLE_CHECK_MESSAGE: JSON.stringify({ log }) },
    });
    expect(result.status, `child exited ${result.status ?? result.signal}: ${result.stdout}${result.stderr}`).toBe(0);
    outcomes = JSON.parse(fs.readFileSync(output, 'utf8'));
    scrambled = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  }, 300_000);

  afterAll(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  const outcome = (name: string): Outcome => {
    const found = outcomes.find((candidate) => candidate.name === name);
    expect(found, `UNKNOWN: the child recorded no outcome for ${name}`).toBeDefined();
    expect(found!.ok, name).toBe(true);
    expect(found!.error ?? '', name).toBe('');
    return found!;
  };
  const failure = (name: string, code: string, check: string, table?: string) => {
    const found = outcome(name);
    expect([found.code, found.check, found.table], name).toEqual([code, check, table]);
    // The message no longer holds the check's own label: the control passed on the code alone.
    expect(found.kept, `${name}: message was not scrambled`).toBe(false);
  };

  it('records an outcome for every control and fails none', () => {
    expect(outcomes.length).toBeGreaterThan(20);
    expect(outcomes.filter((candidate) => !candidate.ok)).toEqual([]);
  });

  it('detects a genuine fresh parse trace by its code', () => {
    outcome('parse trace: fresh index parsed its files');
    failure('parse trace: full-parse control', 'PARSED_FILES', 'acceptance.parse-trace');
    outcome('parse trace: wrong code refused');
  });

  it('detects a missing definition in real impact output by its code', () => {
    outcome('definitions: fresh impact shows both definitions');
    failure('definitions: missing definition control', 'MISSING_DEFINITION', 'harness.ambiguous-definitions');
  });

  it('detects a byte mismatch in stdout, stderr or exit status by its code', () => {
    outcome('bytes: independent fresh oracles agree');
    for (const name of ['bytes: stdout control', 'bytes: stderr control', 'bytes: exit status control']) {
      failure(name, 'BYTE_MISMATCH', 'rows.cli-bytes');
    }
  });

  it('detects a row payload mismatch, and a row mismatch does not stand in for a byte mismatch', () => {
    outcome('rows: independent fresh oracles agree');
    failure('rows: payload control', 'ROW_MISMATCH', 'rows.payload', 'nodes');
    outcome('rows: a row mismatch does not stand in for a byte mismatch');
  });

  it('rejects physical row IDs that the logical comparison accepts, on the unchanged fixture only', () => {
    const controlled = outcome('physical IDs: the harness zero-difference check and its mutants');
    expect(controlled.counts).toMatchObject({
      nodes: expect.any(Number), edges: expect.any(Number),
      mutants: [
        { table: 'nodes', code: 'PHYSICAL_ID_MISMATCH', check: 'rows.physical-ids' },
        { table: 'edges', code: 'PHYSICAL_ID_MISMATCH', check: 'rows.physical-ids' },
      ],
    });
    const { counts } = outcome('physical IDs: both untouched fresh arms match the base');
    const { nodes, edges } = controlled.counts as { nodes: number; edges: number };
    expect(nodes).toBeGreaterThan(0);
    expect(edges).toBeGreaterThan(0);
    expect(counts).toEqual([{ nodes, edges }, { nodes, edges }]);
    for (const [label, table] of [['rowid mutant', 'nodes'], ['edge-id mutant', 'edges']] as const) {
      outcome(`physical IDs: logical comparison accepts the ${label}`);
      failure(`physical IDs: ${label}`, 'PHYSICAL_ID_MISMATCH', 'rows.physical-ids', table);
    }
    failure('physical IDs: a logical difference is not a physical one', 'ROW_MISMATCH', 'rows.physical-correspondence', 'edges');
    for (const name of ['physical IDs: wrong code refused', 'physical IDs: wrong check refused',
      'physical IDs: a logical difference does not stand in', 'physical IDs: an unrelated exception does not stand in']) {
      outcome(name);
    }
  });

  it('detects read, allocation and sync budget failures by their codes', () => {
    for (const name of ['budgets: reads within budget pass', 'budgets: allocation within budget passes', 'budgets: sync within budget passes']) {
      outcome(name);
    }
    failure('budgets: read delay control', 'READ_BUDGET', 'harness.read-budget');
    failure('budgets: allocation control', 'ALLOCATION_BUDGET', 'acceptance.allocation-budget');
    failure('budgets: sync control', 'SYNC_BUDGET', 'performance.sync-budget');
    outcome('budgets: empty read population is unknown');
    outcome('budgets: empty sync population is unknown');
  });

  it('runs the point-plan controls on a real populated attachment', () => {
    outcome('point plans: real attachment with forced scan and wrong-database controls');
  });

  it('scrambled the message of each failure it expected', () => {
    // A preload that never ran leaves no log, and every control above would still pass.
    const seen = new Set(scrambled.map(({ check, code }) => `${check} ${code}`));
    for (const pair of ['acceptance.parse-trace PARSED_FILES', 'harness.ambiguous-definitions MISSING_DEFINITION',
      'rows.cli-bytes BYTE_MISMATCH', 'rows.payload ROW_MISMATCH', 'rows.physical-ids PHYSICAL_ID_MISMATCH',
      'rows.physical-correspondence ROW_MISMATCH', 'harness.read-budget READ_BUDGET', 'acceptance.allocation-budget ALLOCATION_BUDGET',
      'performance.sync-budget SYNC_BUDGET', 'harness.point-plan NOT_INDEXED', 'harness.point-plan-database WRONG_DATABASE']) {
      expect(seen.has(pair), `the scrambler logged no ${pair}`).toBe(true);
    }
  });
});
