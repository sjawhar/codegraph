import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import * as path from 'node:path';
import { holdLock, missing } from './files';

export function lockExploreSidecar(filename: string): { target: string; unlock: () => void } {
  for (let links = 0; links <= 40; links++) {
    let target: string;
    try {
      target = realpathSync.native(filename);
    } catch (error) {
      if (!missing(error) || filename.endsWith(path.sep)) throw error;
      const directory = realpathSync.native(path.dirname(filename));
      target = path.join(directory, path.basename(filename));
      // A final symlink can name the same destination before the file exists.
      if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
        const link = readlinkSync(target);
        filename = path.isAbsolute(link) ? link : `${directory}${path.sep}${link}`;
        continue;
      }
    }
    // A stable lock survives atomic replacement of the diagnostic and does
    // not contend with a reader's flock on the index directory.
    const lock = path.join(path.dirname(target), '.codegraph-explore.lock');
    if (target === lock) throw new Error('Explore diagnostic destination is its lock file');
    return { target, unlock: holdLock(lock, 'exclusive', { verifyEntry: true }) };
  }
  throw new Error('Too many symlinks in explore diagnostic destination');
}
