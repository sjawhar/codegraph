import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { scanDirectory } from '../extraction';
import { isCodeGraphDataDir } from '../directory';
import { git } from './config';
import { missing } from './files';
import { SharedIndexError } from './store';

export interface Snapshot {
  fingerprint: string;
  blobs: Map<string, string>;
  paths: string[];
}

// Unindexed Git inputs can change framework detection or resolution (e.g.
// package manifests). A source-only hash would miss those edits.
export function snapshot(root: string): Snapshot {
  const entries = new Map<string, string>();
  const blobs = new Map<string, string>();
  for (const row of git(root, ['ls-files', '--stage', '-z']).split('\0')) {
    if (!row) continue;
    const tab = row.indexOf('\t');
    const [mode, oid, stage] = row.slice(0, tab).split(' ');
    const file = row.slice(tab + 1);
    if (tab < 0 || !file || !oid) throw new Error('Malformed Git index record in shared checkout');
    if (stage !== '0') throw new Error(`Unmerged path in shared checkout: ${file}`);
    if (mode === '160000') {
      if (fs.existsSync(path.join(root, file, '.git'))) throw new Error(`Initialized submodule in shared checkout: ${file}`);
      entries.set(file, `gitlink:${oid}`);
    } else {
      entries.set(file, 'file');
      blobs.set(file, oid);
    }
  }
  for (const file of git(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0')) {
    if (file && !file.split('/').some(isCodeGraphDataDir)) entries.set(file, 'file');
  }
  const scope = scanDirectory(root).sort();
  for (const file of scope) if (!entries.has(file)) entries.set(file, 'file');

  const digest = createHash('sha256');
  const buffer = Buffer.allocUnsafe(128 * 1024);
  for (const file of [...entries.keys()].sort()) {
    const filename = path.join(root, file);
    const kind = entries.get(file);
    digest.update(file).update('\0');
    if (kind !== 'file') {
      digest.update(`${kind}\0`);
      continue;
    }
    let sourcePath = filename;
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(filename);
      if (stat.isSymbolicLink()) {
        digest.update('link\0').update(fs.readlinkSync(filename, { encoding: 'buffer' })).update('\0');
        sourcePath = fs.realpathSync(filename);
        stat = fs.lstatSync(sourcePath);
        if (stat.isDirectory()) {
          const relative = path.relative(root, sourcePath);
          if (relative === '..' || relative.startsWith('../') ||
              relative.split(path.sep).some((part) => part === '.git' || isCodeGraphDataDir(part))) {
            throw new SharedIndexError('needs-rebase', `Directory link leaves the shared input tree: ${file}`);
          }
          digest.update(`directory:${relative}\0`);
          continue;
        }
      }
    } catch (error) {
      if (!missing(error)) throw error;
      digest.update('missing\0');
      continue;
    }
    if (!stat.isFile()) throw new Error(`Non-regular file in shared checkout: ${file}`);
    const fd = fs.openSync(sourcePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const before = fs.fstatSync(fd);
      if (!before.isFile() || before.ino !== stat.ino || before.dev !== stat.dev) {
        throw new Error(`File changed during shared snapshot: ${file}`);
      }
      digest.update(`file:${before.size}\0`);
      let cursor = 0;
      while (cursor < before.size) {
        const length = fs.readSync(fd, buffer, 0, Math.min(buffer.length, before.size - cursor), null);
        if (!length) throw new Error(`File changed during shared snapshot: ${file}`);
        digest.update(buffer.subarray(0, length));
        cursor += length;
      }
      const after = fs.fstatSync(fd);
      if (after.ctimeMs !== before.ctimeMs || after.size !== before.size) throw new Error(`File changed during shared snapshot: ${file}`);
    } finally {
      fs.closeSync(fd);
    }
  }
  digest.update('\0scope\0').update(scope.join('\0'));
  return { fingerprint: digest.digest('hex'), blobs, paths: [...entries].filter(([, kind]) => kind === 'file').map(([file]) => file) };
}
