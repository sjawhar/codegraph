import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getLogger, setLogger, type Logger } from '../src/errors';
import {
  loadCppIncludeDirsFromCompileDB,
  loadCppIncludeDirsHeuristic,
  readCompileDbIncludeDirs,
} from '../src/resolution/import-resolver';
import { aliasConfigFields, applyAliases, loadProjectAliases } from '../src/resolution/path-aliases';

let fixture: string;
let root: string;

beforeEach(() => {
  // Keep paths relative to cwd even when the system temp directory is on another drive.
  fixture = fs.mkdtempSync(path.join(process.cwd(), '.p3-config-reader-'));
  root = path.join(fixture, 'project');
  fs.mkdirSync(root);
});

afterEach(() => {
  fs.rmSync(fixture, { recursive: true, force: true });
});

function writeCompileDb(file: string, includeDir = 'inc'): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(path.join(root, includeDir), { recursive: true });
  fs.writeFileSync(file, JSON.stringify([
    { directory: root, arguments: ['c++', `-I${includeDir}`, '-c', 'main.cpp'], file: 'main.cpp' },
  ]));
}

describe('High — include discovery with relative project paths', () => {
  it('finds the first compile database with a cwd-relative project root', () => {
    writeCompileDb(path.join(root, 'compile_commands.json'));
    writeCompileDb(path.join(root, 'build', 'compile_commands.json'), 'later-include');

    expect(loadCppIncludeDirsFromCompileDB(root)).toEqual(['inc']);
    const relativeRoot = path.relative(process.cwd(), root);
    expect(loadCppIncludeDirsFromCompileDB(relativeRoot)).toEqual(['inc']);
  });

  it('finds common include directories and header folders with a cwd-relative project root', () => {
    fs.mkdirSync(path.join(root, 'inc'));
    fs.mkdirSync(path.join(root, 'vendor-headers'));
    fs.writeFileSync(path.join(root, 'vendor-headers', 'api.hpp'), '');
    fs.mkdirSync(path.join(root, 'unrelated'));

    expect(loadCppIncludeDirsHeuristic(root).sort()).toEqual(['inc', 'vendor-headers']);
    const relativeRoot = path.relative(process.cwd(), root);
    expect(loadCppIncludeDirsHeuristic(relativeRoot).sort()).toEqual(['inc', 'vendor-headers']);
  });

  it('reads a cwd-relative database path outside the supplied project root', () => {
    const database = path.join(fixture, 'compile_commands.json');
    writeCompileDb(database);

    expect(readCompileDbIncludeDirs(database, root)).toEqual(['inc']);
    const relativeDatabase = path.relative(process.cwd(), database);
    expect(readCompileDbIncludeDirs(relativeDatabase, root)).toEqual(['inc']);
  });

  it('returns null for the first regular database when it cannot be parsed', () => {
    writeCompileDb(path.join(root, 'build', 'compile_commands.json'));
    expect(loadCppIncludeDirsFromCompileDB(root)).toEqual(['inc']);

    fs.writeFileSync(path.join(root, 'compile_commands.json'), '{');
    expect(loadCppIncludeDirsFromCompileDB(root)).toBeNull();
  });
});

describe('Medium — configuration filesystem diagnostics', () => {
  const debug = vi.fn<Logger['debug']>();
  let previousLogger: Logger;

  beforeEach(() => {
    debug.mockClear();
    previousLogger = getLogger();
    setLogger({ ...previousLogger, debug });
  });

  afterEach(() => {
    setLogger(previousLogger);
  });

  it.runIf(process.platform !== 'win32')('logs the failed compile database stat and tries the next candidate', () => {
    writeCompileDb(path.join(root, 'out', 'compile_commands.json'));
    expect(loadCppIncludeDirsFromCompileDB(root)).toEqual(['inc']);
    expect(debug).not.toHaveBeenCalled();

    const build = path.join(root, 'build');
    fs.mkdirSync(build);
    const filename = 'compile_commands.json';
    const loop = path.join(build, filename);
    fs.symlinkSync(filename, loop);
    expect(() => fs.statSync(loop, { throwIfNoEntry: false })).toThrow('ELOOP');

    for (const projectRoot of [root, path.relative(process.cwd(), root)]) {
      debug.mockClear();
      expect(loadCppIncludeDirsFromCompileDB(projectRoot)).toEqual(['inc']);
      expect(debug, 'compile database stat diagnostic').toHaveBeenCalledTimes(1);
      const dbPath = path.join(projectRoot, 'build', filename);
      expect(debug).toHaveBeenCalledWith('Skipping a compile database that cannot be looked at', {
        file: `build/${filename}`,
        error: `Error: ELOOP: too many symbolic links encountered, stat '${dbPath}'`,
      });
    }
  });

  it.runIf(process.platform !== 'win32')('logs a directory read error from aliasConfigFields', () => {
    const readable = path.join(root, 'jsconfig.json');
    fs.writeFileSync(readable, '{"compilerOptions":{"paths":{"@app/*":["src/*"]}}}');
    expect(aliasConfigFields(readable)).toBe('[null,null,{"@app/*":["src/*"]}]');
    expect(debug).not.toHaveBeenCalled();

    const unreadable = path.join(root, 'tsconfig.json');
    fs.mkdirSync(unreadable);
    expect(aliasConfigFields(unreadable)).toBeNull();
    expect(debug, 'alias fingerprint read diagnostic').toHaveBeenCalledTimes(1);
    expect(debug).toHaveBeenCalledWith('path-aliases: failed to parse', {
      filePath: unreadable,
      err: `Error: ENOTSUP: not a regular file, open '${unreadable}'`,
    });
  });

  it.runIf(process.platform !== 'win32')('logs a directory read error before loading aliases from jsconfig', () => {
    const tsconfig = path.join(root, 'tsconfig.json');
    const jsconfig = path.join(root, 'jsconfig.json');
    fs.mkdirSync(tsconfig);
    fs.writeFileSync(jsconfig, '{"compilerOptions":{"paths":{"@app/*":["src/*"]}}}');
    const read = new Set<string>();

    const aliases = loadProjectAliases(root, read);
    expect(aliases && applyAliases('@app/api', aliases, root)).toEqual(['src/api']);
    expect([...read]).toEqual([tsconfig, jsconfig]);
    expect(debug, 'alias loading diagnostic followed by the successful load').toHaveBeenCalledTimes(2);
    expect(debug).toHaveBeenNthCalledWith(1, 'path-aliases: failed to parse', {
      filePath: tsconfig,
      err: `Error: ENOTSUP: not a regular file, open '${tsconfig}'`,
    });
    expect(debug).toHaveBeenNthCalledWith(2, 'path-aliases loaded', {
      file: 'jsconfig.json', baseUrl: root, declaresBaseUrl: false, patternCount: 1,
    });
  });
});
