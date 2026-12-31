import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { nativeGit, nativeGitNoHooks, nativeGitOptions } from './retirement-native-git';

/** Git sees only captured ignore files in this private worktree. */
export class RetirementGitIgnoreCensus {
  private scratch?: { root: string; external: string };

  constructor(private readonly infoRules: string, private readonly externalRules: string) {}

  private fixture(): NonNullable<RetirementGitIgnoreCensus['scratch']> {
    if (this.scratch) return this.scratch;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-retirement-ignore-'));
    const root = path.join(dir, 'worktree');
    const external = path.join(dir, 'excludes');
    this.scratch = { root, external };
    const git = path.join(root, '.git');
    fs.mkdirSync(path.join(git, 'objects'), { recursive: true });
    fs.mkdirSync(path.join(git, 'refs'));
    fs.mkdirSync(path.join(git, 'info'));
    fs.writeFileSync(path.join(git, 'HEAD'), 'ref: refs/heads/retirement\n');
    fs.writeFileSync(path.join(git, 'info/exclude'), this.infoRules);
    fs.writeFileSync(external, this.externalRules);
    return this.scratch;
  }

  addDirectory(prefix: string, rules: string): void {
    if (!rules) return;
    if (prefix && prefix.slice(0, -1).split('/').some(name => !name || name === '.' || name === '..' || name === '.git')) {
      throw new Error('Invalid directory in retirement ignore census');
    }
    const { root } = this.fixture();
    const directory = path.join(root, prefix);
    if (prefix) fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, '.gitignore'), rules);
  }

  ignored(paths: readonly string[], timeExpired?: () => boolean): Set<string> {
    const result = new Set<string>();
    if (!paths.length || (!this.scratch && !this.infoRules && !this.externalRules)) return result;
    const { root, external } = this.fixture();
    // Bound each subprocess's stdin and stdout independently of the census size.
    let batch: string[] = [];
    let bytes = 0;
    const check = () => {
      if (timeExpired?.()) throw new Error('Retirement source census reached its time limit');
      // A leading ./ prevents pathspec magic. Git's check-ignore rejects
      // GIT_LITERAL_PATHSPECS, even for an ordinary filename.
      const input = batch.map(name => `./${name}`);
      const expected = new Set(input);
      const listed = spawnSync(nativeGit, [...nativeGitNoHooks, '-c', `core.excludesFile=${external}`,
        'check-ignore', '--stdin', '-z', '--no-index'], {
        ...nativeGitOptions, cwd: root, input: `${input.join('\0')}\0`, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      });
      if (listed.error || listed.stderr || ![0, 1].includes(listed.status ?? -1)) {
        throw new Error('Cannot qualify Git ignore decisions in the retirement census');
      }
      if (listed.status === 1 && listed.stdout === '') return;
      if (listed.status !== 0 || !listed.stdout.endsWith('\0')) throw new Error('Invalid Git ignore census output');
      for (const name of listed.stdout.slice(0, -1).split('\0')) {
        if (!expected.delete(name)) throw new Error('Git ignore census returned an unexpected path');
        result.add(name.slice(2));
      }
    };
    for (const name of paths) {
      batch.push(name);
      bytes += Buffer.byteLength(name) + 3;
      if (bytes >= 512 * 1024) {
        check();
        batch = [];
        bytes = 0;
      }
    }
    if (batch.length) check();
    return result;
  }

  close(): void {
    if (this.scratch) fs.rmSync(path.dirname(this.scratch.root), { recursive: true, force: true });
  }
}
