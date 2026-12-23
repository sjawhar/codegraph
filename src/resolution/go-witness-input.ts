import * as fs from 'node:fs';

export function readGoWitnessBytes(file: string, limit: number): Buffer | null {
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > limit) return null;
      const bytes = Buffer.allocUnsafe(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const size = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (size === 0) return null;
        offset += size;
      }
      const after = fs.fstatSync(fd);
      return after.size === stat.size && after.mtimeMs === stat.mtimeMs && after.ctimeMs === stat.ctimeMs ? bytes : null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}
