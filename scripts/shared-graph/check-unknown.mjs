// UNKNOWN is a result, not a failure: a check could not read the population it
// needs, so it can neither pass nor fail. A check throws a CheckUnknown that
// names the check and a stable reason. Callers tell it from a CheckFailure with
// isCheckUnknown, and tests match `check`, `reason` and `detail`, never the
// message. The message starts `UNKNOWN: ` for the person who reads it and for
// callers that still test that prefix.

// A check name is dotted kebab case, as for a CheckFailure: `rows.search-index`.
const checkName = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;
// A reason is one kebab-case word group: `empty-shard`.
const reasonName = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

// Another copy of this module (a harness loaded from two paths) recognizes a
// CheckUnknown by this brand.
export const CHECK_UNKNOWN_BRAND = Symbol.for('codegraph.shared-graph.check-unknown');

function validDetail(detail) {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) throw new TypeError('CheckUnknown detail must be an object');
  for (const [key, value] of Object.entries(detail)) {
    if (typeof value !== 'string' && !Number.isFinite(value)) {
      throw new TypeError(`CheckUnknown detail ${key} must be a string or a finite number`);
    }
  }
  return Object.freeze({ ...detail });
}

export class CheckUnknown extends Error {
  /**
   * @param {string} check the check that could not decide, `<area>.<check>`
   * @param {string} reason what it could not read, in kebab case
   * @param {Readonly<Record<string, string | number>>} [detail] the table, subject, path or counts it names
   * @param {string} [text] what a person reads after `UNKNOWN: `; the reason by default
   * @param {{ cause?: unknown }} [options]
   */
  constructor(check, reason, detail = {}, text = reason, { cause } = {}) {
    if (typeof check !== 'string' || !checkName.test(check)) {
      throw new TypeError(`Check names are dotted kebab case, such as rows.search-index: ${String(check)}`);
    }
    if (typeof reason !== 'string' || !reasonName.test(reason)) {
      throw new TypeError(`CheckUnknown reasons are kebab case, such as empty-shard: ${String(reason)}`);
    }
    const frozen = validDetail(detail);
    super(`UNKNOWN: ${text}`, cause === undefined ? undefined : { cause });
    this.name = 'CheckUnknown';
    /** @type {string} */
    this.check = check;
    /** @type {string} */
    this.reason = reason;
    /** @type {Readonly<Record<string, string | number>>} */
    this.detail = frozen;
    Object.defineProperty(this, CHECK_UNKNOWN_BRAND, { value: true });
  }
}

/**
 * Whether a value is a CheckUnknown. Reads its type, never its message.
 * @param {unknown} value
 * @returns {value is CheckUnknown}
 */
export function isCheckUnknown(value) {
  return value instanceof CheckUnknown
    || (value !== null && typeof value === 'object' && value[CHECK_UNKNOWN_BRAND] === true);
}
