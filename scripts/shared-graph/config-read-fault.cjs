const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');

assert.equal(process.env.CODEGRAPH_SHARED_CONFIG, undefined);
try {
  fs.readFileSync(join(process.env.XDG_CONFIG_HOME, 'codegraph', 'shared.json'));
} catch (error) {
  if (error.code !== 'EACCES') throw error;
  // The CLI still runs and returns its normal standalone result.
  return;
}
throw new Error('The planted shared config read did not hit EACCES');
