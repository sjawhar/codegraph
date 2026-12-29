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
    // The directory inode stays locked when the shared writer replaces the file.
    return { target, unlock: holdLock(path.dirname(target), 'exclusive', { directory: true }) };
  }
  throw new Error('Too many symlinks in explore diagnostic destination');
}
