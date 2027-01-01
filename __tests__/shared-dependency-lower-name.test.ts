/**
 * Every case-insensitive name lookup a witnessed reference makes posts a
 * `lower-name` dependency read keyed by the name with A-Z lowered and every
 * other character kept. The key was made by a regular-expression replace
 * that called a function for each capital letter of the name, on every
 * lookup: a CPU profile put 23% of the dependency observer's own time on
 * that line. The key is lowered in one native call when the name is ASCII,
 * and every key is the same as before.
 */
import { expect, it } from 'vitest';
import { createDatabase } from '../src/db/sqlite-adapter';
import { observeResolutionContext } from '../src/resolution/dependency-reads';
import type { ResolutionContext } from '../src/resolution/types';
import { ResolutionDependencyCapture } from '../src/shared/resolution-dependencies';

const NAMES = ['HTTPServerRequestHandler', 'parseJSONBody', 'already_lower', 'ÉtatXML', 'İstanbulCity'];

it('lowers an ASCII name for its lower-name read without a call per capital letter', () => {
  const { db } = createDatabase(':memory:');
  try {
    const capture = new ResolutionDependencyCapture(db);
    const context = { getNodesByLowerName: () => [] } as unknown as ResolutionContext;
    const view = observeResolutionContext(context, capture);
    const replace = String.prototype.replace;
    let letterCalls = 0;
    String.prototype.replace = function (this: string, pattern: never, replacement: never) {
      if (typeof replacement !== 'function') return replace.call(this, pattern, replacement);
      const counted = (...args: unknown[]) => {
        letterCalls++;
        return (replacement as (...args: unknown[]) => string)(...args);
      };
      return replace.call(this, pattern, counted as never);
    } as typeof String.prototype.replace;
    try {
      capture.begin(1, 'node:1');
      for (let round = 0; round < 10; round++) for (const name of NAMES.slice(0, 3)) view.getNodesByLowerName(name);
      capture.end(true);
    } finally {
      String.prototype.replace = replace;
    }
    // At 5bb52cd8 each lookup calls the replacer once per capital: (7 + 5 + 0) capitals x 10 rounds, 120.
    expect(letterCalls).toBe(0);
    capture.begin(2, 'node:2');
    for (const name of NAMES) view.getNodesByLowerName(name);
    capture.end(true);
    capture.flush();
    const keys = (producer: number) => (db.prepare(`SELECT key FROM resolution_dependency_posting
      WHERE kind = 'lower-name' AND producer = ? ORDER BY key`).all(producer) as Array<{ key: string }>).map(({ key }) => key);
    expect(keys(1)).toEqual(['already_lower', 'httpserverrequesthandler', 'parsejsonbody']);
    // Only A-Z are lowered: É and İ keep their case, as they did.
    expect(keys(2)).toEqual(['already_lower', 'httpserverrequesthandler', 'parsejsonbody', 'Étatxml', 'İstanbulcity']);
  } finally {
    db.close();
  }
});
