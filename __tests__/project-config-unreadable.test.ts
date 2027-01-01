/**
 * An unreadable `codegraph.json` is an error, not an absent file.
 *
 * The config decides which files are indexed (`exclude`, `include`,
 * `extensions`). Reading a config that exists but cannot be read as "no
 * config" indexes a different set of files with no sign that anything went
 * wrong. Only a name that does not exist (ENOENT, or ENOTDIR when a parent is
 * a file) is the zero-config default. A FIFO or another name that is not a
 * regular file still counts as a file that cannot be read (#3308,
 * `config-file-not-regular.test.ts`).
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadExcludePatterns, loadExtensionOverrides } from '../src/project-config';

const dirs: string[] = [];
function project(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-config-unreadable-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.chmodSync(dir, 0o700);
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      try { fs.chmodSync(p, 0o600); } catch { /* a dangling link */ }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** The errno code a direct `stat` of the name gives, read from the system, not from the code under test. */
function statCode(file: string): string | undefined {
  try {
    fs.statSync(file);
    return undefined;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code;
  }
}

describe('codegraph.json that exists but cannot be read', () => {
  it('a config that is a link loop throws, naming the file and the reason', () => {
    const dir = project();
    const file = path.join(dir, 'codegraph.json');
    fs.symlinkSync(path.join(dir, 'other.json'), file);
    fs.symlinkSync(file, path.join(dir, 'other.json'));
    const code = statCode(file);
    expect(code).toBe('ELOOP');

    let thrown: unknown;
    try {
      loadExtensionOverrides(dir);
    } catch (err) {
      thrown = err;
    }
    expect(thrown, 'loading the config returned a value instead of failing').toBeInstanceOf(Error);
    expect(String((thrown as Error).message)).toContain(file);
    expect(String((thrown as Error).message)).toContain(code!);
  });

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
    'a config that this user may not read throws, naming the file and the reason',
    () => {
      const dir = project();
      const file = path.join(dir, 'codegraph.json');
      fs.writeFileSync(file, JSON.stringify({ exclude: ['skipped/**'] }));
      fs.chmodSync(file, 0o000);
      let readCode: string | undefined;
      try {
        fs.readFileSync(file);
      } catch (err) {
        readCode = (err as NodeJS.ErrnoException).code;
      }
      expect(readCode).toBe('EACCES');

      expect(() => loadExcludePatterns(dir)).toThrow(file);
      expect(() => loadExcludePatterns(dir)).toThrow(readCode!);
    },
  );

  it('a missing config, and a root whose config path runs through a file, are the zero-config default', () => {
    const dir = project();
    expect(statCode(path.join(dir, 'codegraph.json'))).toBe('ENOENT');
    expect(loadExcludePatterns(dir)).toEqual([]);

    const notADir = path.join(dir, 'plain');
    fs.writeFileSync(notADir, 'x');
    expect(statCode(path.join(notADir, 'codegraph.json'))).toBe('ENOTDIR');
    expect(loadExcludePatterns(notADir)).toEqual([]);
  });

  it('a readable config is still read', () => {
    const dir = project();
    fs.writeFileSync(path.join(dir, 'codegraph.json'), JSON.stringify({ exclude: ['skipped/**'] }));
    expect(loadExcludePatterns(dir)).toEqual(['skipped/**']);
  });
});
