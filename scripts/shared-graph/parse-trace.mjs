import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export function parsePaths(file, checkout) {
  let contents;
  try {
    contents = readFileSync(file);
  } catch (error) {
    throw new Error(`UNKNOWN: cannot read parser trace ${file}`, { cause: error });
  }
  const footerStart = contents.lastIndexOf(0x0a, contents.length - 2) + 1;
  const footer = /^\0codegraph-parse-complete (0|[1-9]\d*) ([a-f0-9]{64})\n$/.exec(contents.subarray(footerStart).toString('utf8'));
  assert(footer, `UNKNOWN: incomplete parser trace ${file}, missing or malformed completion footer`);
  assert(footer[1] === String(footerStart),
    `UNKNOWN: incomplete parser trace ${file}, expected ${footer[1]} record bytes, found ${footerStart}`);
  const digest = createHash('sha256').update(contents.subarray(0, footerStart)).digest('hex');
  assert(digest === footer[2], `UNKNOWN: parser trace SHA-256 mismatch in ${file}`);
  if (!footerStart) return [];
  let records;
  try {
    records = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(contents.subarray(0, footerStart - 1));
  } catch (error) {
    throw new Error(`UNKNOWN: invalid parser trace text in ${file}`, { cause: error });
  }
  return records.split('\n').map((record) => {
    let path;
    try {
      path = decodeURIComponent(record);
    } catch (error) {
      throw new Error(`UNKNOWN: invalid parser trace path in ${file}`, { cause: error });
    }
    assert(path && existsSync(resolve(checkout, path)), `UNKNOWN: parser trace did not name a checkout file: ${record}`);
    return resolve(checkout, path);
  });
}
