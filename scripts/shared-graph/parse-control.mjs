// c-r3 negative control: parse one unchanged tracked file with the packaged
// parser and CODEGRAPH_TRACE_PARSE, then require the exact parse comparison to
// fail when no parse was expected. Run it in the checkout:
//   node parse-control.mjs DIST RECEIPT
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { expectParses } from './acceptance.mjs';
import { expectCheckFailure } from './check-failure.mjs';

const [dist, receipt] = process.argv.slice(2);
assert(dist && receipt, 'usage: parse-control.mjs DIST RECEIPT');
const require = createRequire(import.meta.url);
const { detectLanguage, loadGrammarsForLanguages } = require(join(dist, 'extraction', 'grammars.js'));
const { extractFromSource } = require(join(dist, 'extraction', 'tree-sitter.js'));
const checkout = process.cwd();
const git = args => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
const file = path => statSync(path, { throwIfNoEntry: false });
const chosen = git(['ls-files', '-z']).split('\0').filter(Boolean).find(path => /\.(?:go|ts|js)$/.test(path)
  && !path.endsWith('.d.ts') && file(path)?.isFile() && file(path).size > 0 && file(path).size < 64 * 1024);
assert(chosen, 'no small tracked source file to parse');
assert.equal(git(['diff', 'HEAD', '--', chosen]), '', 'the parse control requires unchanged file bytes');
const absolute = resolve(checkout, chosen);
const source = readFileSync(absolute, 'utf8');
const language = detectLanguage(absolute, source);
assert(language && language !== 'unknown', `${chosen} is outside the parser's languages`);
await loadGrammarsForLanguages([language]);
extractFromSource(absolute, source, language);
const raw = readFileSync(process.env.CODEGRAPH_TRACE_PARSE, 'utf8');
assert(raw.endsWith('\n'), 'the packaged parser did not record its control parse');
const actual = raw.slice(0, -1).split('\n').map(decodeURIComponent);
assert.deepEqual(actual, [absolute]);
expectParses(checkout, actual, [chosen], 'positive control for the exact parse comparison');
expectCheckFailure(() => expectParses(checkout, actual, [], 'unchanged-file parse control'), 'PARSED_FILES',
  { check: 'acceptance.parse-trace' });
writeFileSync(receipt, `${JSON.stringify({ path: chosen, language, expected: [], actual: [chosen],
  code: 'PARSED_FILES', check: 'acceptance.parse-trace' })}\n`, { flag: 'wx' });
