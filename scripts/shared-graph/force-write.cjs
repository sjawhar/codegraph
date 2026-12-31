// c-r3 negative control: an extra 65 MiB write inside `codegraph init`.
// NODE_OPTIONS loads this file into each node process of the measured tree. It
// writes only in the main thread of the CLI entry running init.
const fs = require('node:fs');
const { isMainThread } = require('node:worker_threads');

const destination = process.env.CODEGRAPH_C_R3_EXTRA_WRITE;
const entry = process.env.CODEGRAPH_C_R3_ENTRY;
const same = (left, right) => {
  try {
    return fs.realpathSync(left) === fs.realpathSync(right);
  } catch {
    return false;
  }
};

if (isMainThread && destination && entry && process.argv[2] === 'init' && same(process.argv[1], entry)) {
  const block = Buffer.alloc(1024 * 1024);
  const fd = fs.openSync(destination, 'wx', 0o600);
  try {
    for (let written = 0; written < 65; written++) {
      let offset = 0;
      while (offset < block.length) {
        const bytes = fs.writeSync(fd, block, offset, block.length - offset);
        if (bytes <= 0) throw new Error('the forced write made no progress');
        offset += bytes;
      }
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
