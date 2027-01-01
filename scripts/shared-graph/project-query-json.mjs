// `query --json` prints each result node's build time as `node.updatedAt`, so
// two independent indexes of the same tree print different bytes. These
// helpers remove exactly that member's bytes for standalone accounting and
// offer comparisons. c-r2's raw stream comparison (`--part parity`) never uses
// them: the fork CLI already omits the field there (decision 61).
import { isDeepStrictEqual } from 'node:util';
import { CheckFailure } from './check-failure.mjs';

const subject = 'query --json';
const mismatch = (message) => new CheckFailure('BYTE_MISMATCH', { subject }, message);

// The bytes a JSON number can hold: digits, sign, decimal point and exponent.
const numberBytes = new Set(Buffer.from('0123456789+-.eE', 'latin1'));

// A byte scanner over the UTF-8 output. JSON's structural bytes are ASCII and
// never occur inside a multibyte sequence, so byte offsets are exact spans.
class Scanner {
  constructor(bytes) {
    this.bytes = bytes;
    this.pos = 0;
  }

  fail(message) {
    throw mismatch(`${message} at byte ${this.pos}`);
  }

  ws() {
    while (this.pos < this.bytes.length && [0x20, 0x09, 0x0a, 0x0d].includes(this.bytes[this.pos])) this.pos++;
  }

  expect(byte) {
    if (this.bytes[this.pos] !== byte) this.fail(`expected ${String.fromCharCode(byte)}`);
    this.pos++;
  }

  string() {
    const start = this.pos;
    this.expect(0x22);
    while (this.pos < this.bytes.length) {
      const byte = this.bytes[this.pos++];
      if (byte === 0x5c) this.pos++;
      else if (byte === 0x22) {
        try { return JSON.parse(this.bytes.subarray(start, this.pos).toString('utf8')); }
        catch { this.fail('invalid string'); }
      } else if (byte < 0x20) this.fail('control byte in string');
    }
    return this.fail('unterminated string');
  }

  // Reads the run of number bytes and validates it as a whole, so each byte is
  // decoded once: decoding the rest of the output for every number was
  // quadratic in the output size.
  number() {
    const start = this.pos;
    while (this.pos < this.bytes.length && numberBytes.has(this.bytes[this.pos])) this.pos++;
    if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(this.bytes.subarray(start, this.pos).toString('latin1'))) {
      this.pos = start;
      this.fail('invalid number');
    }
  }

  literal(word) {
    if (this.bytes.subarray(this.pos, this.pos + word.length).toString('latin1') !== word) this.fail(`expected ${word}`);
    this.pos += word.length;
  }

  // Returns {type, start, end, members?, elements?}. Object members keep the
  // offsets of their key, value and following comma, and where their leading
  // whitespace starts: after the opening brace or the previous comma.
  value() {
    this.ws();
    const start = this.pos;
    const byte = this.bytes[this.pos];
    if (byte === 0x7b) return this.object(start);
    if (byte === 0x5b) return this.array(start);
    if (byte === 0x22) { this.string(); return { type: 'string', start, end: this.pos }; }
    if (byte === 0x74) { this.literal('true'); return { type: 'literal', start, end: this.pos }; }
    if (byte === 0x66) { this.literal('false'); return { type: 'literal', start, end: this.pos }; }
    if (byte === 0x6e) { this.literal('null'); return { type: 'null', start, end: this.pos }; }
    this.number();
    return { type: 'number', start, end: this.pos };
  }

  object(start) {
    this.expect(0x7b);
    const members = [];
    let leading = this.pos;
    this.ws();
    if (this.bytes[this.pos] === 0x7d) { this.pos++; return { type: 'object', start, end: this.pos, members }; }
    for (;;) {
      this.ws();
      const keyStart = this.pos;
      const key = this.string();
      this.ws();
      this.expect(0x3a);
      const value = this.value();
      this.ws();
      const member = { key, leading, keyStart, value, comma: null };
      members.push(member);
      if (this.bytes[this.pos] === 0x2c) {
        member.comma = this.pos;
        this.pos++;
        leading = this.pos;
        continue;
      }
      this.expect(0x7d);
      return { type: 'object', start, end: this.pos, members };
    }
  }

  array(start) {
    this.expect(0x5b);
    const elements = [];
    this.ws();
    if (this.bytes[this.pos] === 0x5d) { this.pos++; return { type: 'array', start, end: this.pos, elements }; }
    for (;;) {
      elements.push(this.value());
      this.ws();
      if (this.bytes[this.pos] === 0x2c) { this.pos++; continue; }
      this.expect(0x5d);
      return { type: 'array', start, end: this.pos, elements };
    }
  }
}

function parseResults(stdout) {
  if (!Buffer.isBuffer(stdout)) throw new TypeError('query --json output must be a Buffer');
  const scanner = new Scanner(stdout);
  const root = scanner.value();
  scanner.ws();
  if (scanner.pos !== stdout.length) scanner.fail('trailing bytes after the JSON value');
  if (root.type !== 'array') throw mismatch('query --json output is not an array');
  return root.elements.map((element, index) => {
    if (element.type !== 'object') throw mismatch(`result ${index} is not an object`);
    const nodes = element.members.filter(({ key }) => key === 'node');
    if (nodes.length !== 1 || nodes[0].value.type !== 'object') throw mismatch(`result ${index} has no single node object`);
    const node = nodes[0].value;
    const stamps = node.members.filter(({ key }) => key === 'updatedAt');
    if (stamps.length > 1) throw mismatch(`result ${index} repeats node.updatedAt`);
    return { index, node, stamp: stamps[0] };
  });
}

// The span of one member and its separator: through the following comma when
// another member follows, else from the preceding comma, else the whole body
// of a single-member object. The result is the bytes the same serializer
// prints without that member.
function memberSpan(node, member) {
  const position = node.members.indexOf(member);
  if (member.comma !== null) return [member.leading, member.comma + 1];
  if (position > 0) return [node.members[position - 1].comma, member.value.end];
  return [node.start + 1, node.end - 1];
}

/**
 * Deletes each result node's direct numeric `updatedAt` member and keeps every
 * other byte in order.
 * @param {Buffer} stdout
 * @returns {Buffer}
 */
export function removeNodeUpdatedAt(stdout) {
  const results = parseResults(stdout);
  const spans = results.map(({ index, node, stamp }) => {
    if (!stamp || stamp.value.type !== 'number') throw mismatch(`result ${index} has no numeric node.updatedAt`);
    return memberSpan(node, stamp);
  });
  const parts = [];
  let cursor = 0;
  for (const [start, end] of spans) {
    parts.push(stdout.subarray(cursor, start));
    cursor = end;
  }
  parts.push(stdout.subarray(cursor));
  const projected = Buffer.concat(parts);
  // The scanner and the span rule must agree with JSON.parse on the meaning.
  const expected = JSON.parse(stdout.toString('utf8'));
  for (const { node } of expected) delete node.updatedAt;
  if (!isDeepStrictEqual(JSON.parse(projected.toString('utf8')), expected)) {
    throw mismatch('removing node.updatedAt changed another value');
  }
  return projected;
}

/**
 * Standalone accounting of the fork against pristine 305cf0f4 only: the fork
 * omits `node.updatedAt` (decision 61) and every other byte must match.
 * @param {Buffer} fork
 * @param {Buffer} pristine
 */
export function compareForkPatchedQueryJson(fork, pristine) {
  for (const { index, stamp } of parseResults(fork)) {
    if (stamp) throw new CheckFailure('FORK_PATCH_MISSING', { subject }, `fork result ${index} prints node.updatedAt`);
  }
  const expected = removeNodeUpdatedAt(pristine);
  if (!fork.equals(expected)) {
    let offset = 0;
    while (offset < fork.length && fork[offset] === expected[offset]) offset++;
    throw mismatch(`fork query --json differs from pristine without node.updatedAt at byte ${offset}`);
  }
}
