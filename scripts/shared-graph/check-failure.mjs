// One failure type for every shared-graph harness check. Each check throws a
// CheckFailure with one stable code, and every self-control matches that code,
// never the message: scramble-check-message.cjs replaces messages in the
// self-control runs to prove it.
import { AssertionError } from 'node:assert';

/**
 * @typedef {'PARSED_FILES'|'MISSING_DEFINITION'|'BYTE_MISMATCH'|'ROW_MISMATCH'|'NOT_INDEXED'|'WRONG_DATABASE'|
 *   'PHYSICAL_ID_MISMATCH'|'STALE_READ'|'FALSE_REFUSAL'|'UNRECORDED_READ'|'STANDALONE_DIFF'|'CONFIG_ACCESS'|
 *   'FORK_PATCH_MISSING'|'READ_BUDGET'|'ALLOCATION_BUDGET'|'SYNC_BUDGET'|'WRITE_BUDGET'|'MISSING_REFUSAL'|'SYNC_ABORTED'} CheckCode
 * @typedef {{ subject?: string, table?: string, path?: string }} CheckDetail
 */

/** @type {readonly CheckCode[]} */
export const CHECK_CODES = Object.freeze([
  'PARSED_FILES', 'MISSING_DEFINITION', 'BYTE_MISMATCH', 'ROW_MISMATCH', 'NOT_INDEXED', 'WRONG_DATABASE',
  'PHYSICAL_ID_MISMATCH', 'STALE_READ', 'FALSE_REFUSAL', 'UNRECORDED_READ', 'STANDALONE_DIFF', 'CONFIG_ACCESS',
  'FORK_PATCH_MISSING', 'READ_BUDGET', 'ALLOCATION_BUDGET', 'SYNC_BUDGET', 'WRITE_BUDGET', 'MISSING_REFUSAL', 'SYNC_ABORTED',
]);

const codes = new Set(CHECK_CODES);
const detailKeys = new Set(['subject', 'table', 'path']);
// A check name is dotted kebab case: `<area>.<check>`, e.g. `rows.physical-ids`.
const checkName = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;

// The CJS message scrambler cannot import this ES module, so it recognizes a
// CheckFailure by this brand and installs its hook under the second symbol.
export const CHECK_FAILURE_BRAND = Symbol.for('codegraph.shared-graph.check-failure');
const scrambleHook = Symbol.for('codegraph.shared-graph.scramble-check-message');

function validCode(code) {
  if (!codes.has(code)) throw new TypeError(`Unknown check code: ${String(code)}`);
  return code;
}

function validCheck(check) {
  if (typeof check !== 'string' || !checkName.test(check)) {
    throw new TypeError(`Check names are dotted kebab case, such as rows.physical-ids: ${String(check)}`);
  }
  return check;
}

function validDetail(detail) {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) throw new TypeError('Check detail must be an object');
  for (const [key, value] of Object.entries(detail)) {
    if (!detailKeys.has(key)) throw new TypeError(`Unknown check detail key: ${key}`);
    if (typeof value !== 'string') throw new TypeError(`Check detail ${key} must be a string`);
  }
  return Object.freeze({ ...detail });
}

export class CheckFailure extends Error {
  /**
   * @param {CheckCode} code
   * @param {CheckDetail} [detail]
   * @param {string} [message]
   * @param {{ check?: string, cause?: unknown }} [options]
   */
  constructor(code, detail = {}, message = code, options = {}) {
    validCode(code);
    const frozen = validDetail(detail);
    const check = options.check === undefined ? null : validCheck(options.check);
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'CheckFailure';
    /** @type {CheckCode} */
    this.code = code;
    /** @type {Readonly<CheckDetail>} */
    this.detail = frozen;
    /** @type {string | null} */
    this.check = check;
    Object.defineProperty(this, CHECK_FAILURE_BRAND, { value: true });
    const scramble = globalThis[scrambleHook];
    if (typeof scramble === 'function') scramble(this);
  }
}

/**
 * @param {unknown} error
 * @param {CheckCode} [code]
 * @returns {error is CheckFailure}
 */
export function isCheckFailure(error, code) {
  const branded = error instanceof CheckFailure || (error !== null && typeof error === 'object' && error[CHECK_FAILURE_BRAND] === true);
  return branded && (code === undefined || error.code === code);
}

// How test-shared-graph.mjs ends a run that threw: the stack, then for a
// CheckFailure one stderr line `Harness check failure: {code, check, detail}`.
// Returns the exit code (1 a named failure, 2 anything else). A reader of the
// harness's output (check-repair.mjs, sync-memory.test.mjs) reads that line
// back with readHarnessStops from the child's stderr, the stream written here.
const harnessStop = 'Harness check failure: ';
export function reportHarnessStop(error) {
  console.error(error?.stack ?? error);
  if (!isCheckFailure(error)) return 2;
  console.error(`${harnessStop}${JSON.stringify({ code: error.code, check: error.check, detail: error.detail })}`);
  return 1;
}

/**
 * The named stops in a harness child's stderr, in order; a line whose JSON or
 * code is not a CheckFailure's is left out.
 * @param {string} stderr
 * @returns {{ code: CheckCode, check: string | null, detail: CheckDetail }[]}
 */
export function readHarnessStops(stderr) {
  return stderr.split('\n').filter((line) => line.startsWith(harnessStop)).map((line) => {
    try { return JSON.parse(line.slice(harnessStop.length)); } catch { return undefined; }
  }).filter((entry) => codes.has(entry?.code));
}

const registry = new Map();

/**
 * Declares one distinct check. The same name always carries the same code.
 * @param {string} check
 * @param {CheckCode} code
 */
export function defineCheck(check, code) {
  validCheck(check);
  validCode(code);
  const existing = registry.get(check);
  if (existing !== undefined && existing !== code) throw new TypeError(`Check ${check} already uses ${existing}`);
  registry.set(check, code);
  /** @param {CheckDetail} [detail] @param {string} [message] */
  const fail = (detail = {}, message = `${check}: ${code}`) => new CheckFailure(code, detail, message, { check });
  return Object.freeze({
    check,
    code,
    fail,
    /** @param {unknown} condition @param {CheckDetail} [detail] @param {string} [message] */
    assert(condition, detail, message) {
      if (!condition) throw fail(detail, message);
    },
  });
}

function expected(code, check) {
  return `CheckFailure ${code}${check ? ` from ${check}` : ''}`;
}

function matchFailure(threw, error, code, check) {
  validCode(code);
  if (!threw) {
    throw new AssertionError({ message: `Expected ${expected(code, check)}; nothing was thrown`, operator: 'expectCheckFailure' });
  }
  if (!isCheckFailure(error)) {
    const kind = error !== null && typeof error === 'object' ? error.constructor?.name ?? 'object' : typeof error;
    throw new AssertionError({
      message: `Expected ${expected(code, check)}; got ${kind}`, actual: error, operator: 'expectCheckFailure',
    });
  }
  if (error.code !== code || (check !== undefined && error.check !== check)) {
    throw new AssertionError({
      message: `Expected ${expected(code, check)}; got ${expected(error.code, error.check)}`,
      actual: error, operator: 'expectCheckFailure',
    });
  }
  return error;
}

/**
 * Runs a self-control and returns its CheckFailure. Never reads the message.
 * @param {() => unknown} fn
 * @param {CheckCode} code
 * @param {{ check?: string }} [options]
 * @returns {CheckFailure}
 */
export function expectCheckFailure(fn, code, { check } = {}) {
  let threw = false;
  let error;
  try { fn(); } catch (caught) { threw = true; error = caught; }
  return matchFailure(threw, error, code, check);
}

/**
 * @param {() => Promise<unknown>} fn
 * @param {CheckCode} code
 * @param {{ check?: string }} [options]
 * @returns {Promise<CheckFailure>}
 */
export async function expectCheckFailureAsync(fn, code, { check } = {}) {
  let threw = false;
  let error;
  try { await fn(); } catch (caught) { threw = true; error = caught; }
  return matchFailure(threw, error, code, check);
}
