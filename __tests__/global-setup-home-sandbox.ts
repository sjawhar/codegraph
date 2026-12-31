/**
 * Make the run's private temporary directory if it needs one, and remove the
 * home sandboxes `setup-home-sandbox.ts` could not.
 *
 * Every test file keeps its temporary files and its home sandbox in a
 * directory that no other user can change (private-temp-dir.ts): the system
 * temporary directory if it is private, else one directory per run, which the
 * end of the run removes. The end of the run never removes a directory it did
 * not make.
 *
 * Each test file removes its own sandbox in an `afterAll`, but Vitest runs no
 * hooks at all for a file whose every test is skipped — a platform-gated suite
 * skips that way, and each one left its home dir behind on every run — and a
 * straggling child can still hold a file there when `afterAll` runs. So every
 * sandbox records its path in this run's registry dir, and the end of the run
 * removes whatever is still listed.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { TestProject } from 'vitest/node';
import { makeRunTemporaryDirectory, useTemporaryDirectory } from './private-temp-dir';

declare module 'vitest' {
  export interface ProvidedContext {
    /** The dir each test file's home sandbox records its path in. */
    homeSandboxRegistry: string;
    /**
     * This run's own temporary directory, which no other user can change.
     * Not provided when the run uses the system temporary directory as it is.
     */
    privateTemporaryDirectory?: string;
  }
}

export default function setup({ provide }: TestProject): () => void {
  const previous = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
  const temporary = makeRunTemporaryDirectory();
  if (temporary !== undefined) {
    useTemporaryDirectory(temporary);
    provide('privateTemporaryDirectory', temporary);
  }
  const registry = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-test-homes-'));
  provide('homeSandboxRegistry', registry);
  return () => {
    const held: string[] = [];
    for (const entry of fs.readdirSync(registry)) {
      const home = fs.readFileSync(path.join(registry, entry), 'utf8');
      try {
        fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        held.push(home);
      }
    }
    fs.rmSync(registry, { recursive: true, force: true });
    if (held.length > 0) {
      process.stderr.write(`[test teardown] ${held.length} home sandbox dir(s) still in use, left behind:\n`
        + held.map((home) => `  ${home}\n`).join(''));
    }
    if (temporary === undefined) return;
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    try {
      fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      process.stderr.write(`[test teardown] the run's temporary directory is still in use, left behind: ${temporary}\n`);
    }
  };
}
