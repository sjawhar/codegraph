import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getDaemonSocketCandidates } from '../src/mcp/daemon-paths';

const linux = process.platform === 'linux';

/** Every directory from `start` up to the root that its group or other users can write. */
function writableByOthers(start: string): string[] {
  const found: string[] = [];
  for (let directory = fs.realpathSync(start); ; directory = path.dirname(directory)) {
    if ((fs.statSync(directory).mode & 0o022) !== 0) found.push(directory);
    if (path.dirname(directory) === directory) return found;
  }
}

// The native retirement verifier reads the global Git config and ignore file
// only along a path that nothing but root or the pod user can change (ruling
// 178b). The suite seeds both in each test file's home sandbox, so a home or
// temporary directory under a world-writable /tmp turns every positive
// retirement control into UNKNOWN.
describe('test temporary directory', () => {
  it.runIf(linux)('keeps temporary files and the home sandbox where no other user can write', () => {
    for (const start of [os.tmpdir(), process.env.HOME!]) {
      expect(writableByOthers(start), start).toEqual([]);
    }
  });

  it.runIf(linux)('lets the native verifier read the seeded global Git config', () => {
    const policy = require(path.resolve('dist/shared/retirement-pod-policy.js'));
    const gitConfig = process.env.GIT_CONFIG_GLOBAL!;
    const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-private-temp-'));
    const fd = fs.openSync(checkout, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      const { bytes } = policy.capturePodPolicy(gitConfig, checkout, fd, policy.podPolicyOwners());
      expect(bytes?.toString()).toBe(fs.readFileSync(gitConfig, 'utf8'));
    } finally {
      fs.closeSync(fd);
      fs.rmSync(checkout, { recursive: true, force: true });
    }
  });

  // Tests make their projects directly in the temporary directory and expect
  // the daemon to bind its socket in the project, which it does only while the
  // socket path fits in a Unix socket address. So the run's directory must
  // leave room for a project name longer than any a daemon test makes (the
  // longest, `cg-daemon-identity-XXXXXX`, has 25 characters; this one has 28).
  it.runIf(linux)('leaves room for a daemon socket in a project made in the temporary directory', () => {
    const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-socket-room-')));
    try {
      const inProject = path.join(project, '.codegraph', 'daemon.sock');
      expect(getDaemonSocketCandidates(project)[0], `${os.tmpdir()} has ${os.tmpdir().length} characters`).toBe(inProject);
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });
});
