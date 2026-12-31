// Test-only preload: NODE_OPTIONS="--require scripts/shared-graph/scramble-check-message.cjs".
// It replaces the message of every error a harness check throws before any
// matcher sees it, and logs where it did so. A self-control that still passes
// matched the failure code; one that pinned the message text now fails.
//
// CODEGRAPH_SCRAMBLE_CHECK_MESSAGE={"log":"<file>","only":{"code":"…"}|{"matcher":"…"}}
// `only` limits scrambling to one control, so one failing control cannot hide
// another; without it every check is scrambled. A run whose log has no line
// for the intended control proves nothing.
'use strict';
const assert = require('node:assert');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');

const setting = process.env.CODEGRAPH_SCRAMBLE_CHECK_MESSAGE;
if (!setting) throw new Error('scramble-check-message.cjs needs CODEGRAPH_SCRAMBLE_CHECK_MESSAGE');
const { log, only } = JSON.parse(setting);
if (typeof log !== 'string' || !log) throw new Error('CODEGRAPH_SCRAMBLE_CHECK_MESSAGE needs a log path');
const appendFileSync = fs.appendFileSync;
const scrambled = new WeakSet();

function site(stack, depth) {
  const frames = String(stack ?? '').split('\n').filter((line) => /^\s+at /.test(line));
  const frame = frames[depth] ?? frames.at(-1) ?? '';
  return /\(?((?:file:\/\/)?\/[^()]+:\d+:\d+)\)?$/.exec(frame.trim())?.[1] ?? null;
}

function expectationText(expected) {
  if (expected instanceof RegExp) return expected.source;
  if (typeof expected === 'string') return expected;
  if (expected && typeof expected === 'object') {
    const { message } = expected;
    if (message instanceof RegExp) return message.source;
    if (typeof message === 'string') return message;
  }
  return '';
}

function selected(error, expected) {
  if (!only) return true;
  if (only.code !== undefined) return error.code === only.code;
  if (only.matcher !== undefined) return expectationText(expected).includes(only.matcher);
  return false;
}

function scramble(error, via, where, expected) {
  if (error === null || typeof error !== 'object' || scrambled.has(error) || !selected(error, expected)) return error;
  scrambled.add(error);
  const original = error.message;
  const replacement = `scrambled ${randomBytes(12).toString('hex')}`;
  const frames = String(error.stack ?? '').split('\n').filter((line) => /^\s+at /.test(line));
  Object.defineProperty(error, 'message', { value: replacement, writable: true, configurable: true, enumerable: false });
  Object.defineProperty(error, 'stack', {
    value: [`${error.name ?? 'Error'}: ${replacement}`, ...frames].join('\n'), writable: true, configurable: true, enumerable: false,
  });
  appendFileSync(log, `${JSON.stringify({
    pid: process.pid, via, check: error.check ?? null, code: error.code ?? null, site: where,
    scrambled: replacement, original,
  })}\n`);
  return error;
}

// A CheckFailure is scrambled where it is constructed (check-failure.mjs calls
// this hook), so code-matched helpers such as expectCheckFailure see it too.
globalThis[Symbol.for('codegraph.shared-graph.scramble-check-message')] = (error) => {
  scramble(error, 'check-failure', site(new Error().stack, 2));
};

function wrapThrows(original) {
  return function throws(fn, ...rest) {
    if (typeof fn !== 'function') return original.call(this, fn, ...rest);
    const where = site(new Error().stack, 1);
    return original.call(this, function scrambledCheck(...args) {
      try { return fn.apply(this, args); } catch (error) { throw scramble(error, 'assert.throws', where, rest[0]); }
    }, ...rest);
  };
}

function wrapRejects(original) {
  return function rejects(promiseOrFn, ...rest) {
    const where = site(new Error().stack, 1);
    const scrambleRejection = (value) => (value && typeof value.then === 'function'
      ? value.then(undefined, (error) => { throw scramble(error, 'assert.rejects', where, rest[0]); })
      : value);
    const target = typeof promiseOrFn === 'function'
      ? function scrambledCheck(...args) { return scrambleRejection(promiseOrFn.apply(this, args)); }
      : scrambleRejection(promiseOrFn);
    return original.call(this, target, ...rest);
  };
}

for (const target of new Set([assert, assert.strict, require('node:assert/strict')])) {
  target.throws = wrapThrows(target.throws);
  target.rejects = wrapRejects(target.rejects);
}
// Named ESM imports (`import { throws } from 'node:assert'`) read these bindings.
syncBuiltinESMExports();
